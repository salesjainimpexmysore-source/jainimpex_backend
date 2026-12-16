import mongoose from "mongoose";
import { creditNoteSchema } from "../models/CreditNote.js";
import { dealerInvoiceSchema } from "../models/DealerInvoice.js";
import { dealerSchema } from "../models/Dealer.js";
import { dealerLedgerSchema } from "../models/DealerLedger.js";
import { stockMovementSchema } from "../models/Stock.js";
import { warehouseSchema } from "../models/Warehouse.js";
import { productSchema } from "../models/Product.js";
import { damagedReturnSchema } from "../models/DamagedReturn.js";
import { categorySchema } from "../models/Category.js";
import { subcategorySchema } from "../models/Subcategory.js";
import StockMovementService from "../services/stockMovementService.js";
import StockArrivalService from "../services/stockArrivalService.js";
import { acquireDealerCreditLock } from "../services/dealerCreditService.js";
import { createCreditNoteEntry, reverseCreditNoteEntry } from "../services/accountingService.js";
import { assertPeriodOpen, handlePeriodLockError } from "../services/periodLockService.js";

const getModels = (dbConnection) => {
  return {
    CreditNote: dbConnection.models.CreditNote || dbConnection.model('CreditNote', creditNoteSchema),
    DealerInvoice: dbConnection.models.DealerInvoice || dbConnection.model('DealerInvoice', dealerInvoiceSchema),
    Dealer: dbConnection.models.Dealer || dbConnection.model('Dealer', dealerSchema),
    DealerLedger: dbConnection.models.DealerLedger || dbConnection.model('DealerLedger', dealerLedgerSchema),
    StockMovement: dbConnection.models.StockMovement || dbConnection.model('StockMovement', stockMovementSchema),
    Warehouse: dbConnection.models.Warehouse || dbConnection.model('Warehouse', warehouseSchema),
    Product: dbConnection.models.Product || dbConnection.model('Product', productSchema),
    DamagedReturn: dbConnection.models.DamagedReturn || dbConnection.model('DamagedReturn', damagedReturnSchema),
    Category: dbConnection.models.Category || dbConnection.model('Category', categorySchema),
    Subcategory: dbConnection.models.Subcategory || dbConnection.model('Subcategory', subcategorySchema)
  };
};

const round2 = (n) => Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;

const normalizeCondition = (val) => (val === 'Damaged' ? 'Damaged' : 'Good');

const normalizeReturnItems = async ({
  CreditNote,
  Product,
  returnMode = 'invoice',
  originalInvoice = null,
  rawItems,
  excludeCreditNoteId = null
}) => {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return { items: [], computedTotal: 0, totalGst: 0 };
  }

  if (returnMode === 'manual') {
    const productIds = rawItems
      .map((r) => (r.product?._id || r.product || r.productId)?.toString())
      .filter(Boolean);
    const productDocs = await Product.find({ _id: { $in: productIds } })
      .select('itemName productCode mrp unitPrice gst')
      .lean();
    const productMap = new Map(productDocs.map((p) => [p._id.toString(), p]));

    const normalized = [];
    let computedTotal = 0;
    let totalGst = 0;

    for (const raw of rawItems) {
      const pid = (raw.product?._id || raw.product || raw.productId)?.toString();
      const qty = Number(raw.quantity || 0);
      const prodDoc = pid ? productMap.get(pid) : null;
      if (!pid || !prodDoc || !Number.isFinite(qty) || qty <= 0) {
        const err = new Error("Each returned item must specify a valid product and positive quantity");
        err.statusCode = 400;
        throw err;
      }

      const mrp = raw.mrp !== undefined && raw.mrp !== null && raw.mrp !== ''
        ? Number(raw.mrp)
        : (prodDoc.mrp ?? prodDoc.unitPrice ?? null);
      const discountPercentage = Math.max(0, Math.min(100, Number(raw.discountPercentage || 0)));

      let unitPrice = raw.unitPrice !== undefined && raw.unitPrice !== null && raw.unitPrice !== ''
        ? Number(raw.unitPrice)
        : null;
      if (unitPrice === null && mrp !== null) {
        unitPrice = round2(Number(mrp) * (1 - discountPercentage / 100));
      }
      if (unitPrice === null || !Number.isFinite(unitPrice) || unitPrice < 0) {
        const err = new Error(`Valid return price is required for ${prodDoc.itemName}`);
        err.statusCode = 400;
        throw err;
      }

      const gstRate = raw.gst !== undefined && raw.gst !== null && raw.gst !== ''
        ? Number(raw.gst)
        : Number(prodDoc.gst || 0);

      const grossLine = round2(qty * unitPrice);
      const deductionPercentage = Math.max(0, Math.min(100, Number(raw.deductionPercentage || 0)));
      const deductionAmount = raw.deductionAmount !== undefined && raw.deductionAmount !== null && Number(raw.deductionAmount) > 0
        ? round2(Number(raw.deductionAmount))
        : (deductionPercentage > 0 ? round2((grossLine * deductionPercentage) / 100) : 0);
      const lineTotal = Math.max(0, round2(grossLine - deductionAmount));
      const lineGst = gstRate > 0 ? round2(lineTotal - (lineTotal / (1 + gstRate / 100))) : 0;

      computedTotal = round2(computedTotal + lineTotal);
      totalGst = round2(totalGst + lineGst);

      normalized.push({
        product: new mongoose.Types.ObjectId(pid),
        productName: prodDoc.itemName || raw.productName || '',
        productCode: prodDoc.productCode || raw.productCode || '',
        quantity: qty,
        unitPrice: round2(unitPrice),
        gst: gstRate,
        gstAmount: lineGst,
        totalPrice: lineTotal,
        condition: normalizeCondition(raw.condition),
        mrp,
        discountPercentage,
        deductionPercentage,
        deductionAmount,
        reason: raw.reason || ''
      });
    }

    return { items: normalized, computedTotal, totalGst };
  }

  const invoicedQtyByProduct = new Map();
  const invoiceLineByProduct = new Map();
  for (const invLine of originalInvoice.items || []) {
    const pid = (invLine.product?._id || invLine.product)?.toString();
    if (!pid) continue;
    invoicedQtyByProduct.set(pid, (invoicedQtyByProduct.get(pid) || 0) + Number(invLine.quantity || 0));
    if (!invoiceLineByProduct.has(pid)) {
      invoiceLineByProduct.set(pid, invLine);
    }
  }

  const activeQuery = {
    originalInvoice: originalInvoice._id,
    status: { $in: ["Pending", "Approved", "Partial"] }
  };
  if (excludeCreditNoteId) {
    activeQuery._id = { $ne: excludeCreditNoteId };
  }
  const existingCredits = await CreditNote.find(activeQuery).select("items").lean();
  const creditedQtyByProduct = new Map();
  for (const cn of existingCredits) {
    for (const cnItem of cn.items || []) {
      const pid = (cnItem.product?._id || cnItem.product)?.toString();
      if (!pid) continue;
      creditedQtyByProduct.set(pid, (creditedQtyByProduct.get(pid) || 0) + Number(cnItem.quantity || 0));
    }
  }

  const normalized = [];
  const batchQtyByProduct = new Map();
  let computedTotal = 0;
  let totalGst = 0;

  for (const raw of rawItems) {
    const pid = (raw.product?._id || raw.product || raw.productId)?.toString();
    const qty = Number(raw.quantity || 0);
    if (!pid || !Number.isFinite(qty) || qty <= 0) {
      const err = new Error("Each returned item must specify a valid product and positive quantity");
      err.statusCode = 400;
      throw err;
    }

    const invLine = invoiceLineByProduct.get(pid);
    if (!invLine) {
      const err = new Error(`Product ${raw.productName || pid} does not belong to invoice ${originalInvoice.invoiceNumber}`);
      err.statusCode = 400;
      throw err;
    }

    const invoicedQty = invoicedQtyByProduct.get(pid) || 0;
    const alreadyCredited = creditedQtyByProduct.get(pid) || 0;
    const batchQty = (batchQtyByProduct.get(pid) || 0) + qty;
    const remainingQty = Math.max(0, invoicedQty - alreadyCredited);
    if (batchQty > remainingQty + 0.0001) {
      const err = new Error(
        `Return quantity (${batchQty}) for ${invLine.productName || pid} exceeds remaining returnable quantity (${remainingQty})`
      );
      err.statusCode = 400;
      throw err;
    }
    batchQtyByProduct.set(pid, batchQty);

    const invLineTotal = Number(invLine.totalAmount ?? invLine.totalPrice ?? 0);
    const invLineQty = Number(invLine.quantity || 1);
    const defaultUnitPrice = invLineQty > 0 && invLineTotal > 0
      ? round2(invLineTotal / invLineQty)
      : Number(invLine.unitPrice || 0);

    const unitPrice = raw.unitPrice !== undefined && raw.unitPrice !== null
      ? Number(raw.unitPrice)
      : defaultUnitPrice;
    const gstRate = raw.gst !== undefined && raw.gst !== null
      ? Number(raw.gst)
      : Number(invLine.gst || 0);

    const grossLine = round2(qty * unitPrice);
    const deductionPercentage = Math.max(0, Math.min(100, Number(raw.deductionPercentage || 0)));
    const deductionAmount = raw.deductionAmount !== undefined && raw.deductionAmount !== null && Number(raw.deductionAmount) > 0
      ? round2(Number(raw.deductionAmount))
      : (deductionPercentage > 0 ? round2((grossLine * deductionPercentage) / 100) : 0);
    const lineTotal = Math.max(0, round2(grossLine - deductionAmount));
    // unitPrice in invoice/returns is GST-inclusive MRP/rate: extract embedded GST rather than adding on top
    const lineGst = gstRate > 0 ? round2(lineTotal - (lineTotal / (1 + gstRate / 100))) : 0;

    computedTotal = round2(computedTotal + lineTotal);
    totalGst = round2(totalGst + lineGst);

    normalized.push({
      product: new mongoose.Types.ObjectId(pid),
      productName: invLine.productName || invLine.product?.itemName || raw.productName || '',
      productCode: invLine.productCode || invLine.product?.productCode || raw.productCode || '',
      quantity: qty,
      unitPrice,
      gst: gstRate,
      gstAmount: lineGst,
      totalPrice: lineTotal,
      condition: normalizeCondition(raw.condition),
      mrp: invLine.unitPrice || null,
      discountPercentage: Number(invLine.effectiveDiscountPercentage ?? invLine.discountPercentage ?? 0),
      deductionPercentage,
      deductionAmount,
      reason: raw.reason || ''
    });
  }

  return { items: normalized, computedTotal, totalGst };
};

const applyCreditNoteApprovalEffects = async ({ dbConnection, session, creditNote, userId }) => {
  const { DealerLedger } = getModels(dbConnection);
  await acquireDealerCreditLock(dbConnection, creditNote.dealer, session);

  const postingKey = `credit-note:${creditNote._id}:original`;
  const existingLedger = await DealerLedger.findOne({
    $or: [
      { postingKey },
      { creditNote: creditNote._id, creditAmount: { $gt: 0 } }
    ]
  }).session(session);

  if (!existingLedger) {
    const ledgerEntry = new DealerLedger({
      dealer: creditNote.dealer,
      dealerName: creditNote.dealerName,
      dealerCode: creditNote.dealerCode,
      entryDate: creditNote.creditNoteDate || new Date(),
      transactionType: "Credit Note",
      creditNote: creditNote._id,
      creditNoteNumber: creditNote.creditNoteNumber,
      creditAmount: creditNote.creditAmount,
      debitAmount: 0,
      postingKey,
      description: `Credit Note ${creditNote.creditNoteNumber} - ${creditNote.creditReason}`,
      remarks: creditNote.creditReason,
      paymentMethod: creditNote.paymentMethod || undefined,
      chequeDetails: creditNote.chequeDetails || undefined,
      upiDetails: creditNote.upiDetails || undefined,
      bankTransferDetails: creditNote.bankTransferDetails || undefined,
      createdBy: userId
    });
    await ledgerEntry.save({ session });
  }

  await createCreditNoteEntry(creditNote, dbConnection, userId, { session, throwOnError: false });

  const { DamagedReturn } = getModels(dbConnection);
  const items = Array.isArray(creditNote.items) ? creditNote.items : [];
  const goodItems = items.filter((item) => item.condition !== 'Damaged');
  const damagedItems = items.filter((item) => item.condition === 'Damaged');

  const affectedStockKeys = [];
  if (goodItems.length > 0 && creditNote.warehouse) {
    const movements = goodItems.map((item, idx) => ({
      productId: item.product,
      warehouseId: creditNote.warehouse,
      type: 'IN',
      quantity: Number(item.quantity || 0),
      referenceNo: creditNote.creditNoteNumber,
      referenceType: 'CREDIT_NOTE',
      movementRole: 'RETURN',
      operationKey: `credit-note:${creditNote._id}:return:${item._id || idx}`,
      date: creditNote.creditNoteDate || new Date(),
      remarks: `Sales Return (Good) - Credit Note ${creditNote.creditNoteNumber} (${item.productName || item.productCode || 'Item'})`,
      createdBy: userId
    }));
    await StockMovementService.appendMovements(movements, {
      dbConnection,
      session,
      allowNegative: false
    });
    for (const item of goodItems) {
      affectedStockKeys.push({ productId: item.product, warehouseId: creditNote.warehouse });
    }
  }

  // Damaged returned items do NOT enter sellable stock; track in DamagedReturn quarantine
  for (const item of damagedItems) {
    const existingDamaged = await DamagedReturn.findOne({
      creditNote: creditNote._id,
      product: item.product,
      status: { $ne: 'Cancelled' }
    }).session(session);
    if (!existingDamaged) {
      await DamagedReturn.create([{
        creditNote: creditNote._id,
        creditNoteNumber: creditNote.creditNoteNumber,
        returnMode: creditNote.returnMode || 'invoice',
        originalInvoiceNumber: creditNote.originalInvoiceNumber || null,
        dealer: creditNote.dealer,
        dealerName: creditNote.dealerName,
        dealerCode: creditNote.dealerCode,
        warehouse: creditNote.warehouse || undefined,
        warehouseName: creditNote.warehouseName || undefined,
        product: item.product,
        productName: item.productName,
        productCode: item.productCode,
        quantity: Number(item.quantity || 0),
        unitPrice: Number(item.unitPrice || 0),
        totalValue: Number(item.totalPrice || 0),
        reason: item.reason || creditNote.creditReason || 'Damaged Return',
        returnDate: creditNote.creditNoteDate || new Date(),
        status: 'Pending Action',
        createdBy: userId
      }], { session });
    }
  }

  return affectedStockKeys;
};

const reverseCreditNoteEffects = async ({ dbConnection, session, creditNote, userId, reason }) => {
  const { DealerLedger } = getModels(dbConnection);
  await acquireDealerCreditLock(dbConnection, creditNote.dealer, session);

  const hasOriginalLedger = await DealerLedger.exists({
    creditNote: creditNote._id,
    creditAmount: { $gt: 0 }
  }).session(session);

  if (hasOriginalLedger) {
    const reversalPostingKey = `credit-note:${creditNote._id}:reversal`;
    const alreadyReversed = await DealerLedger.exists({ postingKey: reversalPostingKey }).session(session);
    if (!alreadyReversed) {
      const reversalEntry = new DealerLedger({
        dealer: creditNote.dealer,
        dealerName: creditNote.dealerName,
        dealerCode: creditNote.dealerCode,
        entryDate: new Date(),
        transactionType: "Adjustment",
        creditNote: creditNote._id,
        creditNoteNumber: creditNote.creditNoteNumber,
        creditAmount: 0,
        debitAmount: creditNote.creditAmount,
        postingKey: reversalPostingKey,
        description: `Reversal of Credit Note ${creditNote.creditNoteNumber}${reason ? ` - ${reason}` : ''}`,
        remarks: reason || 'Credit Note Cancelled',
        createdBy: userId
      });
      await reversalEntry.save({ session });
    }
  }

  await reverseCreditNoteEntry(creditNote, dbConnection, userId, reason, {
    session,
    throwOnError: false,
    reversalDate: new Date()
  });

  const { DamagedReturn } = getModels(dbConnection);
  const goodItems = (creditNote.items || []).filter((item) => item.condition !== 'Damaged');

  if (goodItems.length > 0 && creditNote.warehouse) {
    const reversalMovements = goodItems.map((item, idx) => ({
      productId: item.product,
      warehouseId: creditNote.warehouse,
      type: 'OUT',
      quantity: Number(item.quantity || 0),
      referenceNo: creditNote.creditNoteNumber,
      referenceType: 'CREDIT_NOTE',
      movementRole: 'ADJUSTMENT',
      operationKey: `credit-note:${creditNote._id}:reversal:${item._id || idx}`,
      date: new Date(),
      remarks: `Reversal of Sales Return - Credit Note ${creditNote.creditNoteNumber}`,
      createdBy: userId
    }));
    await StockMovementService.appendMovements(reversalMovements, {
      dbConnection,
      session,
      allowNegative: false
    });
  }

  await DamagedReturn.updateMany(
    { creditNote: creditNote._id, status: { $ne: 'Cancelled' } },
    { $set: { status: 'Cancelled', resolutionNotes: reason || 'Credit Note Cancelled' } },
    { session }
  );
};

// Create Credit Note
export const createCreditNote = async (req, res) => {
  let stockLease = null;
  let session = null;
  let affectedStockKeys = [];

  try {
    const { CreditNote, DealerInvoice, Dealer, Product, Warehouse } = getModels(req.dbConnection);
    const {
      returnMode: rawReturnMode,
      originalInvoiceId,
      dealerId,
      creditAmount: rawCreditAmount,
      creditReason,
      status: requestedStatus = "Pending",
      remarks,
      internalNotes,
      paymentMethod,
      chequeDetails,
      upiDetails,
      bankTransferDetails,
      chequeRecord,
      items: rawItems = [],
      warehouseId,
      warehouse
    } = req.body;

    const returnMode = rawReturnMode === "manual" || !originalInvoiceId ? "manual" : "invoice";
    const resolvedWarehouseId = warehouseId || warehouse || null;

    let originalInvoice = null;
    let dealerDoc = null;

    if (returnMode === "invoice") {
      originalInvoice = await DealerInvoice.findById(originalInvoiceId)
        .populate('dealer', 'name code')
        .populate('items.product', 'itemName productCode');

      if (!originalInvoice) {
        return res.status(404).json({
          success: false,
          message: "Original invoice not found"
        });
      }

      if (originalInvoice.isDraft || ['Draft', 'Cancelled', 'Rejected'].includes(originalInvoice.status)) {
        return res.status(400).json({
          success: false,
          message: `Cannot create Credit Note against a ${originalInvoice.isDraft ? 'Draft' : originalInvoice.status} invoice`
        });
      }
      dealerDoc = originalInvoice.dealer;
    } else {
      if (!dealerId) {
        return res.status(400).json({
          success: false,
          message: "Dealer is required for manual sales return"
        });
      }
      dealerDoc = await Dealer.findById(dealerId).select('name code').lean();
      if (!dealerDoc) {
        return res.status(404).json({
          success: false,
          message: "Dealer not found"
        });
      }
      if (!Array.isArray(rawItems) || rawItems.length === 0) {
        return res.status(400).json({
          success: false,
          message: "At least one returned product is required for manual sales return"
        });
      }
    }

    await assertPeriodOpen(req.dbConnection, req.body.creditNoteDate || Date.now(), 'credit note');

    if (paymentMethod) {
      const validPaymentMethods = ["Cash", "UPI", "Cheque", "Bank Transfer"];
      if (!validPaymentMethods.includes(paymentMethod)) {
        return res.status(400).json({
          success: false,
          message: "Invalid payment method"
        });
      }
      if (paymentMethod === "Cheque" && !chequeDetails?.chequeNo) {
        return res.status(400).json({
          success: false,
          message: "Cheque number is required when payment method is Cheque"
        });
      }
      if (paymentMethod === "UPI" && !upiDetails?.upiId) {
        return res.status(400).json({
          success: false,
          message: "UPI ID is required when payment method is UPI"
        });
      }
      if (paymentMethod === "Bank Transfer" && !bankTransferDetails?.transactionId) {
        return res.status(400).json({
          success: false,
          message: "Transaction ID is required when payment method is Bank Transfer"
        });
      }
    }

    let warehouseDoc = null;
    const hasGoodItems = Array.isArray(rawItems) && rawItems.some((it) => it?.condition !== 'Damaged');
    if (hasGoodItems) {
      if (!resolvedWarehouseId) {
        return res.status(400).json({
          success: false,
          message: "Warehouse is required when returning Good (resalable) items on a Credit Note"
        });
      }
      warehouseDoc = await Warehouse.findById(resolvedWarehouseId).select('name').lean();
      if (!warehouseDoc) {
        return res.status(404).json({
          success: false,
          message: "Selected warehouse not found"
        });
      }
    } else if (resolvedWarehouseId) {
      warehouseDoc = await Warehouse.findById(resolvedWarehouseId).select('name').lean();
    }

    const { items: normalizedItems, computedTotal, totalGst } = await normalizeReturnItems({
      CreditNote,
      Product,
      returnMode,
      originalInvoice,
      rawItems
    });

    const creditAmount = rawCreditAmount !== undefined && rawCreditAmount !== null && rawCreditAmount !== ''
      ? round2(Number(rawCreditAmount))
      : computedTotal;

    if (!Number.isFinite(creditAmount) || creditAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: "Credit amount must be greater than 0"
      });
    }

    let remainingAmount = 0;
    if (returnMode === "invoice" && originalInvoice) {
      const existingCredits = await CreditNote.find({
        originalInvoice: originalInvoiceId,
        status: { $in: ["Pending", "Approved", "Partial"] }
      }).select("creditAmount").lean();

      const totalCreditedAmount = existingCredits.reduce((sum, credit) => sum + Number(credit.creditAmount || 0), 0);
      remainingAmount = round2(Number(originalInvoice.totalAmount || 0) - totalCreditedAmount);

      if (creditAmount > remainingAmount + 0.01) {
        return res.status(400).json({
          success: false,
          message: `Credit amount cannot exceed remaining amount of ₹${remainingAmount.toLocaleString()}`
        });
      }
    }

    // Only super_admin may approve immediately upon creation; all others create Pending
    const isSuperAdmin = req.user?.role === "super_admin" || req.user?.isSuperAdmin === true;
    const effectiveStatus = requestedStatus === "Approved" && isSuperAdmin
      ? "Approved"
      : "Pending";

    const goodNormalized = normalizedItems.filter((line) => line.condition !== 'Damaged');
    const leaseKeys = (effectiveStatus === "Approved" && goodNormalized.length > 0 && warehouseDoc)
      ? goodNormalized.map((line) => StockMovementService.stockKey(line.product, warehouseDoc._id))
      : [];

    if (leaseKeys.length > 0) {
      stockLease = await StockMovementService.acquireStockLeases(req.dbConnection, leaseKeys);
    }

    session = await req.dbConnection.startSession();
    let savedCreditNote = null;

    await session.withTransaction(async () => {
      const creditNoteData = {
        returnMode,
        originalInvoice: originalInvoice ? originalInvoice._id : null,
        originalInvoiceNumber: originalInvoice ? originalInvoice.invoiceNumber : null,
        dealer: dealerDoc._id,
        dealerName: dealerDoc.name,
        dealerCode: dealerDoc.code,
        creditNoteDate: req.body.creditNoteDate ? new Date(req.body.creditNoteDate) : new Date(),
        creditAmount,
        totalGst,
        creditReason,
        status: effectiveStatus,
        warehouse: warehouseDoc?._id || undefined,
        warehouseName: warehouseDoc?.name || undefined,
        items: normalizedItems,
        originalInvoiceAmount: originalInvoice ? originalInvoice.totalAmount : 0,
        remainingAmount: originalInvoice ? Math.max(0, round2(remainingAmount - creditAmount)) : 0,
        remarks: remarks || '',
        internalNotes: internalNotes || '',
        paymentMethod,
        chequeDetails: paymentMethod === "Cheque" ? chequeDetails : undefined,
        upiDetails: paymentMethod === "UPI" ? upiDetails : undefined,
        bankTransferDetails: paymentMethod === "Bank Transfer" ? bankTransferDetails : undefined,
        chequeRecord: paymentMethod === "Cheque" && chequeRecord ? chequeRecord : undefined,
        createdBy: req.user._id,
        ...(effectiveStatus === "Approved" ? {
          approvedBy: req.user._id,
          approvedAt: new Date()
        } : {})
      };

      const creditNote = new CreditNote(creditNoteData);
      try {
        await creditNote.save({ session });
      } catch (saveError) {
        if (saveError.code === 11000 && saveError.keyPattern?.creditNoteNumber) {
          creditNote.creditNoteNumber = `CN-${Date.now().toString().slice(-6)}`;
          await creditNote.save({ session });
        } else {
          throw saveError;
        }
      }

      if (effectiveStatus === "Approved") {
        affectedStockKeys = await applyCreditNoteApprovalEffects({
          dbConnection: req.dbConnection,
          session,
          creditNote,
          userId: req.user._id
        });
      }

      savedCreditNote = creditNote;
    });

    if (affectedStockKeys.length > 0) {
      StockArrivalService.refreshStockKeys(affectedStockKeys, req.dbConnection)
        .catch((err) => console.warn('Queue refresh after Credit Note failed:', err.message));
    }

    const populatedCreditNote = await CreditNote.findById(savedCreditNote._id)
      .populate('originalInvoice', 'invoiceNumber invoiceDate totalAmount')
      .populate('dealer', 'name code phone email address')
      .populate('warehouse', 'name code')
      .populate('createdBy', 'name email')
      .populate('approvedBy', 'name email');

    res.status(201).json({
      success: true,
      message: effectiveStatus === "Approved"
        ? "Credit note created and approved successfully"
        : "Credit note submitted for approval",
      creditNote: populatedCreditNote
    });

  } catch (error) {
    if (handlePeriodLockError(error, res)) return;
    if (error.statusCode) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message
      });
    }
    console.error("Error creating credit note:", error);
    res.status(500).json({
      success: false,
      message: "Error creating credit note",
      error: error.message
    });
  } finally {
    if (session) await session.endSession().catch(() => {});
    if (stockLease) await StockMovementService.releaseStockLeases(req.dbConnection, stockLease).catch(() => {});
  }
};

// Get All Credit Notes
export const getAllCreditNotes = async (req, res) => {
  try {
    const { CreditNote } = getModels(req.dbConnection);
    const {
      page = 1,
      limit = 10,
      status,
      dealerId,
      fromDate,
      toDate,
      search
    } = req.query;
    
    console.log("🔍 Backend received query params:", req.query);
    console.log("🔍 Parsed params:", { page, limit, status, dealerId, fromDate, toDate, search });

    // Build filter object
    const filter = {};
    
    if (status) {
      filter.status = status;
    }
    
    if (dealerId) {
      filter.dealer = dealerId;
    }
    
    if (fromDate || toDate) {
      filter.creditNoteDate = {};
      if (fromDate) filter.creditNoteDate.$gte = new Date(fromDate);
      if (toDate) filter.creditNoteDate.$lte = new Date(toDate);
    }
    
    if (search) {
      filter.$or = [
        { creditNoteNumber: { $regex: search, $options: 'i' } },
        { originalInvoiceNumber: { $regex: search, $options: 'i' } },
        { dealerName: { $regex: search, $options: 'i' } },
        { creditReason: { $regex: search, $options: 'i' } }
      ];
    }

    const skip = (page - 1) * limit;
    
    const creditNotes = await CreditNote.find(filter)
      .populate('originalInvoice', 'invoiceNumber invoiceDate totalAmount')
      .populate('dealer', 'name code phone email address')
      .populate('createdBy', 'name email')
      .populate('approvedBy', 'name email')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .lean();

    const total = await CreditNote.countDocuments(filter);
    
    const paginationData = {
      currentPage: parseInt(page),
      totalPages: Math.ceil(total / parseInt(limit)),
      totalItems: total,
      itemsPerPage: parseInt(limit),
      hasNextPage: parseInt(page) < Math.ceil(total / parseInt(limit)),
      hasPrevPage: parseInt(page) > 1
    };
    
    console.log("🔢 Pagination calculation:", {
      total,
      limit: parseInt(limit),
      page: parseInt(page),
      totalPages: paginationData.totalPages,
      calculation: `${total} / ${parseInt(limit)} = ${total / parseInt(limit)} -> ceil = ${Math.ceil(total / parseInt(limit))}`
    });

    res.json({
      success: true,
      creditNotes,
      pagination: paginationData
    });

  } catch (error) {
    console.error("Error fetching credit notes:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching credit notes",
      error: error.message
    });
  }
};

// Get Credit Note by ID
export const getCreditNoteById = async (req, res) => {
  try {
    const { CreditNote } = getModels(req.dbConnection);
    const { id } = req.params;

    const creditNote = await CreditNote.findById(id)
      .populate('originalInvoice', 'invoiceNumber invoiceDate totalAmount items')
      .populate('dealer', 'name code phone email address gst')
      .populate('createdBy', 'name email')
      .populate('approvedBy', 'name email');

    if (!creditNote) {
      return res.status(404).json({
        success: false,
        message: "Credit note not found"
      });
    }

    res.json({
      success: true,
      creditNote
    });

  } catch (error) {
    console.error("Error fetching credit note:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching credit note",
      error: error.message
    });
  }
};

// Update Credit Note (also supports status transitions safely)
export const updateCreditNote = async (req, res) => {
  let stockLease = null;
  let session = null;
  let affectedStockKeys = [];

  try {
    const { CreditNote, DealerInvoice, Warehouse } = getModels(req.dbConnection);
    const { id } = req.params;
    const {
      creditAmount,
      creditReason,
      status,
      remarks,
      internalNotes,
      rejectionReason,
      cancellationReason,
      paymentMethod,
      chequeDetails,
      upiDetails,
      bankTransferDetails,
      chequeRecord,
      items: rawItems,
      warehouseId,
      warehouse
    } = req.body;

    const existing = await CreditNote.findById(id);
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: "Credit note not found"
      });
    }

    const oldStatus = existing.status;
    const nextStatus = status !== undefined ? status : oldStatus;

    const allowedTransitions = {
      Pending: ["Pending", "Approved", "Rejected", "Partial", "Cancelled"],
      Partial: ["Partial", "Approved", "Rejected", "Cancelled"],
      Approved: ["Approved", "Cancelled"],
      Rejected: ["Rejected"],
      Cancelled: ["Cancelled"]
    };
    if (!(allowedTransitions[oldStatus] || []).includes(nextStatus)) {
      return res.status(400).json({
        success: false,
        message: `Cannot change Credit Note status from ${oldStatus} to ${nextStatus}`
      });
    }

    const mutatingFinancialFields = creditAmount !== undefined || rawItems !== undefined || warehouseId !== undefined || warehouse !== undefined;
    if (oldStatus !== "Pending" && mutatingFinancialFields) {
      return res.status(400).json({
        success: false,
        message: `Cannot edit amount, items, or warehouse on a ${oldStatus} Credit Note`
      });
    }

    await assertPeriodOpen(
      req.dbConnection,
      nextStatus === "Cancelled" ? new Date() : (existing.creditNoteDate || Date.now()),
      nextStatus === "Cancelled" ? "credit note cancellation" : "credit note"
    );

    let warehouseDoc = null;
    const targetWarehouseId = warehouseId || warehouse || existing.warehouse;
    if (targetWarehouseId) {
      warehouseDoc = await Warehouse.findById(targetWarehouseId).select('name').lean();
      if (!warehouseDoc && (warehouseId || warehouse)) {
        return res.status(404).json({ success: false, message: "Selected warehouse not found" });
      }
    }

    let nextItems = existing.items;
    let nextTotalGst = existing.totalGst || 0;
    let nextAmount = existing.creditAmount;

    if (oldStatus === "Pending") {
      const { Product } = getModels(req.dbConnection);
      const isManual = existing.returnMode === "manual" || !existing.originalInvoice;
      let originalInvoice = null;

      if (!isManual) {
        originalInvoice = await DealerInvoice.findById(existing.originalInvoice)
          .populate('items.product', 'itemName productCode');
        if (!originalInvoice) {
          return res.status(404).json({ success: false, message: "Original invoice not found" });
        }
      }

      if (rawItems !== undefined) {
        const hasGood = Array.isArray(rawItems) && rawItems.some((it) => it?.condition !== 'Damaged');
        if (hasGood && !warehouseDoc) {
          return res.status(400).json({
            success: false,
            message: "Warehouse is required when returning Good (resalable) items on a Credit Note"
          });
        }
        const normalized = await normalizeReturnItems({
          CreditNote,
          Product,
          returnMode: isManual ? 'manual' : 'invoice',
          originalInvoice,
          rawItems,
          excludeCreditNoteId: existing._id
        });
        nextItems = normalized.items;
        nextTotalGst = normalized.totalGst;
        if (creditAmount === undefined) {
          nextAmount = normalized.computedTotal;
        }
      }

      if (creditAmount !== undefined) {
        nextAmount = round2(Number(creditAmount));
      }

      if (!Number.isFinite(nextAmount) || nextAmount <= 0) {
        return res.status(400).json({ success: false, message: "Credit amount must be greater than 0" });
      }

      if (!isManual && originalInvoice) {
        const otherCredits = await CreditNote.find({
          originalInvoice: existing.originalInvoice,
          _id: { $ne: existing._id },
          status: { $in: ["Pending", "Approved", "Partial"] }
        }).select("creditAmount").lean();
        const alreadyCredited = otherCredits.reduce((s, c) => s + Number(c.creditAmount || 0), 0);
        const maxRemaining = round2(Number(originalInvoice.totalAmount || 0) - alreadyCredited);
        if (nextAmount > maxRemaining + 0.01) {
          return res.status(400).json({
            success: false,
            message: `Credit amount cannot exceed remaining amount of ₹${maxRemaining.toLocaleString()}`
          });
        }
      }
    }

    const goodNextItems = (nextItems || []).filter((line) => line.condition !== 'Damaged');
    const needsStockLease = (
      (oldStatus !== "Approved" && nextStatus === "Approved") ||
      (oldStatus === "Approved" && nextStatus === "Cancelled")
    ) && goodNextItems.length > 0 && (warehouseDoc?._id || existing.warehouse);

    if (needsStockLease) {
      const whId = warehouseDoc?._id || existing.warehouse;
      const leaseKeys = goodNextItems.map((line) => StockMovementService.stockKey(line.product, whId));
      stockLease = await StockMovementService.acquireStockLeases(req.dbConnection, leaseKeys);
    }

    session = await req.dbConnection.startSession();
    await session.withTransaction(async () => {
      const creditNote = await CreditNote.findById(id).session(session);
      if (!creditNote) {
        const err = new Error("Credit note not found");
        err.statusCode = 404;
        throw err;
      }

      if (oldStatus === "Pending") {
        creditNote.creditAmount = nextAmount;
        creditNote.totalGst = nextTotalGst;
        creditNote.items = nextItems;
        if (warehouseDoc) {
          creditNote.warehouse = warehouseDoc._id;
          creditNote.warehouseName = warehouseDoc.name;
        }
      }

      if (creditReason !== undefined) creditNote.creditReason = creditReason;
      if (remarks !== undefined) creditNote.remarks = remarks;
      if (internalNotes !== undefined) creditNote.internalNotes = internalNotes;
      if (paymentMethod !== undefined) creditNote.paymentMethod = paymentMethod;
      if (chequeDetails !== undefined) creditNote.chequeDetails = chequeDetails;
      if (upiDetails !== undefined) creditNote.upiDetails = upiDetails;
      if (bankTransferDetails !== undefined) creditNote.bankTransferDetails = bankTransferDetails;
      if (chequeRecord !== undefined) creditNote.chequeRecord = chequeRecord;

      creditNote.status = nextStatus;
      creditNote.updatedBy = req.user._id;

      if (nextStatus !== oldStatus) {
        if (nextStatus === "Approved" || nextStatus === "Rejected") {
          creditNote.approvedBy = req.user._id;
          creditNote.approvedAt = new Date();
          if (nextStatus === "Rejected" && rejectionReason) {
            creditNote.rejectionReason = rejectionReason;
          }
        }
        if (nextStatus === "Cancelled") {
          creditNote.cancelledBy = req.user._id;
          creditNote.cancelledAt = new Date();
          creditNote.cancellationReason = cancellationReason || rejectionReason || remarks || "Cancelled";
        }
      }

      await creditNote.save({ session });

      if (oldStatus !== "Approved" && nextStatus === "Approved") {
        affectedStockKeys = await applyCreditNoteApprovalEffects({
          dbConnection: req.dbConnection,
          session,
          creditNote,
          userId: req.user._id
        });
      } else if (oldStatus === "Pending" && ["Rejected", "Cancelled"].includes(nextStatus)) {
        const { DealerLedger } = getModels(req.dbConnection);
        await acquireDealerCreditLock(req.dbConnection, creditNote.dealer, session);
        await DealerLedger.deleteMany({ creditNote: creditNote._id }).session(session);
      } else if (oldStatus === "Approved" && nextStatus === "Cancelled") {
        await reverseCreditNoteEffects({
          dbConnection: req.dbConnection,
          session,
          creditNote,
          userId: req.user._id,
          reason: creditNote.cancellationReason
        });
      }
    });

    if (affectedStockKeys.length > 0) {
      StockArrivalService.refreshStockKeys(affectedStockKeys, req.dbConnection)
        .catch((err) => console.warn('Queue refresh after Credit Note approval failed:', err.message));
    }

    const updatedCreditNote = await CreditNote.findById(id)
      .populate('originalInvoice', 'invoiceNumber invoiceDate totalAmount')
      .populate('dealer', 'name code phone email address')
      .populate('warehouse', 'name code')
      .populate('createdBy', 'name email')
      .populate('approvedBy', 'name email');

    res.json({
      success: true,
      message: "Credit note updated successfully",
      creditNote: updatedCreditNote
    });

  } catch (error) {
    if (handlePeriodLockError(error, res)) return;
    if (error.statusCode || error.code === 'INSUFFICIENT_STOCK') {
      return res.status(error.statusCode || 400).json({
        success: false,
        message: error.message
      });
    }
    console.error("Error updating credit note:", error);
    res.status(500).json({
      success: false,
      message: "Error updating credit note",
      error: error.message
    });
  } finally {
    if (session) await session.endSession().catch(() => {});
    if (stockLease) await StockMovementService.releaseStockLeases(req.dbConnection, stockLease).catch(() => {});
  }
};

export const updateCreditNoteStatus = async (req, res) => {
  req.body = {
    status: req.body?.status,
    rejectionReason: req.body?.rejectionReason,
    cancellationReason: req.body?.cancellationReason,
    remarks: req.body?.remarks
  };
  return updateCreditNote(req, res);
};

// Delete Credit Note
export const deleteCreditNote = async (req, res) => {
  let session = null;
  try {
    const { CreditNote, DealerLedger } = getModels(req.dbConnection);
    const { id } = req.params;

    const creditNote = await CreditNote.findById(id);
    if (!creditNote) {
      return res.status(404).json({
        success: false,
        message: "Credit note not found"
      });
    }

    if (creditNote.status !== "Pending") {
      return res.status(400).json({
        success: false,
        message: "Only pending credit notes can be deleted. Cancel approved credit notes instead."
      });
    }

    session = await req.dbConnection.startSession();
    await session.withTransaction(async () => {
      await acquireDealerCreditLock(req.dbConnection, creditNote.dealer, session);
      // Clean up any legacy DealerLedger rows created before ledger posting moved to approval
      const legacyLedger = await DealerLedger.find({ creditNote: id }).session(session);
      if (legacyLedger.length > 0) {
        await DealerLedger.deleteMany({ creditNote: id }).session(session);
      }
      await CreditNote.findByIdAndDelete(id).session(session);
    });

    res.json({
      success: true,
      message: "Credit note deleted successfully"
    });

  } catch (error) {
    console.error("Error deleting credit note:", error);
    res.status(500).json({
      success: false,
      message: "Error deleting credit note",
      error: error.message
    });
  } finally {
    if (session) await session.endSession().catch(() => {});
  }
};

// Get Credit Notes for a specific dealer
export const getCreditNotesByDealer = async (req, res) => {
  try {
    const { CreditNote } = getModels(req.dbConnection);
    const { dealerId } = req.params;
    const { status } = req.query;

    const filter = { dealer: dealerId };
    if (status) {
      filter.status = status;
    }

    const creditNotes = await CreditNote.find(filter)
      .populate('originalInvoice', 'invoiceNumber invoiceDate totalAmount')
      .populate('dealer', 'name code')
      .sort({ createdAt: -1 });

    res.json({
      success: true,
      creditNotes
    });

  } catch (error) {
    console.error("Error fetching dealer credit notes:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching dealer credit notes",
      error: error.message
    });
  }
};

// Get Credit Notes for a specific invoice
export const getCreditNotesByInvoice = async (req, res) => {
  try {
    const { CreditNote } = getModels(req.dbConnection);
    const { invoiceId } = req.params;

    const creditNotes = await CreditNote.find({ originalInvoice: invoiceId })
      .populate('dealer', 'name code')
      .populate('createdBy', 'name email')
      .populate('approvedBy', 'name email')
      .sort({ createdAt: -1 });

    const totalCreditedAmount = creditNotes
      .filter(cn => cn.status === "Approved")
      .reduce((sum, cn) => sum + cn.creditAmount, 0);

    const activeCreditedAmount = creditNotes
      .filter(cn => ["Pending", "Approved", "Partial"].includes(cn.status))
      .reduce((sum, cn) => sum + cn.creditAmount, 0);

    const returnedQuantities = {};
    for (const cn of creditNotes) {
      if (!["Pending", "Approved", "Partial"].includes(cn.status)) continue;
      for (const item of cn.items || []) {
        const pid = (item.product?._id || item.product)?.toString();
        if (pid) {
          returnedQuantities[pid] = (returnedQuantities[pid] || 0) + Number(item.quantity || 0);
        }
      }
    }

    res.json({
      success: true,
      creditNotes,
      totalCreditedAmount,
      activeCreditedAmount,
      returnedQuantities
    });

  } catch (error) {
    console.error("Error fetching invoice credit notes:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching invoice credit notes",
      error: error.message
    });
  }
};

// Get Credit Note Statistics
export const getCreditNoteStats = async (req, res) => {
  try {
    const { CreditNote } = getModels(req.dbConnection);
    const { dealerId, fromDate, toDate } = req.query;

    const filter = {};
    if (dealerId) filter.dealer = dealerId;
    if (fromDate || toDate) {
      filter.creditNoteDate = {};
      if (fromDate) filter.creditNoteDate.$gte = new Date(fromDate);
      if (toDate) filter.creditNoteDate.$lte = new Date(toDate);
    }

    const [
      totalNotes,
      approvedNotes,
      pendingNotes,
      rejectedNotes,
      partialNotes,
      totalAmount,
      approvedAmount
    ] = await Promise.all([
      CreditNote.countDocuments(filter),
      CreditNote.countDocuments({ ...filter, status: "Approved" }),
      CreditNote.countDocuments({ ...filter, status: "Pending" }),
      CreditNote.countDocuments({ ...filter, status: "Rejected" }),
      CreditNote.countDocuments({ ...filter, status: "Partial" }),
      CreditNote.aggregate([
        { $match: filter },
        { $group: { _id: null, total: { $sum: "$creditAmount" } } }
      ]),
      CreditNote.aggregate([
        { $match: { ...filter, status: "Approved" } },
        { $group: { _id: null, total: { $sum: "$creditAmount" } } }
      ])
    ]);

    res.json({
      success: true,
      stats: {
        totalNotes,
        approvedNotes,
        pendingNotes,
        rejectedNotes,
        partialNotes,
        totalAmount: totalAmount[0]?.total || 0,
        approvedAmount: approvedAmount[0]?.total || 0,
        averagePerNote: totalNotes > 0 ? (totalAmount[0]?.total || 0) / totalNotes : 0
      }
    });

  } catch (error) {
    console.error("Error fetching credit note stats:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching credit note statistics",
      error: error.message
    });
  }
};

// Get price reference for manual sales return (Current MRP + Last sold price to this dealer / any dealer)
export const getReturnPriceReference = async (req, res) => {
  try {
    const { Product, DealerInvoice, Dealer } = getModels(req.dbConnection);
    const { dealerId, productId } = req.query;

    if (!productId) {
      return res.status(400).json({ success: false, message: "productId is required" });
    }

    const product = await Product.findById(productId)
      .select("itemName productCode mrp unitPrice gst category subcategory brand")
      .lean();
    if (!product) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }

    const prodObjId = new mongoose.Types.ObjectId(productId);
    const baseInvoiceFilter = {
      isDraft: { $ne: true },
      status: { $nin: ["Draft", "Cancelled", "Rejected"] },
      "items.product": prodObjId
    };

    const extractLineSummary = (inv) => {
      if (!inv) return null;
      const line = (inv.items || []).find(
        (it) => (it.product?._id || it.product)?.toString() === productId.toString()
      );
      if (!line) return null;
      const qty = Number(line.quantity || 1);
      const lineTotal = Number(line.totalAmount ?? line.totalPrice ?? 0);
      const netUnitPrice = qty > 0 && lineTotal > 0 ? round2(lineTotal / qty) : round2(Number(line.unitPrice || 0));
      const baseRate = Number(line.unitPrice || product.mrp || netUnitPrice);
      const derivedDisc = baseRate > 0 && netUnitPrice < baseRate
        ? round2(((baseRate - netUnitPrice) / baseRate) * 100)
        : 0;
      const effectiveDisc = Number(line.effectiveDiscountPercentage ?? line.discountPercentage ?? derivedDisc);
      return {
        invoiceId: inv._id,
        invoiceNumber: inv.invoiceNumber,
        invoiceDate: inv.invoiceDate,
        dealerName: inv.dealerName || inv.dealer?.name || "",
        quantity: qty,
        mrp: baseRate,
        effectiveDiscountPercentage: effectiveDisc,
        netUnitPrice,
        gst: Number(line.gst ?? product.gst ?? 0)
      };
    };

    let lastSoldToDealer = null;
    if (dealerId) {
      const dealerInv = await DealerInvoice.findOne({
        ...baseInvoiceFilter,
        dealer: new mongoose.Types.ObjectId(dealerId)
      })
        .sort({ invoiceDate: -1, createdAt: -1 })
        .select("invoiceNumber invoiceDate dealerName items")
        .lean();
      lastSoldToDealer = extractLineSummary(dealerInv);
    }

    const anyInv = await DealerInvoice.findOne(baseInvoiceFilter)
      .sort({ invoiceDate: -1, createdAt: -1 })
      .select("invoiceNumber invoiceDate dealerName items")
      .lean();
    const lastSoldAnyDealer = extractLineSummary(anyInv);

    // Check if dealer has a matching category/brand/subcategory discount in Dealer master
    let dealerDiscountPercentage = 0;
    if (dealerId) {
      const dealerDoc = await Dealer.findById(dealerId).select("categoryDiscounts").lean();
      const activeDiscounts = (dealerDoc?.categoryDiscounts || []).filter((d) => d.isActive !== false);
      const prodTargets = [product.subcategory, product.category, product.brand]
        .filter(Boolean)
        .map((id) => id.toString());
      for (const tId of prodTargets) {
        const match = activeDiscounts.find((d) => d.targetId?.toString() === tId);
        if (match) {
          dealerDiscountPercentage = Number(match.discountPercentage || 0);
          break;
        }
      }
    }

    res.json({
      success: true,
      reference: {
        product: {
          _id: product._id,
          itemName: product.itemName,
          productCode: product.productCode,
          mrp: product.mrp ?? product.unitPrice ?? 0,
          unitPrice: product.unitPrice ?? product.mrp ?? 0,
          gst: Number(product.gst || 0)
        },
        lastSoldToDealer,
        lastSoldAnyDealer,
        dealerDiscountPercentage
      }
    });
  } catch (error) {
    console.error("Error fetching return price reference:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching return price reference",
      error: error.message
    });
  }
};

// List dealer damaged returns (quarantine)
export const getDamagedReturns = async (req, res) => {
  try {
    const { DamagedReturn } = getModels(req.dbConnection);
    const { status, search = "" } = req.query;

    const filter = { status: { $ne: "Cancelled" } };
    if (status && status !== "all") {
      filter.status = status;
    }
    if (search && search.trim()) {
      const escaped = search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const regex = new RegExp(escaped, "i");
      filter.$or = [
        { creditNoteNumber: regex },
        { dealerName: regex },
        { productName: regex },
        { productCode: regex }
      ];
    }

    const records = await DamagedReturn.find(filter)
      .populate("warehouse", "name")
      .populate("resolvedBy", "name email")
      .sort({ returnDate: -1, createdAt: -1 })
      .limit(200)
      .lean();

    res.json({ success: true, damagedReturns: records });
  } catch (error) {
    console.error("Error fetching damaged returns:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching damaged returns",
      error: error.message
    });
  }
};

// Get products allowed for a specific dealer (matches Dealer Master allowedBrands/Categories/Subcategories)
export const getDealerAllowedProducts = async (req, res) => {
  try {
    const { Dealer, Product, Category, Subcategory } = getModels(req.dbConnection);
    const { dealerId } = req.params;

    const dealer = await Dealer.findById(dealerId)
      .select("allowedBrands allowedCategories allowedSubcategories")
      .lean();
    if (!dealer) {
      return res.status(404).json({ success: false, message: "Dealer not found" });
    }

    const brandIds = (dealer.allowedBrands || []).map((b) => (typeof b === "object" ? b._id : b)).filter(Boolean);
    const categoryIds = (dealer.allowedCategories || []).map((c) => (typeof c === "object" ? c._id : c)).filter(Boolean);
    const subcategoryIds = (dealer.allowedSubcategories || []).map((s) => (typeof s === "object" ? s._id : s)).filter(Boolean);

    let filter = { status: "active" };
    if (brandIds.length > 0) {
      if (categoryIds.length === 0 && subcategoryIds.length === 0) {
        filter = { status: "active", brand: { $in: brandIds } };
      } else {
        const orConditions = [];
        for (const brandId of brandIds) {
          const brandCats = categoryIds.length > 0
            ? (await Category.find({ _id: { $in: categoryIds }, brand: brandId }).select("_id").lean()).map((c) => c._id)
            : [];
          let brandSubs = [];
          if (subcategoryIds.length > 0) {
            const allBrandCats = await Category.find({ brand: brandId }).select("_id").lean();
            brandSubs = (await Subcategory.find({
              _id: { $in: subcategoryIds },
              category: { $in: allBrandCats.map((c) => c._id) }
            }).select("_id").lean()).map((s) => s._id);
          }

          if (brandSubs.length > 0) {
            orConditions.push({ status: "active", brand: brandId, subcategory: { $in: brandSubs } });
          } else if (brandCats.length > 0) {
            orConditions.push({ status: "active", brand: brandId, category: { $in: brandCats } });
          } else {
            orConditions.push({ status: "active", brand: brandId });
          }
        }
        filter = orConditions.length === 1 ? orConditions[0] : { $or: orConditions };
      }
    }

    const products = await Product.find(filter)
      .select("itemName productCode mrp unitPrice gst")
      .sort({ itemName: 1 })
      .lean();

    res.json({ success: true, products, count: products.length });
  } catch (error) {
    console.error("Error fetching dealer allowed products:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching dealer allowed products",
      error: error.message
    });
  }
};

// Update damaged return quarantine resolution (Supplier Claim or Scrap)
export const updateDamagedReturnStatus = async (req, res) => {
  try {
    const { DamagedReturn } = getModels(req.dbConnection);
    const { id } = req.params;
    const { status, supplierClaimRef = "", resolutionNotes = "" } = req.body;

    const allowed = ["Pending Action", "Claimed from Supplier", "Scrapped"];
    if (!allowed.includes(status)) {
      return res.status(400).json({ success: false, message: "Invalid status" });
    }

    const record = await DamagedReturn.findByIdAndUpdate(
      id,
      {
        status,
        supplierClaimRef: String(supplierClaimRef || "").trim(),
        resolutionNotes: String(resolutionNotes || "").trim(),
        resolvedBy: status === "Pending Action" ? null : req.user._id,
        resolvedAt: status === "Pending Action" ? null : new Date()
      },
      { new: true }
    ).populate("resolvedBy", "name email");

    if (!record) {
      return res.status(404).json({ success: false, message: "Damaged return record not found" });
    }

    res.json({ success: true, damagedReturn: record });
  } catch (error) {
    console.error("Error updating damaged return status:", error);
    res.status(500).json({
      success: false,
      message: "Error updating damaged return status",
      error: error.message
    });
  }
};
