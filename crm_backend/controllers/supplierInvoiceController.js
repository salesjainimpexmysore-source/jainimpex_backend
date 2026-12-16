import { supplierInvoiceSchema } from "../models/SupplierInvoice.js";
import { supplierLedgerSchema } from "../models/SupplierLedger.js";
import { grnSchema } from "../models/GRN.js";
import { supplierSchema } from "../models/Supplier.js";
import { productSchema } from "../models/Product.js";
import { purchaseOrderSchema } from "../models/PurchaseOrder.js";
import { warehouseSchema } from "../models/Warehouse.js";
import { assertPeriodOpen, handlePeriodLockError } from "../services/periodLockService.js";
import { recordUpdate, recordStatusChange } from "../services/auditTrailService.js";
import { normalizeServiceCharges } from "../utils/serviceChargeUtils.js";
import { serviceChargeMasterSchema } from "../models/ServiceChargeMaster.js";
import schemeService from "../services/schemeService.js";
import { syncDealerPricingFromSupplierInvoice } from "../utils/dealerPricingSync.js";
import { generatePrefixedDocumentNumber } from "../utils/documentNumberService.js";
import { withPartyLedgerLock } from "../utils/ledgerLockService.js";
import StockMovementService from "../services/stockMovementService.js";
import mongoose from "mongoose";

import {
  createSupplierInvoiceEntry,
  reverseSupplierInvoiceEntry
} from "../services/accountingService.js";

const getModels = (dbConnection) => {
  return {
    SupplierInvoice: dbConnection.models.SupplierInvoice || dbConnection.model('SupplierInvoice', supplierInvoiceSchema),
    SupplierLedger: dbConnection.models.SupplierLedger || dbConnection.model('SupplierLedger', supplierLedgerSchema),
    GRN: dbConnection.models.GRN || dbConnection.model('GRN', grnSchema),
    Supplier: dbConnection.models.Supplier || dbConnection.model('Supplier', supplierSchema),
    Product: dbConnection.models.Product || dbConnection.model('Product', productSchema),
    PurchaseOrder: dbConnection.models.PurchaseOrder || dbConnection.model('PurchaseOrder', purchaseOrderSchema),
    Warehouse: dbConnection.models.Warehouse || dbConnection.model('Warehouse', warehouseSchema),
    // Required by getSupplierInvoice()'s
    // .populate("serviceCharges.serviceChargeId", ...). Populate resolves the
    // ref's model from the CONNECTION registry, so it must be registered here;
    // otherwise a fresh connection throws MissingSchemaError -> 500.
    ServiceChargeMaster: dbConnection.models.ServiceChargeMaster || dbConnection.model('ServiceChargeMaster', serviceChargeMasterSchema)
  };
};

const deriveUnlockedGrnStatus = (grnDoc) => {
  const hasUnresolvedShortage = (grnDoc?.items || []).some(
    (item) => Number(item.poQuantity || 0) > Number(item.receivedQuantity || 0)
  );
  return hasUnresolvedShortage ? 'Partially Received' : 'Received';
};

const unlockGrnFromInvoice = async (GRN, grnId, session = null) => {
  if (!grnId) return;
  let query = GRN.findById(grnId);
  if (session) query = query.session(session);
  const grnDoc = await query;
  if (!grnDoc) return;
  grnDoc.isInvoiceCreated = false;
  grnDoc.supplierInvoiceId = null;
  grnDoc.invoiceCreatedAt = null;
  grnDoc.status = deriveUnlockedGrnStatus(grnDoc);
  (grnDoc.items || []).forEach((item) => {
    item.supplierCostPerUnit = null;
  });
  await grnDoc.save(session ? { session } : undefined);
};

const applySupplierInvoiceApprovalEffects = async (supplierInvoice, dbConnection, userId, { session = null } = {}) => {
  const { SupplierLedger, Supplier, Product } = getModels(dbConnection);

  // 1. Journal entry (idempotent via postingKey)
  await createSupplierInvoiceEntry(supplierInvoice, dbConnection, userId, { session });

  // 2. Supplier ledger entry (idempotent per invoice, serialized per supplier)
  const supplierIdForLock = supplierInvoice.supplier?._id || supplierInvoice.supplier;
  await withPartyLedgerLock(dbConnection, 'SUPPLIER', supplierIdForLock, async () => {
    const existingEntryQuery = SupplierLedger.findOne({
      invoice: supplierInvoice._id,
      transactionType: "Invoice"
    });
    if (session) existingEntryQuery.session(session);
    const existingEntry = await existingEntryQuery;

    if (!existingEntry) {
      const supplierId = supplierIdForLock;
      const supplierQuery = Supplier.findById(supplierId);
      if (session) supplierQuery.session(session);
      const supplier = await supplierQuery;

      const ledgerAmount = Number(supplierInvoice.supplierBilledTotal || supplierInvoice.totalAmount || 0);
      const lastEntryQuery = SupplierLedger.findOne(
        { supplier: supplierId },
        {},
        { sort: { createdAt: -1 } }
      );
      if (session) lastEntryQuery.session(session);
      const lastEntry = await lastEntryQuery;
      const previousBalance = lastEntry ? lastEntry.runningBalance : 0;

      const ledgerEntry = new SupplierLedger({
        supplier: supplierId,
        supplierName: supplier?.name || supplierInvoice.supplierName,
        supplierCode: supplier?.code || supplierInvoice.supplierCode,
        entryDate: supplierInvoice.invoiceDate || new Date(),
        transactionType: "Invoice",
        invoice: supplierInvoice._id,
        invoiceNumber: supplierInvoice.invoiceNumber,
        invoiceValue: ledgerAmount,
        debitAmount: ledgerAmount,
        creditAmount: 0,
        runningBalance: previousBalance + ledgerAmount,
        description: `Purchase Invoice ${supplierInvoice.invoiceNumber} approved`,
        creditDays: supplierInvoice.creditDays || 0,
        dueDate: supplierInvoice.dueDate,
        createdBy: userId
      });
      await ledgerEntry.save(session ? { session } : undefined);
    }
  });

  // 3. Purchase schemes (advisory)
  try {
    const productIds = (supplierInvoice.items || [])
      .map((item) => item.product?._id || item.product)
      .filter(Boolean);
    const productsQuery = productIds.length > 0
      ? Product.find({ _id: { $in: productIds } }).select("brand category subcategory").lean()
      : null;
    if (productsQuery && session) productsQuery.session(session);
    const products = productsQuery ? await productsQuery : [];

    const scopeByProduct = new Map(
      products.map((product) => [
        String(product._id),
        { brand: product.brand, category: product.category, subcategory: product.subcategory }
      ])
    );

    const schemeItems = (supplierInvoice.items || []).map((item) => {
      const pid = item.product?._id || item.product;
      return {
        productId: pid,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        totalPrice: item.totalPrice,
        ...(scopeByProduct.get(String(pid)) || {})
      };
    });

    const schemeResult = await schemeService.checkAndApplyPurchaseSchemes(
      dbConnection,
      { items: schemeItems, at: supplierInvoice.invoiceDate || new Date() }
    );

    supplierInvoice.purchaseSchemeBenefits = {
      appliedAt: schemeResult.schemes.length > 0 ? new Date() : null,
      schemes: schemeResult.schemes.map((row) => ({
        schemeId: row.schemeId,
        schemeCode: row.schemeCode,
        schemeName: row.schemeName,
        slabSeq: row.slabSeq,
        slabLabel: row.slabLabel,
        basis: row.basis,
        measuredValue: row.measuredValue,
        points: row.points,
        extraQuantity: row.extraQuantity,
        discountAmount: row.discountAmount,
        cashbackAmount: row.cashbackAmount,
        description: row.description
      })),
      totalPoints: schemeResult.totalPoints,
      totalExtraQuantity: schemeResult.totalExtraQuantity,
      totalDiscountAmount: schemeResult.totalDiscountAmount,
      totalCashbackAmount: schemeResult.totalCashbackAmount
    };
    await supplierInvoice.save(session ? { session } : undefined);
  } catch (schemeError) {
    console.error("⚠️ Purchase scheme auto-apply failed (non-critical):", schemeError.message);
  }

  // 4. Sync DealerPricing purchase price from approved supplier invoice (non-critical)
  try {
    await syncDealerPricingFromSupplierInvoice(dbConnection, supplierInvoice, userId, { session });
  } catch (pricingError) {
    console.error("⚠️ DealerPricing auto-sync failed (non-critical):", pricingError.message);
  }
};

// @desc    Get all supplier invoices
// @route   GET /api/supplier-invoices
// @access  Private
export const getSupplierInvoices = async (req, res) => {
  try {
    const { SupplierInvoice } = getModels(req.dbConnection);
    const {
      page = 1,
      limit = 10,
      search,
      status,
      supplier,
      startDate,
      endDate,
      paymentStatus
    } = req.query;

    // Build query object
    const query = {};

    // Search functionality
    if (search) {
      query.$or = [
        { invoiceNumber: { $regex: search, $options: "i" } },
        { supplierName: { $regex: search, $options: "i" } },
        { grnNumber: { $regex: search, $options: "i" } },
        { purchaseOrderNumber: { $regex: search, $options: "i" } }
      ];
    }

    // Filter by status
    if (status && status !== "all") {
      query.status = status;
    }

    // Filter by supplier
    if (supplier) {
      query.supplier = supplier;
    }

    // Filter by payment status
    if (paymentStatus && paymentStatus !== "all") {
      query.paymentStatus = paymentStatus;
    }

    // Filter by date range
    if (startDate || endDate) {
      query.invoiceDate = {};
      if (startDate) query.invoiceDate.$gte = new Date(startDate);
      if (endDate) query.invoiceDate.$lte = new Date(endDate);
    }

    // Execute query with pagination
    const supplierInvoices = await SupplierInvoice.find(query)
      .populate("supplier", "name code gstin address phone email")
      .populate("grn", "grnNo grnDate")
      .populate("purchaseOrder", "poNumber poDate")
      .populate("items.product", "productCode itemName HSNCode")
      .populate("items.warehouse", "name")
      .populate("approvedBy", "name email")
      .populate("createdBy", "name email")
      .sort({ createdAt: -1 })
      .limit(limit * 1)
      .skip((page - 1) * limit)
      .lean();

    // Get total count for pagination
    const total = await SupplierInvoice.countDocuments(query);

    res.json({
      success: true,
      supplierInvoices,
      pagination: {
        currentPage: parseInt(page),
        totalPages: Math.ceil(total / limit),
        totalItems: total,
        itemsPerPage: parseInt(limit)
      }
    });
  } catch (error) {
    console.error("Get Supplier Invoices Error:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching supplier invoices",
      error: error.message
    });
  }
};

// @desc    Get single supplier invoice
// @route   GET /api/supplier-invoices/:id
// @access  Private
export const getSupplierInvoice = async (req, res) => {
  try {
    const { SupplierInvoice } = getModels(req.dbConnection);
    const supplierInvoice = await SupplierInvoice.findById(req.params.id)
      .populate("supplier")
      .populate("grn")
      .populate("purchaseOrder")
      .populate("items.product")
      .populate("items.warehouse", "name")
      .populate("approvedBy", "name email")
      .populate("createdBy", "name email")
      .populate("serviceCharges.serviceChargeId", "chargeName sacCode taxApplicable taxRate");

    if (!supplierInvoice) {
      return res.status(404).json({
        success: false,
        message: "Supplier invoice not found"
      });
    }

    res.json({
      success: true,
      supplierInvoice
    });
  } catch (error) {
    console.error("Get Supplier Invoice Error:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching supplier invoice",
      error: error.message
    });
  }
};

// @desc    Create new supplier invoice from GRN
// @route   POST /api/supplier-invoices
// @access  Private
export const createSupplierInvoice = async (req, res) => {
  let grnInvoiceLease = null;
  try {
    const { GRN, Supplier, Product, SupplierInvoice, SupplierLedger } = getModels(req.dbConnection);
    console.log("Received request body:", req.body);
    
    const {
      grnId,
      supplierId,
      invoiceDate,
      creditDays,
      remarks,
      status,
      items, // Accept items with discount data from frontend
      subtotal: frontendSubtotal,
      totalDirectDiscount: frontendTotalDirectDiscount,
      totalFloatingDiscount: frontendTotalFloatingDiscount,
      totalDiscount: frontendTotalDiscount,
      totalGst: frontendTotalGst,
      totalAmount: frontendTotalAmount,
      grandTotal: frontendGrandTotal,
      purchaseDiscountSummary,
      serviceCharges
    } = req.body;
    
    console.log('💰 Frontend Totals:', { 
      subtotal: frontendSubtotal, 
      totalDiscount: frontendTotalDiscount, 
      totalGst: frontendTotalGst, 
      totalAmount: frontendTotalAmount 
    });

    // Validate GRN exists
    const grn = await GRN.findById(grnId)
      .populate("supplierId")
      .populate("poId")
      .populate("items.productId")
      .populate("warehouseId");

    if (!grn) {
      return res.status(404).json({
        success: false,
        message: "GRN not found"
      });
    }

    if (["Draft", "Cancelled"].includes(grn.status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot create Supplier Invoice for a ${grn.status} GRN. Inspect/receive the GRN first.`
      });
    }

    await assertPeriodOpen(req.dbConnection, invoiceDate || Date.now(), 'supplier invoice');

    // Validate supplier exists
    const supplier = await Supplier.findById(supplierId);
    if (!supplier) {
      return res.status(404).json({
        success: false,
        message: "Supplier not found"
      });
    }

    // Acquire per-GRN lease so two concurrent requests cannot invoice the same GRN
    grnInvoiceLease = await StockMovementService.acquireStockLeases(req.dbConnection, [
      `SUPPLIER_INVOICE_GRN:${grnId}`
    ]);

    // Check if an active (non-cancelled) invoice already exists for this GRN
    const existingInvoice = await SupplierInvoice.findOne({
      grn: grnId,
      status: { $ne: "Cancelled" }
    });
    if (existingInvoice) {
      return res.status(400).json({
        success: false,
        message: `Invoice ${existingInvoice.invoiceNumber} already exists for this GRN`
      });
    }

    // Build max allowed billable qty per product from GRN
    const grnMaxByProduct = new Map();
    for (const gi of grn.items || []) {
      const pid = String(gi.productId?._id || gi.productId);
      const allowed = Math.max(Number(gi.acceptedQuantity || 0), Number(gi.companyBillQuantity || 0));
      grnMaxByProduct.set(pid, (grnMaxByProduct.get(pid) || 0) + allowed);
    }

    // Process invoice items - use data from frontend if provided, otherwise calculate from GRN
    let invoiceItems = [];
    let calculatedSubtotal = 0;
    let calculatedTotalGst = 0;
    let calculatedTotalDirectDiscount = 0;
    let calculatedTotalFloatingDiscount = 0;

    if (items && items.length > 0) {
      const requestedByProduct = new Map();
      for (const item of items) {
        const pid = String(item.productId || item.product || '');
        const qty = Number(item.quantity || 0);
        if (!pid || !grnMaxByProduct.has(pid)) {
          return res.status(400).json({
            success: false,
            message: `Product ${item.productName || pid} is not part of GRN ${grn.grnNo}`
          });
        }
        if (!Number.isFinite(qty) || qty < 0) {
          return res.status(400).json({
            success: false,
            message: `Invalid quantity for product ${item.productName || pid}`
          });
        }
        requestedByProduct.set(pid, (requestedByProduct.get(pid) || 0) + qty);
      }
      for (const [pid, reqQty] of requestedByProduct.entries()) {
        const maxQty = grnMaxByProduct.get(pid) || 0;
        if (reqQty > maxQty) {
          return res.status(400).json({
            success: false,
            message: `Invoice quantity (${reqQty}) exceeds GRN quantity (${maxQty}) for product ${pid}`
          });
        }
      }

      // Use items with discount data from frontend
      console.log("Using items with discount data from frontend");
      invoiceItems = items.map(item => {
        // Recalculate item totals on backend
        const quantity = Number(item.quantity || 0);
        const unitPrice = Number(item.unitPrice || 0);
        const baseAmount = quantity * unitPrice; // MRP × qty (GST inclusive)
        
        const directDiscountAmount = item.purchaseDiscount?.directDiscountAmount || 0;
        const supplierExtraDiscountAmount = item.purchaseDiscount?.supplierExtraDiscountAmount || 0;
        const floatingDiscountAmount = item.purchaseDiscount?.floatingDiscountAmount || 0;
        const totalDiscountAmount = directDiscountAmount + supplierExtraDiscountAmount + floatingDiscountAmount;
        
        const afterAllDiscounts = baseAmount - totalDiscountAmount; // Final payable amount
        // GST is just for reference — extract from inclusive final amount
        const gstPercentage = item.gst || 0;
        const gstAmount = gstPercentage > 0 ? afterAllDiscounts - afterAllDiscounts / (1 + gstPercentage / 100) : 0;
        
        // Accumulate totals
        calculatedSubtotal += baseAmount;
        calculatedTotalDirectDiscount += (directDiscountAmount + supplierExtraDiscountAmount);
        calculatedTotalFloatingDiscount += floatingDiscountAmount;
        calculatedTotalGst += gstAmount;
        
        return {
          product: item.productId || item.product,
          productCode: item.productCode,
          productName: item.productName,
          HSNCode: item.HSNCode,
          quantity: quantity,
          unitPrice: unitPrice,
          gst: item.gst,
          gstAmount: gstAmount,
          // Purchase discount information
          purchaseDiscount: item.purchaseDiscount || {
            directDiscountPercentage: 0,
            directDiscountAmount: 0,
            supplierExtraDiscountPercentage: 0,
            supplierExtraDiscountAmount: 0,
            floatingDiscountPercentage: 0,
            floatingDiscountAmount: 0,
            totalDiscountPercentage: 0,
            totalDiscountAmount: 0,
            applicableDiscounts: []
          },
          // Legacy discount fields
          discountPercentage: item.discountPercentage || 0,
          discountAmount: item.discountAmount || 0,
          subtotal: baseAmount, // Raw qty × MRP (before any discount)
          totalPrice: afterAllDiscounts, // Final amount after all discounts
          warehouse: item.warehouseId || item.warehouse || grn.warehouseId?._id || grn.warehouseId,
          warehouseName: item.warehouseName || grn.warehouseId?.name || '',
          // Comparison fields
          billQuantity: item.billQuantity || quantity,
          supplierPrice: item.supplierPrice || null,
          supplierBillAmount: item.supplierBillAmount || null,
          supplierMRP: item.supplierMRP || null,
          ourMRP: item.ourMRP || null,
          poAmount: item.poAmount || null,
          amountDifference: item.amountDifference || 0,
          differencePercentage: item.differencePercentage || 0,
          discountAmountPO: item.discountAmountPO || 0,
          discountPercentagePO: item.discountPercentagePO || 0,
          afterDiscountAmount: item.afterDiscountAmount || afterAllDiscounts,
          afterDiscountCost: item.afterDiscountCost || null,
          ourDiscountExclGst: item.ourDiscountExclGst || null,
          ourDiscountInclGst: item.ourDiscountInclGst || null,
          supplierDiscountExclGst: item.supplierDiscountExclGst || null,
          supplierDiscountInclGst: item.supplierDiscountInclGst || null
        };
      });
      
      // Use backend calculations instead of frontend
      console.log('💰 Backend Recalculation:', {
        subtotal: calculatedSubtotal,
        directDiscount: calculatedTotalDirectDiscount,
        floatingDiscount: calculatedTotalFloatingDiscount,
        totalDiscount: calculatedTotalDirectDiscount + calculatedTotalFloatingDiscount,
        gst: calculatedTotalGst,
        total: calculatedSubtotal - (calculatedTotalDirectDiscount + calculatedTotalFloatingDiscount)
      });
    } else {
      // Fallback: calculate from GRN data (legacy behavior)
      console.log("Calculating from GRN data (no discount data provided)");
      for (const grnItem of grn.items) {
        const product = await Product.findById(grnItem.productId);
        if (!product) {
          return res.status(404).json({
            success: false,
            message: `Product not found: ${grnItem.productId}`
          });
        }

        // Use companyBillQuantity (what supplier billed) for invoice, fallback to acceptedQuantity
        const quantity = grnItem.companyBillQuantity || grnItem.acceptedQuantity;
        const baseAmount = quantity * grnItem.unitPrice;
        // unitPrice is MRP (GST-INCLUSIVE) — extract embedded GST, don't add on top.
        const gstAmount = grnItem.gst > 0 ? baseAmount - baseAmount / (1 + grnItem.gst / 100) : 0;
        const totalPrice = baseAmount;

        invoiceItems.push({
          product: grnItem.productId,
          productCode: product.productCode,
          productName: product.itemName,
          HSNCode: product.HSNCode,
          quantity: quantity,
          billQuantity: grnItem.companyBillQuantity || quantity,
          unitPrice: grnItem.unitPrice,
          ourMRP: product.mrp || null,
          gst: grnItem.gst,
          gstAmount: gstAmount,
          totalPrice: totalPrice,
          warehouse: grn.warehouseId,
          warehouseName: grn.warehouseId.name
        });

        calculatedSubtotal += baseAmount;
        calculatedTotalGst += gstAmount;
      }
    }

    // Use backend-calculated totals (more reliable than frontend)
    const subtotal = calculatedSubtotal;
    const totalDirectDiscount = calculatedTotalDirectDiscount;
    const totalFloatingDiscount = calculatedTotalFloatingDiscount;
    const totalDiscount = calculatedTotalDirectDiscount + calculatedTotalFloatingDiscount;
    const totalGst = calculatedTotalGst;
    // MRP already includes GST, so total = subtotal - discount (GST is already embedded)
    const calculatedTotalAmount = calculatedSubtotal - totalDiscount;
    const totalAmount = calculatedTotalAmount;
    const grandTotal = calculatedTotalAmount;

    // Generate unique invoice number atomically via Counter
    const currentYear = new Date().getFullYear();
    const invoiceNumber = await generatePrefixedDocumentNumber(req.dbConnection, {
      counterId: `supplier-invoice-${currentYear}`,
      Model: SupplierInvoice,
      field: 'invoiceNumber',
      prefix: `SI-${currentYear}-`,
      padLength: 4,
    });

    // Create supplier invoice
    console.log("Creating supplier invoice with number:", invoiceNumber);
    console.log("Discount data:", {
      totalDirectDiscount: totalDirectDiscount || 0,
      totalFloatingDiscount: totalFloatingDiscount || 0,
      totalDiscount: totalDiscount || 0
    });
    
    const supplierInvoice = new SupplierInvoice({
      invoiceNumber: invoiceNumber,
      supplier: supplierId,
      supplierName: supplier.name,
      supplierCode: supplier.code,
      supplierGSTIN: supplier.gstin || "",
      supplierAddress: supplier.address,
      supplierPhone: supplier.phone,
      supplierEmail: supplier.email || "",
      grn: grnId,
      grnNumber: grn.grnNo,
      purchaseOrder: grn.poId,
      purchaseOrderNumber: grn.poId?.poNumber || "",
      invoiceDate: invoiceDate || new Date(),
      creditDays: parseInt(creditDays) || 30,
      items: invoiceItems,
      subtotal: subtotal,
      // Purchase discount fields
      totalDirectDiscount: totalDirectDiscount,
      totalFloatingDiscount: totalFloatingDiscount,
      totalDiscount: totalDiscount,
      totalGst: totalGst,
      totalAmount: totalAmount,
      grandTotal: grandTotal,
      serviceCharges: normalizeServiceCharges(serviceCharges),
      supplierBilledTotal: req.body.supplierBilledTotal || null,
      // Purchase discount summary
      purchaseDiscountSummary: purchaseDiscountSummary || {
        directDiscountApplied: totalDirectDiscount > 0,
        floatingDiscountApplied: totalFloatingDiscount > 0,
        totalSavings: totalDiscount,
        savingsPercentage: subtotal > 0 ? ((totalDiscount / subtotal) * 100) : 0
      },
      status: status || "Draft",
      remarks: remarks || "",
      createdBy: req.user._id
    });

    // Debug: log first item comparison fields before save
    if (invoiceItems.length > 0) {
      console.log('🔍 BACKEND: First item before save:', {
        supplierPrice: invoiceItems[0].supplierPrice,
        supplierMRP: invoiceItems[0].supplierMRP,
        billQuantity: invoiceItems[0].billQuantity,
        amountDifference: invoiceItems[0].amountDifference,
        ourDiscountExclGst: invoiceItems[0].ourDiscountExclGst
      });
    }

    // Save supplier invoice
    await supplierInvoice.save();

    // Safety net: if supplierBilledTotal is set but items don't have supplierPrice, calculate from invoice total
    if (supplierInvoice.supplierBilledTotal && supplierInvoice.items.length > 0) {
      let needsUpdate = false;
      supplierInvoice.items.forEach((item, idx) => {
        if (!item.supplierPrice && supplierInvoice.supplierBilledTotal > 0) {
          // Distribute total proportionally by unitPrice weight OR evenly if single item
          const totalItems = supplierInvoice.items.length;
          if (totalItems === 1) {
            const gst = item.gst || 0;
            const supplierBeforeGst = supplierInvoice.supplierBilledTotal / (1 + gst / 100);
            const billQty = item.billQuantity || item.quantity || 1;
            item.supplierPrice = supplierBeforeGst;
            item.supplierBillAmount = supplierBeforeGst;
            item.supplierMRP = supplierInvoice.supplierBilledTotal;
            item.billQuantity = billQty;
            item.ourMRP = item.unitPrice;
            item.poAmount = billQty * item.unitPrice;
            // Calculate difference
            const afterAllDiscounts = item.totalPrice || (item.quantity * item.unitPrice);
            const ourTotalBeforeGst = afterAllDiscounts / (1 + gst / 100);
            item.amountDifference = supplierBeforeGst - ourTotalBeforeGst;
            item.differencePercentage = ourTotalBeforeGst > 0 ? ((supplierBeforeGst - ourTotalBeforeGst) / ourTotalBeforeGst) * 100 : 0;
            // Discount percentages
            const qty = billQty;
            const afterDiscPerUnit = afterAllDiscounts / qty;
            const ourDiscIncl = item.unitPrice > 0 ? ((1 - afterDiscPerUnit / item.unitPrice) * 100) : 0;
            item.ourDiscountInclGst = ourDiscIncl;
            item.ourDiscountExclGst = 100 - ((100 - ourDiscIncl) / (1 + gst / 100));
            const suppPerUnit = supplierBeforeGst / qty;
            const suppPerUnitIncl = suppPerUnit * (1 + gst / 100);
            const suppDiscIncl = item.unitPrice > 0 ? ((1 - suppPerUnitIncl / item.unitPrice) * 100) : 0;
            item.supplierDiscountInclGst = suppDiscIncl;
            item.supplierDiscountExclGst = supplierBeforeGst > 0 ? (100 - ((100 - suppDiscIncl) / (1 + gst / 100))) : 0;
            item.afterDiscountAmount = afterAllDiscounts;
            item.afterDiscountCost = afterDiscPerUnit;
            needsUpdate = true;
          }
        }
      });
      if (needsUpdate) {
        await supplierInvoice.save();
        console.log('✅ Safety net: Patched item comparison fields from supplierBilledTotal');
      }
    }

    // Mark GRN as invoiced to prevent further editing
    // Also write back supplier cost per unit to GRN items for stock valuation
    const grnUpdateData = {
      isInvoiceCreated: true,
      supplierInvoiceId: supplierInvoice._id,
      invoiceCreatedAt: new Date(),
      status: 'Completed'
    };

    // Update GRN items with supplier cost per unit (for weighted avg in stock)
    const grnDoc = await GRN.findById(grnId);
    if (grnDoc && supplierInvoice.items) {
      grnDoc.items.forEach((grnItem, idx) => {
        // Find matching invoice item by productId
        const invoiceItem = supplierInvoice.items.find(ii => 
          ii.product && grnItem.productId && 
          ii.product.toString() === grnItem.productId.toString()
        );
        if (invoiceItem && invoiceItem.supplierPrice) {
          const billQty = invoiceItem.billQuantity || invoiceItem.quantity || 1;
          // supplierPrice = total before GST for the line; divide by billQty for per-unit
          grnItem.supplierCostPerUnit = invoiceItem.supplierPrice / billQty;
        }
      });
      grnDoc.isInvoiceCreated = true;
      grnDoc.supplierInvoiceId = supplierInvoice._id;
      grnDoc.invoiceCreatedAt = new Date();
      grnDoc.status = 'Completed';
      await grnDoc.save();
    } else {
      await GRN.findByIdAndUpdate(grnId, grnUpdateData);
    }

    console.log(`GRN ${grn.grnNo} marked as invoiced and locked for editing`);

    // Apply approval side-effects (JournalVoucher, SupplierLedger, PurchaseSchemes) if created directly as Approved
    if (supplierInvoice.status === "Approved") {
      supplierInvoice.approvedBy = req.user._id;
      supplierInvoice.approvedAt = new Date();
      await supplierInvoice.save();
      await applySupplierInvoiceApprovalEffects(supplierInvoice, req.dbConnection, req.user._id);
    }

    // Populate the created invoice for response
    const populatedInvoice = await SupplierInvoice.findById(supplierInvoice._id)
      .populate("supplier")
      .populate("grn")
      .populate("purchaseOrder")
      .populate("items.product")
      .populate("items.warehouse", "name")
      .populate("createdBy", "name email");

    res.status(201).json({
      success: true,
      message: "Supplier invoice created successfully",
      supplierInvoice: populatedInvoice
    });
  } catch (error) {
    if (handlePeriodLockError(error, res)) return;
    console.error("Create Supplier Invoice Error:", error);
    
    // Handle duplicate invoice number error
    if (error.code === 11000) {
      console.error("Duplicate key error:", error.keyPattern, error.keyValue);
      return res.status(400).json({
        success: false,
        message: "Invoice number already exists or duplicate key error",
        error: error.message
      });
    }

    // Handle validation errors
    if (error.name === 'ValidationError') {
      const messages = Object.values(error.errors).map(err => err.message);
      console.error("Validation errors:", error.errors);
      return res.status(400).json({
        success: false,
        message: "Validation error",
        errors: messages
      });
    }

    res.status(500).json({
      success: false,
      message: "Error creating supplier invoice",
      error: error.message
    });
  } finally {
    if (grnInvoiceLease) {
      try {
        await StockMovementService.releaseStockLeases(req.dbConnection, grnInvoiceLease);
      } catch (_) {}
    }
  }
};

// @desc    Update supplier invoice
// @route   PUT /api/supplier-invoices/:id
// @access  Private
export const updateSupplierInvoice = async (req, res) => {
  try {
    const { SupplierInvoice } = getModels(req.dbConnection);
    const { id } = req.params;
    
    // Find the supplier invoice
    const supplierInvoice = await SupplierInvoice.findById(id);
    if (!supplierInvoice) {
      return res.status(404).json({
        success: false,
        message: "Supplier invoice not found"
      });
    }

    // Allow editing of draft and pending invoices
    if (!["Draft", "Pending"].includes(supplierInvoice.status)) {
      return res.status(400).json({
        success: false,
        message: "Can only edit draft or pending invoices"
      });
    }

    // Block edits to an invoice dated in a closed financial year
    await assertPeriodOpen(req.dbConnection, supplierInvoice.invoiceDate, 'supplier invoice');
    const beforeSnapshot = supplierInvoice.toObject();

    // Validate status transitions
    const { status, paymentStatus } = req.body;
    if (status) {
      const validTransitions = {
        "Draft": ["Pending", "Approved", "Cancelled"], // Allow Draft → Approved directly
        "Pending": ["Approved", "Paid", "Cancelled"],
        "Approved": ["Paid", "Cancelled"],
        "Paid": [], // Cannot change from paid
        "Cancelled": [] // Cannot change from cancelled
      };
      
      if (validTransitions[supplierInvoice.status] && !validTransitions[supplierInvoice.status].includes(status)) {
        return res.status(400).json({
          success: false,
          message: `Cannot change status from ${supplierInvoice.status} to ${status}`
        });
      }
    }

    // Whitelist editable fields and save via Mongoose document so pre('save') runs consistently
    const previousStatus = supplierInvoice.status;
    if (req.body.invoiceDate) supplierInvoice.invoiceDate = req.body.invoiceDate;
    if (req.body.creditDays !== undefined && req.body.creditDays !== null && req.body.creditDays !== '') {
      const parsedCd = Number(req.body.creditDays);
      if (Number.isFinite(parsedCd) && parsedCd >= 0) {
        supplierInvoice.creditDays = Math.trunc(parsedCd);
      }
    }
    if (req.body.remarks !== undefined) supplierInvoice.remarks = req.body.remarks;
    if (req.body.supplierBilledTotal !== undefined) supplierInvoice.supplierBilledTotal = req.body.supplierBilledTotal;
    if (req.body.purchaseDiscountSummary !== undefined) supplierInvoice.purchaseDiscountSummary = req.body.purchaseDiscountSummary;

    if (Array.isArray(req.body.items) && req.body.items.length > 0) {
      const { GRN } = getModels(req.dbConnection);
      const linkedGrn = supplierInvoice.grn ? await GRN.findById(supplierInvoice.grn).lean() : null;
      if (linkedGrn) {
        const grnMaxByProduct = new Map();
        for (const gi of linkedGrn.items || []) {
          const pid = String(gi.productId?._id || gi.productId);
          const allowed = Math.max(Number(gi.acceptedQuantity || 0), Number(gi.companyBillQuantity || 0));
          grnMaxByProduct.set(pid, (grnMaxByProduct.get(pid) || 0) + allowed);
        }
        const reqByProduct = new Map();
        for (const item of req.body.items) {
          const pid = String(item.productId || item.product?._id || item.product || '');
          const qty = Number(item.quantity || 0);
          if (!pid || !grnMaxByProduct.has(pid)) {
            return res.status(400).json({
              success: false,
              message: `Product ${item.productName || pid} is not part of linked GRN`
            });
          }
          if (!Number.isFinite(qty) || qty < 0) {
            return res.status(400).json({ success: false, message: 'Invalid item quantity' });
          }
          reqByProduct.set(pid, (reqByProduct.get(pid) || 0) + qty);
        }
        for (const [pid, reqQty] of reqByProduct.entries()) {
          if (reqQty > (grnMaxByProduct.get(pid) || 0)) {
            return res.status(400).json({
              success: false,
              message: `Invoice quantity (${reqQty}) exceeds GRN quantity (${grnMaxByProduct.get(pid) || 0})`
            });
          }
        }
      }

      supplierInvoice.items = req.body.items.map(item => {
        const quantity = Number(item.quantity || 0);
        const unitPrice = Number(item.unitPrice || 0);
        const baseAmount = quantity * unitPrice;

        const directDiscountAmount = item.purchaseDiscount?.directDiscountAmount || 0;
        const supplierExtraDiscountAmount = item.purchaseDiscount?.supplierExtraDiscountAmount || 0;
        const floatingDiscountAmount = item.purchaseDiscount?.floatingDiscountAmount || 0;
        const totalDiscountAmount = directDiscountAmount + supplierExtraDiscountAmount + floatingDiscountAmount;
        const afterAllDiscounts = baseAmount - totalDiscountAmount;
        const gstPercentage = item.gst || 0;
        const gstAmount = gstPercentage > 0 ? afterAllDiscounts - afterAllDiscounts / (1 + gstPercentage / 100) : 0;

        return {
          product: item.productId || item.product?._id || item.product,
          productCode: item.productCode,
          productName: item.productName,
          HSNCode: item.HSNCode,
          quantity,
          unitPrice,
          gst: gstPercentage,
          gstAmount,
          purchaseDiscount: item.purchaseDiscount || {},
          discountPercentage: item.discountPercentage || 0,
          discountAmount: item.discountAmount || totalDiscountAmount,
          subtotal: baseAmount,
          totalPrice: afterAllDiscounts,
          warehouse: item.warehouseId || item.warehouse || linkedGrn?.warehouseId,
          warehouseName: item.warehouseName,
          billQuantity: item.billQuantity || quantity,
          supplierPrice: item.supplierPrice || null,
          supplierBillAmount: item.supplierBillAmount || null,
          supplierMRP: item.supplierMRP || null,
          ourMRP: item.ourMRP || unitPrice,
          poAmount: item.poAmount || null,
          amountDifference: item.amountDifference || 0,
          differencePercentage: item.differencePercentage || 0,
          discountAmountPO: item.discountAmountPO || 0,
          discountPercentagePO: item.discountPercentagePO || 0,
          afterDiscountAmount: item.afterDiscountAmount || afterAllDiscounts,
          afterDiscountCost: item.afterDiscountCost || null,
          ourDiscountExclGst: item.ourDiscountExclGst || null,
          ourDiscountInclGst: item.ourDiscountInclGst || null,
          supplierDiscountExclGst: item.supplierDiscountExclGst || null,
          supplierDiscountInclGst: item.supplierDiscountInclGst || null
        };
      });
    }

    if (Object.prototype.hasOwnProperty.call(req.body, "serviceCharges")) {
      supplierInvoice.serviceCharges = normalizeServiceCharges(req.body.serviceCharges);
    }

    if (status) {
      supplierInvoice.status = status;
      if (status === "Approved") {
        supplierInvoice.approvedBy = req.user._id;
        supplierInvoice.approvedAt = new Date();
      }
      supplierInvoice.$where = { status: previousStatus };
    }

    await supplierInvoice.save();

    if (status === "Cancelled" && previousStatus !== "Cancelled") {
      const { GRN } = getModels(req.dbConnection);
      await unlockGrnFromInvoice(GRN, supplierInvoice.grn);
    }

    if (supplierInvoice.status === "Approved" && previousStatus !== "Approved") {
      await applySupplierInvoiceApprovalEffects(supplierInvoice, req.dbConnection, req.user._id);
    }

    const updatedInvoice = await SupplierInvoice.findById(id)
      .populate("supplier")
      .populate("grn")
      .populate("purchaseOrder")
      .populate("items.product")
      .populate("items.warehouse", "name")
      .populate("createdBy", "name email");

    await recordUpdate(req.dbConnection, {
      entity: 'SupplierInvoice',
      entityId: updatedInvoice._id,
      documentNumber: updatedInvoice.invoiceNumber,
      before: beforeSnapshot,
      after: updatedInvoice.toObject(),
      fields: ['invoiceDate', 'creditDays', 'remarks', 'subtotal', 'totalGst', 'totalDiscount', 'totalAmount', 'grandTotal', 'status', 'dueDate'],
      req,
    });

    res.json({
      success: true,
      message: "Supplier invoice updated successfully",
      supplierInvoice: updatedInvoice
    });
  } catch (error) {
    if (error.name === "DocumentNotFoundError" || error.name === "VersionError") {
      return res.status(409).json({
        success: false,
        message: "Supplier invoice was modified by another user. Please refresh and try again."
      });
    }
    if (handlePeriodLockError(error, res)) return;
    console.error("Update Supplier Invoice Error:", error);
    
    if (error.name === 'ValidationError') {
      const messages = Object.values(error.errors).map(err => err.message);
      return res.status(400).json({
        success: false,
        message: "Validation error",
        errors: messages
      });
    }

    res.status(500).json({
      success: false,
      message: "Error updating supplier invoice",
      error: error.message
    });
  }
};

// @desc    Update supplier invoice status
// @route   PATCH /api/supplier-invoices/:id/status
// @access  Private
export const updateSupplierInvoiceStatus = async (req, res) => {
  try {
    const { SupplierInvoice, SupplierLedger, Supplier, GRN } = getModels(req.dbConnection);
    const { status, remarks } = req.body;
    const { id } = req.params;

    // Find the supplier invoice
    const supplierInvoice = await SupplierInvoice.findById(id);
    if (!supplierInvoice) {
      return res.status(404).json({
        success: false,
        message: "Supplier invoice not found"
      });
    }

    const previousStatus = supplierInvoice.status;
    const validTransitions = {
      "Draft": ["Pending", "Approved", "Cancelled"],
      "Pending": ["Approved", "Cancelled"],
      "Approved": ["Paid", "Cancelled"],
      "Paid": [],
      "Cancelled": []
    };

    if (!validTransitions[previousStatus]?.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot change status from ${previousStatus} to ${status}`
      });
    }

    await assertPeriodOpen(req.dbConnection, supplierInvoice.invoiceDate || Date.now(), 'supplier invoice status update');

    supplierInvoice.status = status;
    if (remarks) {
      supplierInvoice.remarks = remarks;
    }

    if (status === "Approved") {
      supplierInvoice.approvedBy = req.user._id;
      supplierInvoice.approvedAt = new Date();
    }

    if (status === "Paid") {
      supplierInvoice.paymentDate = new Date();
      supplierInvoice.paymentStatus = "Paid";
    }

    supplierInvoice.$where = { status: previousStatus };
    await supplierInvoice.save();

    if (status === "Approved") {
      await applySupplierInvoiceApprovalEffects(supplierInvoice, req.dbConnection, req.user._id);
    }

    if (status === "Cancelled") {
      // Unlock GRN so a corrected invoice can be created if needed
      await unlockGrnFromInvoice(GRN, supplierInvoice.grn);

      if (previousStatus === "Approved") {
        await reverseSupplierInvoiceEntry(
          supplierInvoice,
          req.dbConnection,
          req.user._id,
          remarks || "Supplier invoice cancelled"
        );

        const existingInvLedger = await SupplierLedger.findOne({
          invoice: supplierInvoice._id,
          transactionType: "Invoice"
        }).lean();
        const reversalExists = await SupplierLedger.findOne({
          invoice: supplierInvoice._id,
          transactionType: "Adjustment",
          description: { $regex: /Cancelled/i }
        }).lean();

        if (existingInvLedger && !reversalExists) {
          const reversalAmt = Number(existingInvLedger.debitAmount || existingInvLedger.invoiceValue || 0);
          if (reversalAmt > 0) {
            const supplier = await Supplier.findById(supplierInvoice.supplier).lean();
            const lastEntry = await SupplierLedger.findOne(
              { supplier: supplierInvoice.supplier },
              {},
              { sort: { createdAt: -1 } }
            );
            const prevBal = lastEntry ? lastEntry.runningBalance : 0;
            const reversalEntry = new SupplierLedger({
              supplier: supplierInvoice.supplier,
              supplierName: supplier?.name || supplierInvoice.supplierName,
              supplierCode: supplier?.code || supplierInvoice.supplierCode,
              entryDate: new Date(),
              transactionType: "Adjustment",
              invoice: supplierInvoice._id,
              invoiceNumber: supplierInvoice.invoiceNumber,
              invoiceValue: reversalAmt,
              debitAmount: 0,
              creditAmount: reversalAmt,
              runningBalance: prevBal - reversalAmt,
              description: `Purchase Invoice ${supplierInvoice.invoiceNumber} Cancelled`,
              createdBy: req.user._id
            });
            await reversalEntry.save();
          }
        }
      }
    }

    // Populate updated invoice for response
    const updatedInvoice = await SupplierInvoice.findById(id)
      .populate("supplier")
      .populate("grn")
      .populate("purchaseOrder")
      .populate("items.product")
      .populate("items.warehouse", "name")
      .populate("approvedBy", "name email")
      .populate("createdBy", "name email");

    res.json({
      success: true,
      message: `Invoice ${status.toLowerCase()} successfully`,
      supplierInvoice: updatedInvoice
    });
  } catch (error) {
    if (error.name === "DocumentNotFoundError" || error.name === "VersionError") {
      return res.status(409).json({
        success: false,
        message: "Supplier invoice status was already updated by another user. Please refresh."
      });
    }
    if (handlePeriodLockError(error, res)) return;
    console.error("Update Supplier Invoice Status Error:", error);
    res.status(500).json({
      success: false,
      message: "Error updating supplier invoice status",
      error: error.message
    });
  }
};

// @desc    Delete supplier invoice
// @route   DELETE /api/supplier-invoices/:id
// @access  Private
export const deleteSupplierInvoice = async (req, res) => {
  try {
    const { SupplierInvoice, GRN, SupplierLedger } = getModels(req.dbConnection);
    const { id } = req.params;

    // Find the supplier invoice
    const supplierInvoice = await SupplierInvoice.findById(id);
    if (!supplierInvoice) {
      return res.status(404).json({
        success: false,
        message: "Supplier invoice not found"
      });
    }

    // Only allow deletion of draft invoices
    if (supplierInvoice.status !== "Draft") {
      return res.status(400).json({
        success: false,
        message: "Can only delete draft invoices"
      });
    }

    await assertPeriodOpen(req.dbConnection, supplierInvoice.invoiceDate || Date.now(), 'supplier invoice deletion');

    // Unlock the GRN cleanly and restore Received / Partially Received status
    await unlockGrnFromInvoice(GRN, supplierInvoice.grn);

    // Delete any associated supplier ledger entries (shouldn't exist for Draft, but clean up just in case)
    try {
      const deletedLedger = await SupplierLedger.deleteMany({ invoice: id });
      if (deletedLedger.deletedCount > 0) {
        console.log(`Deleted ${deletedLedger.deletedCount} orphaned ledger entries for invoice ${supplierInvoice.invoiceNumber}`);
      }
    } catch (ledgerError) {
      console.error("Error cleaning up ledger entries:", ledgerError.message);
    }

    // Delete the supplier invoice
    await SupplierInvoice.findByIdAndDelete(id);

    res.json({
      success: true,
      message: "Supplier invoice deleted successfully"
    });
  } catch (error) {
    console.error("Delete Supplier Invoice Error:", error);
    res.status(500).json({
      success: false,
      message: "Error deleting supplier invoice",
      error: error.message
    });
  }
};

// @desc    Get GRNs available for invoice creation
// @route   GET /api/supplier-invoices/available-grns
// @access  Private
export const getAvailableGRNs = async (req, res) => {
  try {
    const { GRN, SupplierInvoice } = getModels(req.dbConnection);
    const { supplier } = req.query;

    console.log('🔍 === GET AVAILABLE GRNs DEBUG ===');
    console.log('📥 Request params:', { supplier });
    
    // First, let's see ALL GRNs in the database
    const allGRNs = await GRN.find({}).select('grnNo status isInvoiceCreated supplierId').lean();
    console.log(`📊 Total GRNs in database: ${allGRNs.length}`);
    if (allGRNs.length > 0) {
      console.log('📋 All GRNs status breakdown:');
      allGRNs.forEach(grn => {
        console.log(`   - ${grn.grnNo}: status="${grn.status}", isInvoiceCreated=${grn.isInvoiceCreated}, supplierId=${grn.supplierId}`);
      });
    } else {
      console.log('⚠️ No GRNs found in database at all!');
    }

    // Build query for GRNs that don't have invoices yet
    // ONLY allow "Received" and "Partially Received" GRNs for invoice creation
    const query = { 
      status: { $in: ["Received", "Partially Received"] },
      // Match GRNs where isInvoiceCreated is false OR doesn't exist (undefined)
      $or: [
        { isInvoiceCreated: false },
        { isInvoiceCreated: { $exists: false } }
      ]
    };
    if (supplier) {
      query.supplierId = supplier;
      console.log(`🔍 Filtering by supplier: ${supplier}`);
    }

    console.log('🔍 Query:', JSON.stringify(query));

    // Get GRNs that don't have invoices
    const grns = await GRN.find(query)
      .populate("supplierId", "name code")
      .populate("poId", "poNumber")
      .populate("items.productId", "productCode itemName gst mrp")
      .populate("warehouseId", "name")
      .sort({ createdAt: -1 })
      .lean();

    console.log(`📦 Found ${grns.length} GRNs matching query`);

    // Filter out GRNs that already have invoices (double-check)
    const availableGRNs = [];
    for (const grn of grns) {
      const existingInvoice = await SupplierInvoice.findOne({ grn: grn._id });
      if (!existingInvoice) {
        availableGRNs.push(grn);
        console.log(`✅ Available: ${grn.grnNo}`);
      } else {
        console.log(`⏭️ Skipping GRN ${grn.grnNo} - already has invoice ${existingInvoice.invoiceNumber}`);
      }
    }

    console.log(`✅ Returning ${availableGRNs.length} available GRNs`);
    console.log('🔍 === END DEBUG ===');

    res.json({
      success: true,
      grns: availableGRNs
    });
  } catch (error) {
    console.error("❌ Get Available GRNs Error:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching available GRNs",
      error: error.message
    });
  }
};

// @desc    Get supplier invoice statistics
// @route   GET /api/supplier-invoices/stats/summary
// @access  Private
export const getSupplierInvoiceStats = async (req, res) => {
  try {
    const { SupplierInvoice } = getModels(req.dbConnection);
    const { startDate, endDate, supplier, status } = req.query;

    // Build match query for filters
    const matchQuery = {};
    
    if (startDate || endDate) {
      matchQuery.invoiceDate = {};
      if (startDate) matchQuery.invoiceDate.$gte = new Date(startDate);
      if (endDate) matchQuery.invoiceDate.$lte = new Date(endDate);
    }
    
    if (supplier) matchQuery.supplier = supplier;
    if (status) matchQuery.status = status;

    // Get overall statistics
    const stats = await SupplierInvoice.aggregate([
      { $match: matchQuery },
      {
        $group: {
          _id: null,
          totalInvoices: { $sum: 1 },
          totalValue: { $sum: { $ifNull: ["$supplierBilledTotal", "$totalAmount"] } },
          draftInvoices: {
            $sum: { $cond: [{ $eq: ["$status", "Draft"] }, 1, 0] }
          },
          pendingInvoices: {
            $sum: { $cond: [{ $eq: ["$status", "Pending"] }, 1, 0] }
          },
          approvedInvoices: {
            $sum: { $cond: [{ $eq: ["$status", "Approved"] }, 1, 0] }
          },
          paidInvoices: {
            $sum: { $cond: [{ $eq: ["$status", "Paid"] }, 1, 0] }
          },
          cancelledInvoices: {
            $sum: { $cond: [{ $eq: ["$status", "Cancelled"] }, 1, 0] }
          },
          totalItems: { $sum: { $sum: "$items.quantity" } }
        }
      }
    ]);

    // Get status-wise statistics
    const statusStats = await SupplierInvoice.aggregate([
      { $match: matchQuery },
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
          totalValue: { $sum: "$totalAmount" },
          avgInvoiceValue: { $avg: "$totalAmount" },
          minInvoiceValue: { $min: "$totalAmount" },
          maxInvoiceValue: { $max: "$totalAmount" }
        }
      }
    ]);

    // Get monthly trends
    const monthlyTrends = await SupplierInvoice.aggregate([
      { $match: matchQuery },
      {
        $group: {
          _id: {
            year: { $year: "$invoiceDate" },
            month: { $month: "$invoiceDate" }
          },
          invoiceCount: { $sum: 1 },
          totalValue: { $sum: "$totalAmount" },
          avgInvoiceValue: { $avg: "$totalAmount" }
        }
      },
      { $sort: { "_id.year": 1, "_id.month": 1 } },
      { $limit: 12 }
    ]);

    // Get top suppliers
    const topSuppliers = await SupplierInvoice.aggregate([
      { $match: matchQuery },
      {
        $group: {
          _id: "$supplier",
          supplierName: { $first: "$supplierName" },
          invoiceCount: { $sum: 1 },
          totalValue: { $sum: "$totalAmount" },
          avgInvoiceValue: { $avg: "$totalAmount" }
        }
      },
      { $sort: { totalValue: -1 } },
      { $limit: 10 }
    ]);

    res.json({
      success: true,
      stats: stats[0] || {
        totalInvoices: 0,
        totalValue: 0,
        draftInvoices: 0,
        pendingInvoices: 0,
        approvedInvoices: 0,
        paidInvoices: 0,
        cancelledInvoices: 0,
        totalItems: 0
      },
      statusStats,
      monthlyTrends,
      topSuppliers
    });
  } catch (error) {
    console.error("Get Supplier Invoice Stats Error:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching supplier invoice statistics",
      error: error.message
    });
  }
};
