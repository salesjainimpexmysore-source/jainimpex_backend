// purchaseOrderController.js - Fixed version
import { purchaseOrderSchema } from "../models/PurchaseOrder.js";
import { productSchema } from "../models/Product.js";
import { supplierSchema } from "../models/Supplier.js";
import { warehouseSchema } from "../models/Warehouse.js";
import { dealerPricingSchema } from "../models/DealerPricing.js";
import { dealerPricingHistorySchema } from "../models/DealerPricingHistory.js";
import { PurchaseWishlistSchema } from "../models/PurchaseWishlist.js";
import { generatePrefixedDocumentNumber } from "../utils/documentNumberService.js";

// Helper function to get models for the current company database
const getModels = (dbConnection) => {
  return {
    PurchaseOrder: dbConnection.models.PurchaseOrder || dbConnection.model('PurchaseOrder', purchaseOrderSchema),
    Product: dbConnection.models.Product || dbConnection.model('Product', productSchema),
    Supplier: dbConnection.models.Supplier || dbConnection.model('Supplier', supplierSchema),
    Warehouse: dbConnection.models.Warehouse || dbConnection.model('Warehouse', warehouseSchema),
    DealerPricing: dbConnection.models.DealerPricing || dbConnection.model('DealerPricing', dealerPricingSchema),
    DealerPricingHistory: dbConnection.models.DealerPricingHistory || dbConnection.model('DealerPricingHistory', dealerPricingHistorySchema),
    PurchaseWishlist: dbConnection.models.PurchaseWishlist || dbConnection.model('PurchaseWishlist', PurchaseWishlistSchema),
  };
};

const isPurchaseOrderExpired = (purchaseOrder, now = new Date()) => {
  if (!purchaseOrder) return false;
  if (purchaseOrder.status === 'Expired') return true;

  const expirationTime = purchaseOrder.expirationDate
    ? new Date(purchaseOrder.expirationDate).getTime()
    : null;
  return purchaseOrder.status === 'Approved'
    && Number.isFinite(expirationTime)
    && expirationTime <= now.getTime();
};

const sendExpiredPurchaseOrderResponse = (res, purchaseOrder) => res.status(409).json({
  success: false,
  code: 'PURCHASE_ORDER_EXPIRED',
  message: `Purchase order ${purchaseOrder.poNumber || ''} has expired and is read-only. Use the dedicated extension/reopen workflow if it must be reactivated.`,
});

const sendPurchaseOrderNotEditableResponse = (res, purchaseOrder) => res.status(409).json({
  success: false,
  code: 'PURCHASE_ORDER_NOT_EDITABLE',
  message: `Purchase order ${purchaseOrder.poNumber || ''} is ${purchaseOrder.status} and is read-only. Only active Draft purchase orders can be changed.`,
});

const sendPurchaseOrderLifecycleConflict = (res, purchaseOrder) => {
  if (!purchaseOrder) {
    return res.status(404).json({ success: false, message: 'Purchase order not found' });
  }
  if (isPurchaseOrderExpired(purchaseOrder)) {
    return sendExpiredPurchaseOrderResponse(res, purchaseOrder);
  }
  if (purchaseOrder.status !== 'Draft') {
    return sendPurchaseOrderNotEditableResponse(res, purchaseOrder);
  }
  return res.status(409).json({
    success: false,
    code: 'PURCHASE_ORDER_CONFLICT',
    message: `Purchase order ${purchaseOrder.poNumber || ''} changed while this update was being applied. Refresh and try again.`,
  });
};

// Add an atomic database precondition to Mongoose save(). Drafts do not expire;
// status alone protects edits and transitions from stale concurrent writes.
const saveActiveDraftPurchaseOrder = async (PurchaseOrder, purchaseOrder) => {
  purchaseOrder.$where = { status: 'Draft' };

  try {
    await purchaseOrder.save();
    return { saved: true, latest: purchaseOrder };
  } catch (error) {
    if (!['DocumentNotFoundError', 'VersionError'].includes(error?.name)) throw error;
    const latest = await PurchaseOrder.findById(purchaseOrder._id);
    return { saved: false, latest };
  }
};

// Generate PO Number atomically via Counter
const generatePONumber = async (dbConnection) => {
  const { PurchaseOrder } = getModels(dbConnection);
  const date = new Date();
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const datePrefix = `PO-${year}${month}${day}-`;

  return await generatePrefixedDocumentNumber(dbConnection, {
    counterId: `purchase-order-${year}${month}${day}`,
    Model: PurchaseOrder,
    field: "poNumber",
    prefix: datePrefix,
    padLength: 3,
  });
};

// Create Purchase Order - FIXED VERSION
export const createPurchaseOrder = async (req, res) => {
  const { PurchaseOrder, Product, Supplier, Warehouse } = getModels(req.dbConnection);
  try {
    console.log("📝 [START] Creating purchase order");

    const {
      supplierId,
      warehouseId,
      expectedDate,
      paymentTermsDays,
      billingAddress,
      shippingAddress,
      lines,
      notes,
    } = req.body;

    console.log("📝 [DATA] Received data:", {
      supplierId,
      warehouseId,
      linesCount: lines?.length,
      billingAddress: billingAddress ? "Present" : "Missing",
      shippingAddress: shippingAddress ? "Present" : "Missing",
      expectedDate,
      paymentTermsDays,
    });

    // Validate required fields
    if (
      !supplierId ||
      !warehouseId ||
      !expectedDate ||
      !lines ||
      lines.length === 0
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Supplier, warehouse, expected date, and at least one product line are required",
      });
    }

    // Set default addresses if not provided
    const finalBillingAddress =
      billingAddress && billingAddress.trim() !== ""
        ? billingAddress
        : "Address to be updated";

    const finalShippingAddress =
      shippingAddress && shippingAddress.trim() !== ""
        ? shippingAddress
        : "Address to be updated";

    // Validate supplier exists
    const supplier = await Supplier.findById(supplierId);
    if (!supplier) {
      return res.status(404).json({
        success: false,
        message: "Supplier not found",
      });
    }

    // Validate warehouse exists
    const warehouse = await Warehouse.findById(warehouseId);
    if (!warehouse) {
      return res.status(404).json({
        success: false,
        message: "Warehouse not found",
      });
    }

    // Batch-validate products exist in one query instead of N+1 sequential queries
    const requestedProductIds = [...new Set(lines.map((l) => String(l.productId)).filter(Boolean))];
    const foundProducts = await Product.find({ _id: { $in: requestedProductIds } })
      .select("itemName rateSlabs")
      .lean();
    const productById = new Map(foundProducts.map((p) => [String(p._id), p]));

    for (const line of lines) {
      const product = productById.get(String(line.productId));
      if (!product) {
        return res.status(404).json({
          success: false,
          message: `Product not found: ${line.productId}`,
        });
      }

      // Safely set default values for new fields
      line.lastPrice = line.lastPrice || 0;
      line.currentPrice =
        line.currentPrice || product.rateSlabs?.[0]?.rate || 0;
      line.last30DayPurchaseQuantity = line.last30DayPurchaseQuantity || 0;

      // Calculate line total (this will be recalculated in pre-save hook, but ensure it exists)
      // price/MRP is GST-INCLUSIVE — do NOT add GST on top.
      const quantity = Number(line.quantity) || 0;
      const price = Number(line.price) || 0;
      line.total = quantity * price;

      console.log("📝 [PRODUCT_VALIDATION] Line:", {
        productId: line.productId,
        productName: product.itemName,
        lastPrice: line.lastPrice,
        currentPrice: line.currentPrice,
        last30DayQty: line.last30DayPurchaseQuantity,
      });
    }

    // Generate PO number
    const poNumber = await generatePONumber(req.dbConnection);
    console.log("📝 [PO_NUMBER] Generated:", poNumber);

    // Ensure user is authenticated (should be guaranteed by protect middleware)
    if (!req.user || !req.user._id) {
      console.error("❌ [AUTH_ERROR] User not found in request");
      return res.status(401).json({
        success: false,
        message: "Authentication required. User not found in request.",
      });
    }

    // Create purchase order data
    const purchaseOrderData = {
      poNumber,
      supplierId,
      warehouseId,
      orderDate: new Date(),
      expectedDate,
      paymentTermsDays: paymentTermsDays || 30,
      billingAddress: finalBillingAddress,
      shippingAddress: finalShippingAddress,
      lines,
      notes,
      createdBy: req.user._id,
      expirationDate: null,
    };

    // Calculate totals manually before creating the document.
    // price/MRP is GST-INCLUSIVE — GST is embedded, reverse-calculate it.
    let subtotal = 0;
    let gstTotal = 0;

    lines.forEach((line) => {
      const quantity = Number(line.quantity) || 0;
      const price = Number(line.price) || 0;
      const gstRate = Number(line.gst) || 0;

      const lineSubtotal = quantity * price;
      subtotal += lineSubtotal;
      gstTotal += gstRate > 0 ? lineSubtotal - lineSubtotal / (1 + gstRate / 100) : 0;
    });

    // MRP already includes GST → total equals the inclusive subtotal.
    const total = subtotal;

    // Add calculated totals to purchase order data
    purchaseOrderData.subtotal = subtotal;
    purchaseOrderData.gstTotal = gstTotal;
    purchaseOrderData.total = total;

    console.log("📝 [CREATING] Creating purchase order with data:", {
      poNumber,
      supplierId,
      warehouseId,
      linesCount: lines.length,
      billingAddress: finalBillingAddress,
      shippingAddress: finalShippingAddress,
      subtotal,
      gstTotal,
      total,
    });

    const purchaseOrder = new PurchaseOrder(purchaseOrderData);

    await purchaseOrder.save();
    console.log("📝 [SAVED] Purchase order saved with ID:", purchaseOrder._id);

    // Populate the purchase order with related data
    let populatedPO;
    try {
      console.log("📝 [POPULATING] Starting population...");
      populatedPO = await PurchaseOrder.findById(purchaseOrder._id)
        .populate(
          "supplierId",
          "name companyName gstin contactPerson phone email"
        )
        .populate("warehouseId", "name address contact")
        .populate(
          "lines.productId",
          "itemName productCode HSNCode description gst"
        )
        .populate("createdBy", "name email");

      console.log("📝 [POPULATED] Population successful:", {
        supplierPopulated: !!populatedPO.supplierId?.name,
        warehousePopulated: !!populatedPO.warehouseId?.name,
        linesPopulated:
          populatedPO.lines?.length > 0 &&
          !!populatedPO.lines[0]?.productId?.itemName,
      });
    } catch (populationError) {
      console.error(
        "❌ [POPULATION_ERROR] Error populating purchase order:",
        populationError
      );
      // Return the basic purchase order without population if population fails
      populatedPO = purchaseOrder;
    }

    console.log("📝 [COMPLETE] Purchase order created successfully");

    res.status(201).json({
      success: true,
      message: "Purchase order created successfully",
      data: populatedPO,
    });
  } catch (error) {
    console.error("❌ [ERROR] Create purchase order error:", error);
    console.error("❌ [ERROR_STACK]", error.stack);
    res.status(500).json({
      success: false,
      message: "Error creating purchase order",
      error: error.message,
    });
  }
};

// Other controller methods remain the same...
// purchaseOrderController.js - Update getPurchaseOrders with pagination
export const getPurchaseOrders = async (req, res) => {
  const { PurchaseOrder } = getModels(req.dbConnection);
  try {
    console.log("📦 [START] Getting purchase orders");

    const {
      page = 1,
      limit = 10, // Default to 10 items per page
      search,
      status,
      supplierId,
      warehouseId,
      startDate,
      endDate,
      sortBy = "createdAt",
      sortOrder = "desc",
    } = req.query;

    const query = {};

    // Search - we'll handle this with aggregation since we need to search populated fields
    let searchPipeline = [];
    if (search) {
      searchPipeline.push({
        $lookup: {
          from: "suppliers",
          localField: "supplierId",
          foreignField: "_id",
          as: "supplier"
        }
      });
      
      searchPipeline.push({
        $match: {
          $or: [
            { poNumber: { $regex: search, $options: "i" } },
            { "supplier.name": { $regex: search, $options: "i" } },
            { "supplier.companyName": { $regex: search, $options: "i" } }
          ]
        }
      });
    }

    // Filter by status
    if (status && status !== "all") {
      query.status = status;
    }

    // Filter by supplier
    if (supplierId) {
      query.supplierId = supplierId;
    }

    // Filter by warehouse
    if (warehouseId) {
      query.warehouseId = warehouseId;
    }

    // Filter by date range
    if (startDate || endDate) {
      query.orderDate = {};
      if (startDate) query.orderDate.$gte = new Date(startDate);
      if (endDate) query.orderDate.$lte = new Date(endDate);
    }

    const sort = {};
    sort[sortBy] = sortOrder === "desc" ? -1 : 1;

    console.log("📦 [QUERY] Executing with filter:", JSON.stringify(query));
    console.log("📦 [SEARCH] Search pipeline:", searchPipeline.length > 0 ? "Using aggregation" : "Using find");

    let purchaseOrders;
    let total;

    if (searchPipeline.length > 0) {
      // Use aggregation for search - simplified approach
      const aggregationPipeline = [
        ...searchPipeline,
        { $match: query }, // Apply other filters
        { $sort: sort },
        { $skip: (parseInt(page) - 1) * parseInt(limit) },
        { $limit: parseInt(limit) }
      ];

      // Get total count for search
      const countPipeline = [
        ...searchPipeline,
        { $match: query },
        { $count: "total" }
      ];
      
      const [countResult, searchResults] = await Promise.all([
        PurchaseOrder.aggregate(countPipeline),
        PurchaseOrder.aggregate(aggregationPipeline)
      ]);
      total = countResult.length > 0 ? countResult[0].total : 0;
      purchaseOrders = searchResults;
      
      // Now populate the results using regular populate
      const poIds = purchaseOrders.map(po => po._id);
      purchaseOrders = await PurchaseOrder.find({ _id: { $in: poIds } })
        .populate("supplierId", "name companyName email gstin contactPerson")
        .populate("warehouseId", "name address contact")
        .populate("createdBy", "name email")
        .populate("approvedBy", "name email")
        .populate(
          "lines.productId",
          "itemName productCode HSNCode description gst"
        )
        .sort(sort)
        .lean();
    } else {
      // Count and page reads are independent and retain the same response shape.
      [total, purchaseOrders] = await Promise.all([
        PurchaseOrder.countDocuments(query),
        PurchaseOrder.find(query)
          .populate("supplierId", "name companyName email gstin contactPerson")
          .populate("warehouseId", "name address contact")
          .populate("createdBy", "name email")
          .populate("approvedBy", "name email")
          .populate(
            "lines.productId",
            "itemName productCode HSNCode description gst"
          )
          .sort(sort)
          .limit(parseInt(limit))
          .skip((parseInt(page) - 1) * parseInt(limit))
          .lean()
      ]);
    }
    
    // Calculate pagination
    const pageNum = parseInt(page);
    const limitNum = parseInt(limit);
    const totalPages = Math.ceil(total / limitNum);

    console.log("📦 [RESULT] Found", purchaseOrders.length, "purchase orders");
    console.log("📦 [COMPLETE] Sending response with pagination");

    res.json({
      success: true,
      data: purchaseOrders,
      pagination: {
        currentPage: pageNum,
        totalPages: totalPages,
        totalRecords: total,
        hasNextPage: pageNum < totalPages,
        hasPrevPage: pageNum > 1,
        limit: limitNum
      },
    });
  } catch (error) {
    console.error("❌ [ERROR] Get purchase orders error:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching purchase orders",
      error: error.message,
    });
  }
};

// Update Purchase Order - FIXED
export const updatePurchaseOrder = async (req, res) => {
  const { PurchaseOrder, Product, Supplier, Warehouse } = getModels(req.dbConnection);
  try {
    console.log("🔄 [START] Updating purchase order:", req.params.id);

    const {
      supplierId,
      warehouseId,
      expectedDate,
      paymentTermsDays,
      billingAddress,
      shippingAddress,
      lines,
      notes,
    } = req.body;

    const purchaseOrder = await PurchaseOrder.findById(req.params.id);

    if (!purchaseOrder) {
      return res.status(404).json({
        success: false,
        message: "Purchase order not found",
      });
    }

    // Expired POs are immutable through the general edit endpoint. This also covers
    // the window after expirationDate passes but before the daily cron persists Expired.
    if (isPurchaseOrderExpired(purchaseOrder)) {
      return sendExpiredPurchaseOrderResponse(res, purchaseOrder);
    }
    if (purchaseOrder.status !== 'Draft') {
      return sendPurchaseOrderNotEditableResponse(res, purchaseOrder);
    }

    // Validate supplier if provided
    if (supplierId) {
      const supplier = await Supplier.findById(supplierId);
      if (!supplier) {
        return res.status(404).json({
          success: false,
          message: "Supplier not found",
        });
      }
      purchaseOrder.supplierId = supplierId;
    }

    // Validate warehouse if provided
    if (warehouseId) {
      const warehouse = await Warehouse.findById(warehouseId);
      if (!warehouse) {
        return res.status(404).json({
          success: false,
          message: "Warehouse not found",
        });
      }
      purchaseOrder.warehouseId = warehouseId;
    }

    // Update fields
    if (expectedDate) purchaseOrder.expectedDate = expectedDate;
    if (paymentTermsDays) purchaseOrder.paymentTermsDays = paymentTermsDays;
    if (billingAddress) purchaseOrder.billingAddress = billingAddress;
    if (shippingAddress) purchaseOrder.shippingAddress = shippingAddress;
    if (notes !== undefined) purchaseOrder.notes = notes;

    // Update lines if provided
    if (lines) {
      const requestedProductIds = [...new Set(lines.map((l) => String(l.productId)).filter(Boolean))];
      const foundProducts = await Product.find({ _id: { $in: requestedProductIds } })
        .select("rateSlabs")
        .lean();
      const productById = new Map(foundProducts.map((p) => [String(p._id), p]));

      for (const line of lines) {
        const product = productById.get(String(line.productId));
        if (!product) {
          return res.status(404).json({
            success: false,
            message: `Product not found: ${line.productId}`,
          });
        }

        // Safely set default values for new fields
        line.lastPrice = line.lastPrice || 0;
        line.currentPrice =
          line.currentPrice || product.rateSlabs?.[0]?.rate || 0;
        line.last30DayPurchaseQuantity = line.last30DayPurchaseQuantity || 0;
      }
      purchaseOrder.lines = lines;
    }

    const saveResult = await saveActiveDraftPurchaseOrder(PurchaseOrder, purchaseOrder);
    if (!saveResult.saved) {
      return sendPurchaseOrderLifecycleConflict(res, saveResult.latest);
    }
    console.log("🔄 [SAVED] Purchase order updated");

    const updatedPO = await PurchaseOrder.findById(purchaseOrder._id)
      .populate("supplierId", "name email gstin contactPerson")
      .populate("warehouseId", "name address contact")
      .populate(
        "lines.productId",
        "itemName productCode HSNCode description gst"
      );

    console.log("🔄 [COMPLETE] Purchase order updated successfully");

    res.json({
      success: true,
      message: "Purchase order updated successfully",
      data: updatedPO,
    });
  } catch (error) {
    console.error("❌ [ERROR] Update purchase order error:", error);
    res.status(500).json({
      success: false,
      message: "Error updating purchase order",
      error: error.message,
    });
  }
};

// Other methods (getPurchaseOrderById, deletePurchaseOrder, etc.) remain the same
export const getPurchaseOrderById = async (req, res) => {
  const { PurchaseOrder } = getModels(req.dbConnection);
  try {
    console.log("🔍 [START] Getting purchase order by ID:", req.params.id);

    const purchaseOrder = await PurchaseOrder.findById(req.params.id)
      .populate(
        "supplierId",
        "name companyName email gstin contactPerson phone address"
      )
      .populate("warehouseId", "name address contact")
      .populate("createdBy", "name email")
      .populate("approvedBy", "name email")
      .populate(
        "lines.productId",
        "itemName productCode HSNCode description gst rateSlabs"
      );

    if (!purchaseOrder) {
      return res.status(404).json({
        success: false,
        message: "Purchase order not found",
      });
    }

    console.log("🔍 [COMPLETE] Found purchase order");

    res.json({
      success: true,
      data: purchaseOrder,
    });
  } catch (error) {
    console.error("❌ [ERROR] Get purchase order error:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching purchase order",
      error: error.message,
    });
  }
};

export const deletePurchaseOrder = async (req, res) => {
  const { PurchaseOrder } = getModels(req.dbConnection);
  try {
    console.log("🗑️ [START] Deleting purchase order:", req.params.id);

    const purchaseOrder = await PurchaseOrder.findById(req.params.id);

    if (!purchaseOrder) {
      return res.status(404).json({
        success: false,
        message: "Purchase order not found",
      });
    }

    // Prevent deletion of approved or completed POs
    if (["Approved", "Completed"].includes(purchaseOrder.status)) {
      return res.status(400).json({
        success: false,
        message: "Cannot delete approved or completed purchase orders",
      });
    }

    await PurchaseOrder.findByIdAndDelete(req.params.id);

    console.log("🗑️ [COMPLETE] Purchase order deleted");

    res.json({
      success: true,
      message: "Purchase order deleted successfully",
    });
  } catch (error) {
    console.error("❌ [ERROR] Delete purchase order error:", error);
    res.status(500).json({
      success: false,
      message: "Error deleting purchase order",
      error: error.message,
    });
  }
};

export const updatePurchaseOrderStatus = async (req, res) => {
  const { PurchaseOrder, DealerPricing, DealerPricingHistory, Product, PurchaseWishlist } = getModels(req.dbConnection);
  try {
    const { status, reason } = req.body;

    // Check if user is super admin for approval
    if (status === 'Approved' && req.user.role !== 'super_admin') {
      return res.status(403).json({
        success: false,
        message: "Only Super Admin can approve purchase orders",
      });
    }

    const purchaseOrder = await PurchaseOrder.findById(req.params.id);

    if (!purchaseOrder) {
      return res.status(404).json({
        success: false,
        message: "Purchase order not found",
      });
    }

    // Status changes cannot be used to reopen or approve an expired PO. Any future
    // reactivation must go through the dedicated audited extension/reopen workflow.
    if (isPurchaseOrderExpired(purchaseOrder)) {
      return sendExpiredPurchaseOrderResponse(res, purchaseOrder);
    }
    if (purchaseOrder.status !== 'Draft') {
      return sendPurchaseOrderNotEditableResponse(res, purchaseOrder);
    }

    const oldStatus = purchaseOrder.status;
    const changedAt = new Date();
    purchaseOrder.status = status;

    if (status === 'Approved') {
      purchaseOrder.approvedAt = changedAt;
      purchaseOrder.approvedBy = req.user._id;
      purchaseOrder.expirationDate = new Date(changedAt.getTime() + 30 * 24 * 60 * 60 * 1000);
      purchaseOrder.expirationExtended = false;
      purchaseOrder.expirationNotified = false;
    }

    purchaseOrder.statusHistory.push({
      fromStatus: oldStatus,
      toStatus: status,
      changedAt,
      changedBy: req.user?._id || null,
      reason: typeof reason === 'string' && reason.trim()
        ? reason.trim()
        : `Status changed from ${oldStatus} to ${status}`,
    });

    const saveResult = await saveActiveDraftPurchaseOrder(PurchaseOrder, purchaseOrder);
    if (!saveResult.saved) {
      return sendPurchaseOrderLifecycleConflict(res, saveResult.latest);
    }

    // Auto-sync dealer pricing when PO is approved
    if (status === 'Approved' && oldStatus !== 'Approved') {
      try {
        console.log(`🔄 Auto-syncing dealer pricing for approved PO: ${purchaseOrder.poNumber}`);
        
        // Update pricing for each product in the PO
        for (const line of purchaseOrder.lines) {
          if (line.productId && line.price > 0) {
            try {
              let pricing = await DealerPricing.findOne({ 
                product: line.productId, 
                isActive: true 
              });
              
              if (pricing) {
                // Update existing pricing record
                const oldPurchasePrice = pricing.purchasePrice;
                pricing.purchasePrice = line.price;
                pricing.lastPurchaseDate = purchaseOrder.orderDate;
                pricing.lastPurchaseSupplier = purchaseOrder.supplierId;
                pricing.purchasePriceSource = 'purchase_order';
                await pricing.save();
                
                // Log price change
                try {
                  await DealerPricingHistory.logPriceChange({
                    product: line.productId,
                    oldPrice: pricing.sellingPrice,
                    newPrice: pricing.sellingPrice,
                    changeType: 'manual',
                    changeMethod: 'direct_update',
                    reason: `Purchase price auto-updated from approved PO: ${purchaseOrder.poNumber}`,
                    changedBy: req.user?._id || null
                  });
                  console.log(`📊 Price history logged for purchase price update: ${line.productId}`);
                } catch (historyError) {
                  console.error('Error logging price history:', historyError);
                  // Don't fail the main operation if history logging fails
                }
                
                console.log(`✅ Updated pricing for product ${line.productId}: ₹${oldPurchasePrice} → ₹${line.price}`);
              } else {
                // Create new pricing record if it doesn't exist
                const product = await Product.findById(line.productId);
                
                if (product) {
                  const sellingPrice = product.rateSlabs && product.rateSlabs.length > 0
                    ? product.rateSlabs[0].rate
                    : line.price; // Use purchase price as fallback for selling price
                  
                  pricing = await DealerPricing.create({
                    product: line.productId,
                    purchasePrice: line.price,
                    sellingPrice,
                    lastPurchaseDate: purchaseOrder.orderDate,
                    lastPurchaseSupplier: purchaseOrder.supplierId,
                    purchasePriceSource: 'purchase_order',
                    isActive: true,
                    createdBy: req.user?._id || null
                  });
                  
                  // Log initial price setting
                  try {
                    await DealerPricingHistory.logPriceChange({
                      product: line.productId,
                      oldPrice: 0,
                      newPrice: sellingPrice,
                      changeType: 'manual',
                      changeMethod: 'direct_update',
                      reason: `Auto-created from approved PO: ${purchaseOrder.poNumber}`,
                      changedBy: req.user?._id || null
                    });
                    console.log(`📊 Initial price history logged for new product: ${line.productId}`);
                  } catch (historyError) {
                    console.error('Error logging initial price history:', historyError);
                    // Don't fail the main operation if history logging fails
                  }
                  
                  console.log(`✅ Created new pricing for product ${line.productId}: Purchase ₹${line.price}, Selling ₹${sellingPrice}`);
                }
              }
            } catch (productError) {
              console.error(`❌ Error updating pricing for product ${line.productId}:`, productError);
              // Continue with other products even if one fails
            }
          }
        }
        
        console.log(`✅ Completed auto-sync for PO: ${purchaseOrder.poNumber}`);
      } catch (syncError) {
        console.error('❌ Auto-sync failed (non-critical):', syncError);
        // Don't fail the status update if auto-sync fails
      }

      // Auto-remove wishlists that were used to create this PO
      try {
        console.log(`🗑️ Auto-removing wishlists used for approved PO: ${purchaseOrder.poNumber}`);
        
        // Find wishlists that contain the same products as this PO
        const poProductIds = purchaseOrder.lines.map(line => line.productId.toString());
        
        if (poProductIds.length > 0) {
          // Find wishlists created by the same user that contain these products
          const matchingWishlists = await PurchaseWishlist.find({
            createdBy: req.user?._id,
            isActive: true,
            'items.productId': { $in: poProductIds }
          });
          
          // Check each wishlist to see if it's a close match to the PO
          for (const wishlist of matchingWishlists) {
            const wishlistProductIds = wishlist.items.map(item => item.productId.toString());
            
            // Calculate match percentage
            const commonProducts = poProductIds.filter(id => wishlistProductIds.includes(id));
            const matchPercentage = (commonProducts.length / Math.max(poProductIds.length, wishlistProductIds.length)) * 100;
            
            // If 70% or more products match, consider it the source wishlist and deactivate it
            if (matchPercentage >= 70) {
              wishlist.isActive = false;
              wishlist.deactivatedReason = `Auto-removed: Used for approved PO ${purchaseOrder.poNumber}`;
              wishlist.deactivatedAt = new Date();
              await wishlist.save();
              
              console.log(`✅ Deactivated wishlist "${wishlist.name}" (${matchPercentage.toFixed(1)}% match with PO)`);
            }
          }
        }
        
        console.log(`✅ Completed wishlist cleanup for PO: ${purchaseOrder.poNumber}`);
      } catch (wishlistError) {
        console.error('❌ Wishlist cleanup failed (non-critical):', wishlistError);
        // Don't fail the status update if wishlist cleanup fails
      }
    }

    res.json({
      success: true,
      message: "Purchase order status updated successfully",
      data: purchaseOrder,
    });
  } catch (error) {
    console.error("Update purchase order status error:", error);
    res.status(500).json({
      success: false,
      message: "Error updating purchase order status",
      error: error.message,
    });
  }
};

export const getPurchaseOrderStats = async (req, res) => {
  const { PurchaseOrder } = getModels(req.dbConnection);
  try {
    const { startDate, endDate } = req.query;

    const dateFilter = {};
    if (startDate || endDate) {
      dateFilter.orderDate = {};
      if (startDate) dateFilter.orderDate.$gte = new Date(startDate);
      if (endDate) dateFilter.orderDate.$lte = new Date(endDate);
    }

    const stats = await PurchaseOrder.aggregate([
      { $match: dateFilter },
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
          totalValue: { $sum: "$total" },
        },
      },
    ]);

    const totalStats = await PurchaseOrder.aggregate([
      { $match: dateFilter },
      {
        $group: {
          _id: null,
          totalOrders: { $sum: 1 },
          totalValue: { $sum: "$total" },
          averageOrderValue: { $avg: "$total" },
        },
      },
    ]);

    res.json({
      success: true,
      data: {
        statusStats: stats,
        totalStats: totalStats[0] || {
          totalOrders: 0,
          totalValue: 0,
          averageOrderValue: 0,
        },
      },
    });
  } catch (error) {
    console.error("Get purchase order stats error:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching purchase order statistics",
      error: error.message,
    });
  }
};

// Get Last Purchase Price for a Product
export const getLastPurchasePrice = async (req, res) => {
  const { PurchaseOrder } = getModels(req.dbConnection);
  try {
    const { productId } = req.params;
    const { supplierId } = req.query; // Optional: filter by supplier
    
    // Import mongoose for ObjectId conversion
    const mongoose = await import('mongoose');
    const productObjectId = new mongoose.default.Types.ObjectId(productId);

    console.log("🔍 [START] Getting last purchase price for product:", productId);

    // Build match query
    const matchQuery = {
      "lines.productId": productObjectId,
      status: { $in: ["Approved", "Completed"] } // Only consider approved/completed orders
    };

    // If supplierId is provided, filter by supplier
    if (supplierId) {
      matchQuery.supplierId = new mongoose.default.Types.ObjectId(supplierId);
    }

    // Find the most recent purchase order containing this product
    const lastPurchaseOrder = await PurchaseOrder.findOne(matchQuery)
      .populate("supplierId", "name companyName")
      .populate("lines.productId", "itemName productCode")
      .sort({ orderDate: -1, createdAt: -1 })
      .lean();

    if (!lastPurchaseOrder) {
      console.log("🔍 [NOT_FOUND] No previous purchase found for product:", productId);
      return res.json({
        success: true,
        data: {
          lastPrice: 0,
          lastPurchaseDate: null,
          lastSupplier: null,
          lastQuantity: 0,
          last30DayQuantity: 0,
          message: "No previous purchase found for this product"
        }
      });
    }

    // Find the specific line item for this product
    const productLine = lastPurchaseOrder.lines.find(
      line => line.productId && line.productId._id && line.productId._id.toString() === productId
    );

    if (!productLine) {
      console.log("🔍 [NOT_FOUND] Product line not found in purchase order");
      return res.json({
        success: true,
        data: {
          lastPrice: 0,
          lastPurchaseDate: null,
          lastSupplier: null,
          lastQuantity: 0,
          last30DayQuantity: 0,
          message: "Product line not found in purchase order"
        }
      });
    }

    // Calculate last 30 days quantity for this product
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    const last30DayOrders = await PurchaseOrder.aggregate([
      {
        $match: {
          "lines.productId": productObjectId,
          status: { $in: ["Approved", "Completed"] },
          orderDate: { $gte: thirtyDaysAgo }
        }
      },
      {
        $unwind: "$lines"
      },
      {
        $match: {
          "lines.productId": productObjectId
        }
      },
      {
        $group: {
          _id: null,
          totalQuantity: { $sum: "$lines.quantity" }
        }
      }
    ]);

    const last30DayQuantity = last30DayOrders.length > 0 ? last30DayOrders[0].totalQuantity : 0;

    console.log("🔍 [SUCCESS] Found last purchase price:", {
      productId,
      lastPrice: productLine.price,
      lastPurchaseDate: lastPurchaseOrder.orderDate,
      lastSupplier: lastPurchaseOrder.supplierId?.name,
      lastQuantity: productLine.quantity,
      last30DayQuantity
    });

    res.json({
      success: true,
      data: {
        lastPrice: productLine.price || 0,
        lastPurchaseDate: lastPurchaseOrder.orderDate,
        lastSupplier: lastPurchaseOrder.supplierId?.name || lastPurchaseOrder.supplierId?.companyName,
        lastQuantity: productLine.quantity || 0,
        last30DayQuantity,
        poNumber: lastPurchaseOrder.poNumber
      }
    });

  } catch (error) {
    console.error("❌ [ERROR] Get last purchase price error:", error);
    res.status(500).json({
      success: false,
      message: "Error fetching last purchase price",
      error: error.message,
    });
  }
};

// Get 6-month sales quantity for a product from DealerInvoice
// Uses the company-specific DB connection (multi-tenant aware)
export const get6MonthSalesQty = async (req, res) => {
  try {
    const { productId } = req.params;

    if (!productId) {
      return res.status(400).json({ success: false, message: 'Product ID is required' });
    }

    // Import schema lazily to avoid circular dep issues
    const { dealerInvoiceSchema } = await import('../models/DealerInvoice.js');
    const conn = req.dbConnection;
    const DealerInvoice = conn.models.DealerInvoice || conn.model('DealerInvoice', dealerInvoiceSchema);

    const mongoose = await import('mongoose');
    const productObjectId = new mongoose.default.Types.ObjectId(productId.toString());

    const sixMonthsAgo = new Date();
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);

    const result = await DealerInvoice.aggregate([
      {
        $match: {
          invoiceDate: { $gte: sixMonthsAgo },
          isDraft: false,
          isDeleted: { $ne: true },
          status: { $in: ['Approved', 'Dispatched', 'Delivered'] }
        }
      },
      { $unwind: '$items' },
      {
        $match: {
          'items.product': productObjectId
        }
      },
      {
        $group: {
          _id: null,
          totalQuantity: { $sum: '$items.quantity' }
        }
      }
    ]);

    const totalQuantity = result.length > 0 ? result[0].totalQuantity : 0;

    console.log(`📊 6-month sales qty for ${productId}: ${totalQuantity}`);

    return res.json({
      success: true,
      data: {
        productId,
        totalQuantity,
        period: '6months'
      }
    });
  } catch (error) {
    console.error('❌ Error fetching 6-month sales qty:', error);
    return res.status(500).json({
      success: false,
      message: 'Error fetching 6-month sales quantity',
      error: error.message
    });
  }
};
