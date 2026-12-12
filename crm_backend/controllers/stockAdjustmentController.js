import { stockAdjustmentSchema } from '../models/StockAdjustment.js';
import { productSchema } from '../models/Product.js';
import { warehouseSchema } from '../models/Warehouse.js';
import StockMovementService from '../services/stockMovementService.js';
import { stockMovementSchema } from '../models/Stock.js';
import { assertPeriodOpen, handlePeriodLockError } from '../services/periodLockService.js';
import mongoose from 'mongoose';
import { createHash } from 'node:crypto';

const getModels = (dbConnection) => {
  return {
    StockAdjustment: dbConnection.models.StockAdjustment || dbConnection.model('StockAdjustment', stockAdjustmentSchema),
    Product: dbConnection.models.Product || dbConnection.model('Product', productSchema),
    Warehouse: dbConnection.models.Warehouse || dbConnection.model('Warehouse', warehouseSchema),
    StockMovement: dbConnection.models.StockMovement || dbConnection.model('StockMovement', stockMovementSchema)
  };
};

const getIdempotencyKey = (req) => {
  const value = req.get?.('Idempotency-Key')
    || req.headers?.['idempotency-key']
    || req.body?.idempotencyKey;
  if (value == null || value === '') return null;
  if (typeof value !== 'string'
      || value.length < 8
      || value.length > 100
      || !/^[A-Za-z0-9._:-]+$/.test(value)) {
    const error = new Error('Idempotency key must be 8-100 letters, numbers, dots, colons, underscores, or hyphens');
    error.statusCode = 400;
    error.code = 'INVALID_IDEMPOTENCY_KEY';
    throw error;
  }
  return value;
};

const createAdjustmentFingerprint = (req, idempotencyKey) => createHash('sha256')
  .update(JSON.stringify({
    warehouseId: req.body.warehouseId,
    adjustmentType: req.body.adjustmentType,
    reason: req.body.reason,
    adjustmentDate: req.body.adjustmentDate || null,
    remarks: req.body.remarks || '',
    createdBy: req.user?._id,
    items: (req.body.items || []).map((item) => ({
      productId: item.productId,
      quantity: Number(item.quantity),
      unitPrice: Number(item.unitPrice || 0),
      remarks: item.remarks || ''
    })),
    idempotencyKey
  }))
  .digest('hex');

const isSuperAdminUser = (user) => Boolean(
  user?.role === 'super_admin' || user?.isSuperAdmin === true
);

// Create Stock Adjustment (Super Admin creates Completed; other roles submit Pending for Super Admin approval)
export const createStockAdjustment = async (req, res) => {
  // Start MongoDB session for transaction
  const session = await req.dbConnection.startSession();
  let stockLease = null;
  let idempotencyKey = null;
  let idempotencyFingerprint = null;

  try {
    const isSuperAdmin = isSuperAdminUser(req.user);
    idempotencyKey = getIdempotencyKey(req);
    idempotencyFingerprint = idempotencyKey
      ? createAdjustmentFingerprint(req, idempotencyKey)
      : null;
    const requestedItems = Array.isArray(req.body.items) ? req.body.items : [];
    const leaseKeys = isSuperAdmin && req.body.warehouseId
      ? requestedItems
        .filter((item) => item?.productId)
        .map((item) => StockMovementService.stockKey(
          item.productId,
          req.body.warehouseId
        ))
      : [];
    if (idempotencyKey) leaseKeys.push(`ADJUSTMENT_REQUEST:${idempotencyKey}`);
    if (leaseKeys.length > 0) {
      stockLease = await StockMovementService.acquireStockLeases(
        req.dbConnection,
        leaseKeys
      );
    }

    // Start transaction
    await session.startTransaction();
    
    const { StockAdjustment, Product, Warehouse } = getModels(req.dbConnection);

    if (idempotencyKey) {
      const existingAdjustment = await StockAdjustment.findOne({ idempotencyKey })
        .select('_id idempotencyFingerprint')
        .session(session)
        .lean();
      if (existingAdjustment) {
        await session.abortTransaction();
        if (existingAdjustment.idempotencyFingerprint !== idempotencyFingerprint) {
          return res.status(409).json({
            success: false,
            code: 'IDEMPOTENCY_KEY_REUSED',
            message: 'Idempotency key was already used for a different stock adjustment'
          });
        }
        const replayedAdjustment = await StockAdjustment.findById(existingAdjustment._id)
          .populate('warehouseId', 'name address')
          .populate('createdBy', 'name email')
          .populate('approvedBy', 'name email')
          .populate('items.productId', 'productCode itemName HSNCode');
        return res.status(200).json({
          success: true,
          replayed: true,
          message: 'Stock adjustment already created',
          data: replayedAdjustment
        });
      }
    }
    
    const {
      warehouseId,
      adjustmentType,
      reason,
      adjustmentDate,
      remarks,
      items
    } = req.body;

    // Validate required fields
    if (!warehouseId || !adjustmentType || !reason || !items || items.length === 0) {
      await session.abortTransaction();
      return res.status(400).json({
        success: false,
        message: 'Warehouse, adjustment type, reason, and items are required'
      });
    }

    const parsedAdjustmentDate = adjustmentDate ? new Date(adjustmentDate) : new Date();
    if (Number.isNaN(parsedAdjustmentDate.getTime())) {
      await session.abortTransaction();
      return res.status(400).json({
        success: false,
        message: 'Invalid adjustmentDate'
      });
    }

    // A request may contain the same product more than once. Validate REMOVE
    // against the combined quantity so duplicate rows cannot each pass against
    // the same pre-adjustment balance and drive stock negative.
    const requestedQuantityByProduct = new Map();
    for (const item of items) {
      const quantity = Number(item.quantity);
      if (!item.productId || !Number.isFinite(quantity) || quantity <= 0) {
        await session.abortTransaction();
        return res.status(400).json({
          success: false,
          message: 'Every adjustment item requires a product and a positive quantity'
        });
      }
      if (item.unitPrice != null && item.unitPrice !== '' && (!Number.isFinite(Number(item.unitPrice)) || Number(item.unitPrice) < 0)) {
        await session.abortTransaction();
        return res.status(400).json({
          success: false,
          message: 'Item unitPrice must be zero or positive'
        });
      }
      const key = String(item.productId);
      requestedQuantityByProduct.set(
        key,
        Number(requestedQuantityByProduct.get(key) || 0) + quantity
      );
    }

    // Validate warehouse exists
    const warehouse = await Warehouse.findById(warehouseId).session(session);
    if (!warehouse) {
      await session.abortTransaction();
      return res.status(404).json({
        success: false,
        message: 'Warehouse not found'
      });
    }

    // Block stock adjustments dated in a closed financial year
    await assertPeriodOpen(req.dbConnection, parsedAdjustmentDate, 'stock adjustment');

    // Acquire transactional stock locks BEFORE reading currentStock so concurrent
    // adjustments cannot read a stale pre-lock balance (TOCTOU).
    if (isSuperAdmin) {
      await StockMovementService.acquireStockLocks(
        req.dbConnection,
        items.map((item) => StockMovementService.stockKey(item.productId, warehouseId)),
        session
      );
    }

    // Validate products and get current stock levels
    const adjustmentItems = [];
    for (const item of items) {
      const product = await Product.findById(item.productId).session(session);
      if (!product) {
        await session.abortTransaction();
        return res.status(404).json({
          success: false,
          message: `Product not found: ${item.productId}`
        });
      }

      const currentStock = await StockMovementService.getCurrentStock(
        item.productId,
        warehouseId,
        req.dbConnection,
        session
      );

      const totalRequestedQuantity = Number(requestedQuantityByProduct.get(String(item.productId)) || 0);
      if (adjustmentType === 'REMOVE' && currentStock < totalRequestedQuantity) {
        await session.abortTransaction();
        return res.status(400).json({
          success: false,
          message: `Insufficient stock for ${product.itemName}. Available: ${currentStock}, Required: ${totalRequestedQuantity}`
        });
      }

      const resolvedUnitPrice = isSuperAdmin && item.unitPrice != null && item.unitPrice !== ''
        ? Number(item.unitPrice)
        : Number(product.unitPrice || 0);

      adjustmentItems.push({
        productId: item.productId,
        productCode: product.productCode,
        itemName: product.itemName,
        currentStock,
        quantity: Number(item.quantity),
        unitPrice: resolvedUnitPrice,
        remarks: item.remarks || ''
      });
    }

    const now = new Date();
    const stockAdjustment = new StockAdjustment({
      warehouseId,
      adjustmentType,
      reason,
      adjustmentDate: parsedAdjustmentDate,
      remarks: remarks || '',
      items: adjustmentItems,
      createdBy: req.user._id,
      status: isSuperAdmin ? 'Completed' : 'Pending',
      approvedBy: isSuperAdmin ? req.user._id : undefined,
      approvedAt: isSuperAdmin ? now : undefined,
      idempotencyKey: idempotencyKey || undefined,
      idempotencyFingerprint: idempotencyFingerprint || undefined
    });

    await stockAdjustment.save({ session });

    if (isSuperAdmin) {
      const stockMovements = adjustmentItems.map((item, index) => ({
        productId: item.productId,
        warehouseId,
        type: adjustmentType === 'ADD' ? 'IN' : 'OUT',
        quantity: item.quantity,
        referenceNo: stockAdjustment.adjustmentNo,
        referenceType: 'ADJUSTMENT',
        operationKey: idempotencyKey
          ? `ADJUSTMENT_REQUEST:${idempotencyKey}:${index}`
          : `ADJUSTMENT:${stockAdjustment._id}:${index}`,
        movementRole: 'ADJUSTMENT',
        date: stockAdjustment.adjustmentDate,
        remarks: `Manual ${adjustmentType.toLowerCase()} adjustment: ${reason}${item.remarks ? ` - ${item.remarks}` : ''}`,
        createdBy: req.user._id
      }));

      if (stockMovements.length > 0) {
        await StockMovementService.appendMovements(stockMovements, {
          dbConnection: req.dbConnection,
          session,
          locksAcquired: true
        });
      }
    }

    // Commit transaction
    await session.commitTransaction();

    if (isSuperAdmin) {
      try {
        const StockArrivalService = (await import('../services/stockArrivalService.js')).default;
        await StockArrivalService.refreshStockKeys(
          adjustmentItems.map((item) => ({ productId: item.productId, warehouseId })),
          req.dbConnection
        );
      } catch (arrivalError) {
        console.error('⚠️ Error refreshing Pending-order stock queue (non-critical):', arrivalError);
      }
    }

    const populatedAdjustment = await StockAdjustment.findById(stockAdjustment._id)
      .populate('warehouseId', 'name address')
      .populate('createdBy', 'name email')
      .populate('approvedBy', 'name email')
      .populate('items.productId', 'productCode itemName HSNCode');

    res.status(201).json({
      success: true,
      requiresApproval: !isSuperAdmin,
      message: isSuperAdmin
        ? 'Stock adjustment created successfully'
        : 'Stock adjustment submitted for Super Admin approval',
      data: populatedAdjustment
    });

  } catch (error) {
    if (session.inTransaction()) await session.abortTransaction();
    if (handlePeriodLockError(error, res)) return;
    console.error('Error creating stock adjustment:', error);
    res.status(error.statusCode || 500).json({
      success: false,
      code: error.code,
      message: error.statusCode ? error.message : 'Error creating stock adjustment',
      error: error.statusCode ? undefined : error.message
    });
  } finally {
    if (stockLease) {
      try {
        await StockMovementService.releaseStockLeases(req.dbConnection, stockLease);
      } catch (releaseError) {
        console.error('Failed to release stock-adjustment lease:', releaseError.message);
      }
    }
    session.endSession();
  }
};

// Approve a pending stock adjustment (Super Admin only)
export const approveStockAdjustment = async (req, res) => {
  if (!isSuperAdminUser(req.user)) {
    return res.status(403).json({
      success: false,
      message: 'Only Super Admin can approve stock adjustments'
    });
  }

  const session = await req.dbConnection.startSession();
  let stockLease = null;

  try {
    const { StockAdjustment: PreviewAdjustment } = getModels(req.dbConnection);
    const preview = await PreviewAdjustment.findById(req.params.id)
      .select('items.productId warehouseId status')
      .lean();
    if (!preview) {
      return res.status(404).json({ success: false, message: 'Stock adjustment not found' });
    }
    if (preview.status !== 'Pending') {
      return res.status(400).json({
        success: false,
        message: `Cannot approve stock adjustment with status '${preview.status}'`
      });
    }

    const keys = (preview.items || []).map((item) =>
      StockMovementService.stockKey(item.productId, preview.warehouseId)
    );
    if (keys.length > 0) {
      stockLease = await StockMovementService.acquireStockLeases(req.dbConnection, keys);
    }

    await session.startTransaction();
    const { StockAdjustment } = getModels(req.dbConnection);
    const adjustment = await StockAdjustment.findById(req.params.id).session(session);
    if (!adjustment) {
      await session.abortTransaction();
      return res.status(404).json({ success: false, message: 'Stock adjustment not found' });
    }
    if (adjustment.status !== 'Pending') {
      await session.abortTransaction();
      return res.status(400).json({
        success: false,
        message: `Cannot approve stock adjustment with status '${adjustment.status}'`
      });
    }

    await assertPeriodOpen(req.dbConnection, adjustment.adjustmentDate || Date.now(), 'stock adjustment approval');

    await StockMovementService.acquireStockLocks(req.dbConnection, keys, session);

    const requestedByProduct = new Map();
    for (const item of adjustment.items || []) {
      const k = String(item.productId);
      requestedByProduct.set(k, Number(requestedByProduct.get(k) || 0) + Number(item.quantity || 0));
    }

    for (const item of adjustment.items || []) {
      const currentStock = await StockMovementService.getCurrentStock(
        item.productId,
        adjustment.warehouseId,
        req.dbConnection,
        session
      );
      item.currentStock = currentStock;
      const totalRequired = Number(requestedByProduct.get(String(item.productId)) || 0);
      if (adjustment.adjustmentType === 'REMOVE' && currentStock < totalRequired) {
        await session.abortTransaction();
        return res.status(400).json({
          success: false,
          message: `Insufficient stock for ${item.itemName}. Available: ${currentStock}, Required: ${totalRequired}`
        });
      }
    }

    const stockMovements = (adjustment.items || []).map((item, index) => ({
      productId: item.productId,
      warehouseId: adjustment.warehouseId,
      type: adjustment.adjustmentType === 'ADD' ? 'IN' : 'OUT',
      quantity: item.quantity,
      referenceNo: adjustment.adjustmentNo,
      referenceType: 'ADJUSTMENT',
      operationKey: `ADJUSTMENT:${adjustment._id}:${index}`,
      movementRole: 'ADJUSTMENT',
      date: adjustment.adjustmentDate,
      remarks: `Manual ${adjustment.adjustmentType.toLowerCase()} adjustment: ${adjustment.reason}${item.remarks ? ` - ${item.remarks}` : ''}`,
      createdBy: adjustment.createdBy
    }));

    if (stockMovements.length > 0) {
      await StockMovementService.appendMovements(stockMovements, {
        dbConnection: req.dbConnection,
        session,
        locksAcquired: true
      });
    }

    adjustment.status = 'Completed';
    adjustment.approvedBy = req.user._id;
    adjustment.approvedAt = new Date();
    await adjustment.save({ session });

    await session.commitTransaction();

    try {
      const { emitStockUpdate } = await import('../utils/stockEventBus.js');
      emitStockUpdate(req.dbConnection, (adjustment.items || []).map((item) => item.productId));
    } catch {
      // Ignore notification errors
    }

    try {
      const StockArrivalService = (await import('../services/stockArrivalService.js')).default;
      await StockArrivalService.refreshStockKeys(
        (adjustment.items || []).map((item) => ({
          productId: item.productId,
          warehouseId: adjustment.warehouseId
        })),
        req.dbConnection
      );
    } catch (arrivalError) {
      console.error('⚠️ Error refreshing Pending-order stock queue (non-critical):', arrivalError);
    }

    const populated = await StockAdjustment.findById(adjustment._id)
      .populate('warehouseId', 'name address')
      .populate('createdBy', 'name email')
      .populate('approvedBy', 'name email')
      .populate('items.productId', 'productCode itemName HSNCode');

    res.json({
      success: true,
      message: 'Stock adjustment approved and applied to stock',
      data: populated
    });
  } catch (error) {
    if (session.inTransaction()) await session.abortTransaction();
    if (handlePeriodLockError(error, res)) return;
    console.error('Error approving stock adjustment:', error);
    res.status(error.statusCode || 500).json({
      success: false,
      code: error.code,
      message: error.statusCode ? error.message : 'Error approving stock adjustment',
      error: error.statusCode ? undefined : error.message
    });
  } finally {
    if (stockLease) {
      try {
        await StockMovementService.releaseStockLeases(req.dbConnection, stockLease);
      } catch (releaseError) {
        console.error('Failed to release approval lease:', releaseError.message);
      }
    }
    session.endSession();
  }
};

// Reject a pending stock adjustment (Super Admin only)
export const rejectStockAdjustment = async (req, res) => {
  if (!isSuperAdminUser(req.user)) {
    return res.status(403).json({
      success: false,
      message: 'Only Super Admin can reject stock adjustments'
    });
  }

  try {
    const { StockAdjustment } = getModels(req.dbConnection);
    const adjustment = await StockAdjustment.findById(req.params.id);
    if (!adjustment) {
      return res.status(404).json({ success: false, message: 'Stock adjustment not found' });
    }
    if (adjustment.status !== 'Pending') {
      return res.status(400).json({
        success: false,
        message: `Cannot reject stock adjustment with status '${adjustment.status}'`
      });
    }

    adjustment.status = 'Rejected';
    adjustment.rejectedBy = req.user._id;
    adjustment.rejectedAt = new Date();
    adjustment.rejectionReason = String(req.body?.reason || '').trim();
    await adjustment.save();

    const populated = await StockAdjustment.findById(adjustment._id)
      .populate('warehouseId', 'name address')
      .populate('createdBy', 'name email')
      .populate('approvedBy', 'name email')
      .populate('rejectedBy', 'name email')
      .populate('items.productId', 'productCode itemName HSNCode');

    res.json({
      success: true,
      message: 'Stock adjustment rejected',
      data: populated
    });
  } catch (error) {
    console.error('Error rejecting stock adjustment:', error);
    res.status(500).json({
      success: false,
      message: 'Error rejecting stock adjustment',
      error: error.message
    });
  }
};

// Get Stock Adjustments with pagination and search
export const getStockAdjustments = async (req, res) => {
  try {
    const { StockAdjustment } = getModels(req.dbConnection);
    const {
      page = 1,
      limit = 10,
      search = '',
      warehouseId,
      adjustmentType,
      reason,
      status,
      startDate,
      endDate
    } = req.query;

    const pageNum = parseInt(page);
    const limitNum = parseInt(limit);
    const skip = (pageNum - 1) * limitNum;

    // Build query
    const query = {};

    if (search) {
      query.$or = [
        { adjustmentNo: { $regex: search, $options: 'i' } },
        { reason: { $regex: search, $options: 'i' } },
        { remarks: { $regex: search, $options: 'i' } }
      ];
    }

    if (warehouseId) {
      query.warehouseId = warehouseId;
    }

    if (adjustmentType) {
      query.adjustmentType = adjustmentType;
    }

    if (reason) {
      query.reason = reason;
    }

    if (status && status !== 'All') {
      query.status = status;
    }

    if (startDate || endDate) {
      query.adjustmentDate = {};
      if (startDate) {
        query.adjustmentDate.$gte = new Date(startDate);
      }
      if (endDate) {
        query.adjustmentDate.$lte = new Date(endDate);
      }
    }

    // Get total count
    const totalRecords = await StockAdjustment.countDocuments(query);

    // Get paginated results
    const adjustments = await StockAdjustment.find(query)
      .populate('warehouseId', 'name address')
      .populate('createdBy', 'name email')
      .populate('approvedBy', 'name email')
      .populate('rejectedBy', 'name email')
      .sort({ adjustmentDate: -1, createdAt: -1 })
      .skip(skip)
      .limit(limitNum);

    const totalPages = Math.ceil(totalRecords / limitNum);

    res.json({
      success: true,
      data: adjustments,
      pagination: {
        currentPage: pageNum,
        totalPages,
        totalRecords,
        hasNextPage: pageNum < totalPages,
        hasPrevPage: pageNum > 1,
        limit: limitNum
      }
    });

  } catch (error) {
    console.error('Error fetching stock adjustments:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching stock adjustments',
      error: error.message
    });
  }
};

// Get Single Stock Adjustment
export const getStockAdjustment = async (req, res) => {
  try {
    const { StockAdjustment } = getModels(req.dbConnection);
    const { id } = req.params;

    const adjustment = await StockAdjustment.findById(id)
      .populate('warehouseId', 'name address contact')
      .populate('createdBy', 'name email')
      .populate('approvedBy', 'name email')
      .populate('items.productId', 'productCode itemName HSNCode description unitPrice');

    if (!adjustment) {
      return res.status(404).json({
        success: false,
        message: 'Stock adjustment not found'
      });
    }

    res.json({
      success: true,
      data: adjustment
    });

  } catch (error) {
    console.error('Error fetching stock adjustment:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching stock adjustment',
      error: error.message
    });
  }
};

// Get Stock Adjustments for a specific product
export const getProductStockAdjustments = async (req, res) => {
  try {
    const { StockAdjustment } = getModels(req.dbConnection);
    const { productId } = req.params;
    const {
      page = 1,
      limit = 10,
      warehouseId
    } = req.query;

    const pageNum = parseInt(page);
    const limitNum = parseInt(limit);
    const skip = (pageNum - 1) * limitNum;

    // Build query
    const query = {
      'items.productId': productId
    };

    if (warehouseId) {
      query.warehouseId = warehouseId;
    }

    // Get total count
    const totalRecords = await StockAdjustment.countDocuments(query);

    // Get paginated results
    const adjustments = await StockAdjustment.find(query)
      .populate('warehouseId', 'name address')
      .populate('createdBy', 'name email')
      .sort({ adjustmentDate: -1, createdAt: -1 })
      .skip(skip)
      .limit(limitNum);

    const totalPages = Math.ceil(totalRecords / limitNum);

    // Filter items to only include the requested product
    const filteredAdjustments = adjustments.map(adjustment => {
      const filteredItems = adjustment.items.filter(item => 
        item.productId.toString() === productId
      );
      
      return {
        ...adjustment.toObject(),
        items: filteredItems,
        totalItems: filteredItems.length,
        totalQuantity: filteredItems.reduce((sum, item) => sum + item.quantity, 0),
        totalValue: filteredItems.reduce((sum, item) => sum + (item.quantity * item.unitPrice), 0)
      };
    });

    res.json({
      success: true,
      data: filteredAdjustments,
      pagination: {
        currentPage: pageNum,
        totalPages,
        totalRecords,
        hasNextPage: pageNum < totalPages,
        hasPrevPage: pageNum > 1,
        limit: limitNum
      }
    });

  } catch (error) {
    console.error('Error fetching product stock adjustments:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching product stock adjustments',
      error: error.message
    });
  }
};

// Get Stock Adjustment Statistics
export const getStockAdjustmentStats = async (req, res) => {
  try {
    const { StockAdjustment } = getModels(req.dbConnection);
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const startOfYear = new Date(now.getFullYear(), 0, 1);

    // Get basic counts
    const totalAdjustments = await StockAdjustment.countDocuments({ status: 'Completed' });
    const pendingAdjustments = await StockAdjustment.countDocuments({ status: 'Pending' });
    const monthlyAdjustments = await StockAdjustment.countDocuments({
      status: 'Completed',
      adjustmentDate: { $gte: startOfMonth }
    });

    // Get adjustments by type (Completed only)
    const adjustmentsByType = await StockAdjustment.aggregate([
      { $match: { status: 'Completed' } },
      {
        $group: {
          _id: '$adjustmentType',
          count: { $sum: 1 },
          totalValue: { $sum: '$totalValue' }
        }
      }
    ]);

    let positiveAdjustments = 0;
    let negativeAdjustments = 0;
    let totalValueImpact = 0;

    adjustmentsByType.forEach(type => {
      if (type._id === 'ADD') {
        positiveAdjustments = type.count;
        totalValueImpact += type.totalValue;
      } else if (type._id === 'REMOVE') {
        negativeAdjustments = type.count;
        totalValueImpact -= type.totalValue;
      }
    });

    // Get reason-wise breakdown
    const reasonBreakdown = await StockAdjustment.aggregate([
      { $match: { status: 'Completed' } },
      {
        $group: {
          _id: '$reason',
          count: { $sum: 1 },
          totalQuantity: { $sum: '$totalQuantity' },
          totalValue: { $sum: '$totalValue' }
        }
      },
      { $sort: { count: -1 } }
    ]);

    // Get monthly trend
    const monthlyTrend = await StockAdjustment.aggregate([
      {
        $match: {
          status: 'Completed',
          adjustmentDate: { $gte: startOfYear }
        }
      },
      {
        $group: {
          _id: {
            year: { $year: '$adjustmentDate' },
            month: { $month: '$adjustmentDate' }
          },
          count: { $sum: 1 },
          totalValue: { $sum: '$totalValue' }
        }
      },
      { $sort: { '_id.year': 1, '_id.month': 1 } }
    ]);

    res.json({
      success: true,
      data: {
        totalAdjustments,
        pendingAdjustments,
        monthlyAdjustments,
        positiveAdjustments,
        negativeAdjustments,
        totalValueImpact,
        reasonBreakdown,
        monthlyTrend
      }
    });

  } catch (error) {
    console.error('Error fetching stock adjustment stats:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching statistics',
      error: error.message
    });
  }
};

// Delete Stock Adjustment (Admin only)
export const deleteStockAdjustment = async (req, res) => {
  const session = await req.dbConnection.startSession();
  let stockLease = null;
  
  try {
    const { StockAdjustment: PreviewAdjustment } = getModels(req.dbConnection);
    const preview = await PreviewAdjustment.findById(req.params.id)
      .select('items.productId warehouseId')
      .lean();
    if (preview) {
      stockLease = await StockMovementService.acquireStockLeases(
        req.dbConnection,
        (preview.items || []).map((item) => StockMovementService.stockKey(
          item.productId,
          preview.warehouseId
        ))
      );
    }

    await session.startTransaction();
    
    const { StockAdjustment, StockMovement } = getModels(req.dbConnection);
    const { id } = req.params;

    // Check if user has permission to delete
    if (!isSuperAdminUser(req.user) && !req.user?.isAdmin && req.user?.role !== 'admin') {
      await session.abortTransaction();
      return res.status(403).json({
        success: false,
        message: 'Only administrators can delete stock adjustments'
      });
    }

    const adjustment = await StockAdjustment.findById(id).session(session);
    if (!adjustment) {
      await session.abortTransaction();
      return res.status(404).json({
        success: false,
        message: 'Stock adjustment not found'
      });
    }

    await assertPeriodOpen(req.dbConnection, adjustment.adjustmentDate || Date.now(), 'stock adjustment deletion');

    await StockMovementService.acquireStockLocks(
      req.dbConnection,
      adjustment.items.map((item) => StockMovementService.stockKey(
        item.productId,
        adjustment.warehouseId
      )),
      session
    );

    // If removing an already-completed ADD adjustment, verify remaining stock cannot go negative
    if (adjustment.status === 'Completed' && adjustment.adjustmentType === 'ADD') {
      const addedByProduct = new Map();
      for (const item of adjustment.items || []) {
        const key = String(item.productId);
        addedByProduct.set(key, Number(addedByProduct.get(key) || 0) + Number(item.quantity || 0));
      }
      for (const [productId, addedQty] of addedByProduct.entries()) {
        const currentStock = await StockMovementService.getCurrentStock(
          productId,
          adjustment.warehouseId,
          req.dbConnection,
          session
        );
        if (currentStock - addedQty < 0) {
          await session.abortTransaction();
          return res.status(400).json({
            success: false,
            code: 'INSUFFICIENT_STOCK',
            message: `Cannot delete adjustment ${adjustment.adjustmentNo}: ${addedQty} units were already consumed (available: ${currentStock}).`
          });
        }
      }
    }

    // Delete related stock movements (if any were posted)
    await StockMovement.deleteMany({
      referenceNo: adjustment.adjustmentNo,
      referenceType: 'ADJUSTMENT'
    }).session(session);

    // Delete the adjustment
    await StockAdjustment.findByIdAndDelete(id).session(session);

    // Recalculate stock balances for affected products inside the locked transaction
    const uniqueAffectedMap = new Map();
    for (const item of adjustment.items || []) {
      const key = `${item.productId}:${adjustment.warehouseId}`;
      if (!uniqueAffectedMap.has(key)) {
        uniqueAffectedMap.set(key, { productId: item.productId, warehouseId: adjustment.warehouseId });
      }
    }
    const affectedProducts = [...uniqueAffectedMap.values()];

    for (const { productId, warehouseId } of affectedProducts) {
      const movements = await StockMovement.find({
        productId,
        warehouseId
      }).sort({ date: 1, createdAt: 1, _id: 1 }).session(session);

      let runningBalance = 0;
      for (const movement of movements) {
        if (movement.type === 'IN') {
          runningBalance += movement.quantity;
        } else if (movement.type === 'OUT') {
          runningBalance -= movement.quantity;
        }
        await StockMovement.findByIdAndUpdate(
          movement._id,
          { balance: runningBalance },
          { session }
        );
      }
    }

    await session.commitTransaction();

    try {
      const { emitStockUpdate } = await import('../utils/stockEventBus.js');
      emitStockUpdate(req.dbConnection, affectedProducts.map((p) => p.productId));
    } catch {
      // Ignore notification errors
    }

    try {
      const StockArrivalService = (await import('../services/stockArrivalService.js')).default;
      await StockArrivalService.refreshStockKeys(affectedProducts, req.dbConnection);
    } catch (refreshError) {
      console.error('Deleted-adjustment stock queue refresh failed:', refreshError.message);
    }

    res.json({
      success: true,
      message: 'Stock adjustment deleted successfully'
    });

  } catch (error) {
    if (session.inTransaction()) await session.abortTransaction();
    if (handlePeriodLockError(error, res)) return;
    console.error('Error deleting stock adjustment:', error);
    res.status(error.statusCode || 500).json({
      success: false,
      code: error.code,
      message: error.statusCode ? error.message : 'Error deleting stock adjustment',
      error: error.statusCode ? undefined : error.message
    });
  } finally {
    if (stockLease) {
      try {
        await StockMovementService.releaseStockLeases(req.dbConnection, stockLease);
      } catch (releaseError) {
        console.error('Failed to release deleted-adjustment stock lease:', releaseError.message);
      }
    }
    session.endSession();
  }
};