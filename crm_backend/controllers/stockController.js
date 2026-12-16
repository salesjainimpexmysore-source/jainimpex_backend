import mongoose from 'mongoose';
import { createHash } from 'node:crypto';
import { stockMovementSchema } from '../models/Stock.js';
import { productSchema } from '../models/Product.js';
import { grnSchema } from '../models/GRN.js';
import { supplierSchema } from '../models/Supplier.js';
import { warehouseSchema } from '../models/Warehouse.js';
import { salesOrderSchema } from '../models/SalesOrder.js';
import StockMovementService from '../services/stockMovementService.js';
import { getInventoryRiskSnapshot, getLowStockSnapshot } from '../services/dashboardStockService.js';
import { buildProductSearchConditions } from '../utils/productSearch.js';
import { subscribeStockUpdates } from '../utils/stockEventBus.js';

// Helper function to get models from company-specific connection
const getModels = (dbConnection) => {
  return {
    StockMovement: dbConnection.models.StockMovement || dbConnection.model('StockMovement', stockMovementSchema),
    Product: dbConnection.models.Product || dbConnection.model('Product', productSchema),
    GRN: dbConnection.models.GRN || dbConnection.model('GRN', grnSchema),
    Supplier: dbConnection.models.Supplier || dbConnection.model('Supplier', supplierSchema),
    Warehouse: dbConnection.models.Warehouse || dbConnection.model('Warehouse', warehouseSchema),
    SalesOrder: dbConnection.models.SalesOrder || dbConnection.model('SalesOrder', salesOrderSchema),
  };
};

const getStockRequestIdempotencyKey = (req) => {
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

const FINALIZED_GRN_STATUSES = ['Received', 'Partially Received', 'Completed'];

// Helper function to calculate damaged quantity from GRN data
// Damaged quantity is part of received quantity but never enters usable stock
// It's stored in GRN for record-keeping and display purposes only
const calculateDamagedQuantity = async (dbConnection, productId, warehouseId) => {
  try {
    const { GRN } = getModels(dbConnection);
    // Get damaged quantity only from inspected/finalized GRN records
    const grns = await GRN.find({
      'items.productId': productId,
      warehouseId: new mongoose.Types.ObjectId(warehouseId),
      status: { $in: FINALIZED_GRN_STATUSES }
    }).lean();

    let damagedQty = 0;
    grns.forEach(grn => {
      grn.items.forEach(item => {
        if (item.productId.toString() === productId.toString()) {
          damagedQty += item.damageQuantity || 0;
        }
      });
    });

    return damagedQty;
  } catch (error) {
    console.error(`Error calculating damaged quantity for product ${productId} in warehouse ${warehouseId}:`, error);
    return 0;
  }
};

// NEW: Calculate GRN Available Quantity
// This shows: GRN IN quantity - Only Delivered OUT quantity
// Does NOT deduct Confirmed/Blocked orders - only actual delivered orders
const calculateGRNAvailableQuantity = async (dbConnection, productId, warehouseId) => {
  try {
    const { GRN, SalesOrder } = getModels(dbConnection);
    // Step 1: Get total GRN IN quantity (accepted quantity from finalized GRNs)
    const grns = await GRN.find({
      'items.productId': productId,
      warehouseId: new mongoose.Types.ObjectId(warehouseId),
      status: { $in: FINALIZED_GRN_STATUSES }
    }).lean();

    let grnInQty = 0;
    grns.forEach(grn => {
      grn.items.forEach(item => {
        if (item.productId.toString() === productId.toString()) {
          grnInQty += item.acceptedQuantity || 0;
        }
      });
    });

    // Step 2: Get only DELIVERED sales order quantities (not Confirmed/Blocked)
    // We need to find sales orders with "Delivered" status and sum their quantities
    const deliveredOrders = await SalesOrder.find({
      'products.product': productId,
      'products.warehouse': new mongoose.Types.ObjectId(warehouseId),
      status: 'Delivered' // Only count delivered orders
    }).lean();

    let deliveredQty = 0;
    deliveredOrders.forEach(order => {
      order.products.forEach(product => {
        if (product.product.toString() === productId.toString() && 
            product.warehouse && product.warehouse.toString() === warehouseId.toString()) {
          deliveredQty += product.quantity || 0;
        }
      });
    });

    // Step 3: Calculate GRN Available = GRN IN - Delivered OUT
    const grnAvailableQty = Math.max(0, grnInQty - deliveredQty);

    return grnAvailableQty;
  } catch (error) {
    console.error(`Error calculating GRN available quantity for product ${productId} in warehouse ${warehouseId}:`, error);
    return 0;
  }
};

// Utility function to recalculate all stock balances
export const recalculateStockBalances = async (req, res) => {
  try {
    // Import StockMovementService
    const StockMovementService = (await import('../services/stockMovementService.js')).default;
    
    // Recalculate all balances
    await StockMovementService.recalculateBalances(req.dbConnection);
    
    res.json({
      success: true,
      message: 'Stock balances recalculated successfully'
    });
  } catch (error) {
    console.error('Error recalculating stock balances:', error);
    res.status(500).json({
      success: false,
      message: 'Error recalculating stock balances',
      error: error.message
    });
  }
};

export const getStock = async (req, res) => {
  try {
    // Get models from company-specific connection
    const { StockMovement, Product, Warehouse, GRN } = getModels(req.dbConnection);
    
    const {
      page = 1,
      limit = 10,
      search = '',
      warehouseId,
      lowStockOnly = false,
      brandId,
      categoryId,
      subcategoryId,
      extendedSubcategoryId,
      level2Id,
      summary = false
    } = req.query;

    // Lightweight order/invoice stock mode: aggregate movement direction and
    // quantity per product/warehouse. Stored balance snapshots are display-only
    // and can be stale when a valid movement is inserted with a backdated date.
    if (summary === true || summary === 'true') {
      const summaryMatch = {};
      if (warehouseId && mongoose.isValidObjectId(warehouseId)) {
        summaryMatch.warehouseId = new mongoose.Types.ObjectId(warehouseId);
      }
      const summaryPage = Math.max(parseInt(page) || 1, 1);
      const summaryLimit = Math.min(Math.max(parseInt(limit) || 5000, 1), 20000);
      const summarySkip = (summaryPage - 1) * summaryLimit;
      const stockRows = await StockMovement.aggregate([
        { $match: summaryMatch },
        {
          $group: {
            _id: { productId: '$productId', warehouseId: '$warehouseId' },
            netStock: {
              $sum: {
                $cond: [
                  { $eq: ['$type', 'IN'] },
                  '$quantity',
                  { $multiply: ['$quantity', -1] }
                ]
              }
            }
          }
        },
        { $sort: { '_id.productId': 1, '_id.warehouseId': 1 } },
        { $skip: summarySkip },
        // Read one extra row so clients can page to completion without running
        // an additional grouped count over the full movement collection.
        { $limit: summaryLimit + 1 },
        {
          $lookup: {
            from: Warehouse.collection.name,
            localField: '_id.warehouseId',
            foreignField: '_id',
            as: 'warehouseInfo'
          }
        },
        {
          $project: {
            _id: 0,
            productId: '$_id.productId',
            warehouseId: '$_id.warehouseId',
            warehouseName: { $ifNull: [{ $first: '$warehouseInfo.name' }, 'Unknown Warehouse'] },
            warehouse: { $ifNull: [{ $first: '$warehouseInfo.name' }, 'Unknown Warehouse'] },
            netStock: 1
          }
        }
      ]);
      const hasNextPage = stockRows.length > summaryLimit;
      const stockData = hasNextPage ? stockRows.slice(0, summaryLimit) : stockRows;

      return res.json({
        success: true,
        data: stockData,
        pagination: {
          currentPage: summaryPage,
          totalPages: hasNextPage ? null : summaryPage,
          totalRecords: null,
          hasNextPage,
          hasPrevPage: summaryPage > 1,
          limit: summaryLimit
        }
      });
    }

    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 500);
    const skip = (pageNum - 1) * limitNum;
    const isLowStockOnly = lowStockOnly === true || lowStockOnly === 'true';
    const warehouseFilterId = warehouseId && mongoose.isValidObjectId(warehouseId)
      ? String(warehouseId)
      : null;

    // Build product query with search and hierarchical filters
    const productQuery = {};
    
    // Add search filter
    const productSearchConditions = buildProductSearchConditions(search, [
      'productCode',
      'itemName',
      'HSNCode'
    ]);
    if (productSearchConditions.length > 0) {
      productQuery.$or = productSearchConditions;
    }
    
    // Add hierarchical filters
    if (brandId) {
      productQuery.brand = brandId;
    }
    
    if (categoryId) {
      productQuery.category = categoryId;
    }
    
    if (subcategoryId) {
      productQuery.subcategory = subcategoryId;
    }
    
    if (extendedSubcategoryId) {
      // Level 1 extended subcategories are stored in subcategory1 field
      productQuery.subcategory1 = extendedSubcategoryId;
    }
    
    if (level2Id) {
      // Level 2 extended subcategories are stored in subcategory2 field
      productQuery.subcategory2 = level2Id;
    }

    const allMatchingProductIds = await Product.distinct('_id', productQuery);
    const warehouseObjectId = warehouseFilterId
      ? new mongoose.Types.ObjectId(warehouseFilterId)
      : null;

    const movementMatch = { productId: { $in: allMatchingProductIds } };
    if (warehouseObjectId) movementMatch.warehouseId = warehouseObjectId;

    const grnDamageMatch = {
      'items.productId': { $in: allMatchingProductIds },
      status: { $in: FINALIZED_GRN_STATUSES }
    };
    if (warehouseObjectId) grnDamageMatch.warehouseId = warehouseObjectId;

    const [movementAgg, perPairAgg, damageAgg] = await Promise.all([
      allMatchingProductIds.length > 0
        ? StockMovement.aggregate([
            { $match: movementMatch },
            {
              $group: {
                _id: '$productId',
                inQty:      { $sum: { $cond: [{ $eq: ['$type', 'IN']  }, '$quantity', 0] } },
                outQty:     { $sum: { $cond: [{ $eq: ['$type', 'OUT'] }, '$quantity', 0] } },
              },
            },
            {
              $lookup: {
                from: 'products',
                localField: '_id',
                foreignField: '_id',
                as: 'productInfo',
              },
            },
            {
              $set: {
                netStock: { $subtract: ['$inQty', '$outQty'] },
                minStockLevel: { $ifNull: [{ $first: '$productInfo.minStockLevel' }, 0] },
              },
            },
            {
              $group: {
                _id: null,
                totalQuantity: { $sum: { $subtract: ['$inQty', '$outQty'] } },
                lowStockItems: {
                  $sum: {
                    $cond: [
                      {
                        $and: [
                          { $gt: ['$minStockLevel', 0] },
                          { $lte: [{ $subtract: ['$inQty', '$outQty'] }, '$minStockLevel'] },
                        ],
                      },
                      1,
                      0,
                    ],
                  },
                },
              },
            },
          ])
        : Promise.resolve([]),
      (allMatchingProductIds.length > 0 && (isLowStockOnly || warehouseObjectId))
        ? StockMovement.aggregate([
            { $match: movementMatch },
            {
              $group: {
                _id: { productId: '$productId', warehouseId: '$warehouseId' },
                netStock: {
                  $sum: {
                    $cond: [
                      { $eq: ['$type', 'IN'] },
                      '$quantity',
                      { $multiply: ['$quantity', -1] }
                    ]
                  }
                }
              }
            }
          ])
        : Promise.resolve([]),
      allMatchingProductIds.length > 0
        ? req.dbConnection.collection('grns').aggregate([
            { $match: grnDamageMatch },
            { $unwind: '$items' },
            { $match: { 'items.productId': { $in: allMatchingProductIds } } },
            {
              $group: {
                _id: null,
                damagedQuantity: { $sum: { $ifNull: ['$items.damageQuantity', 0] } },
              },
            },
          ]).toArray()
        : Promise.resolve([]),
    ]);

    const globalTotalQuantity   = movementAgg[0]?.totalQuantity   ?? 0;
    const globalLowStockItems   = movementAgg[0]?.lowStockItems   ?? 0;
    const globalDamagedQuantity = damageAgg[0]?.damagedQuantity   ?? 0;

    // When filtering by warehouseId or lowStockOnly, filter matching product IDs
    // BEFORE applying skip/limit so pagination counts and pages stay accurate.
    let paginatedProductQuery = productQuery;
    let totalProducts = allMatchingProductIds.length;

    if (isLowStockOnly) {
      const pairStocksByProduct = new Map();
      for (const row of perPairAgg) {
        const pid = String(row._id.productId);
        if (!pairStocksByProduct.has(pid)) pairStocksByProduct.set(pid, []);
        pairStocksByProduct.get(pid).push(Number(row.netStock || 0));
      }
      const allProductsMeta = await Product.find(productQuery)
        .select('_id minStockLevel')
        .lean();
      const lowIds = allProductsMeta
        .filter((p) => {
          const minLvl = Number(p.minStockLevel || 0);
          if (minLvl <= 0) return false;
          const stocks = pairStocksByProduct.get(String(p._id));
          if (!stocks || stocks.length === 0) return true; // 0 <= minLvl
          return stocks.some((s) => s <= minLvl);
        })
        .map((p) => p._id);
      totalProducts = lowIds.length;
      paginatedProductQuery = { _id: { $in: lowIds } };
    }

    // Get paginated products
    const products = await Product.find(paginatedProductQuery)
      .skip(skip)
      .limit(limitNum)
      .lean();

    // Process products in parallel for better performance
    const stockPromises = products.map(async (product) => {
      // Get all warehouses that have finalized GRNs OR stock movements
      const grnQuery = {
        'items.productId': product._id,
        status: { $in: FINALIZED_GRN_STATUSES }
      };
      const grns = await GRN.find(grnQuery)
        .populate('warehouseId', 'name address')
        .populate('supplierId', 'name');

      const stockMovements = await StockMovement.find({ productId: product._id }).lean();

      const warehouseStock = {};

      grns.forEach(grn => {
        if (!grn.warehouseId) return;
        const whId = grn.warehouseId._id.toString();
        const warehouseName = grn.warehouseId.name;

        if (!warehouseStock[whId]) {
          warehouseStock[whId] = {
            warehouseId: whId,
            warehouseName,
            totalQty: 0,
            damagedQty: 0,
            suppliers: new Set(),
            supplierId: grn.supplierId?._id || null,
            weightedPriceSum: 0,
            weightedGSTSum: 0,
            totalAcceptedQty: 0,
            totalBillQty: 0,
            openingQty: 0,
            hasGRN: true,
            hasMovements: false
          };
        }

        if (!grn.items || !Array.isArray(grn.items) || grn.items.length === 0) return;

        grn.items.forEach((item) => {
          const itemProductId = item.productId?._id ? item.productId._id.toString() : item.productId.toString();
          if (itemProductId === product._id.toString()) {
            warehouseStock[whId].totalQty += item.acceptedQuantity || 0;
            warehouseStock[whId].totalAcceptedQty += item.acceptedQuantity || 0;
            warehouseStock[whId].totalBillQty += item.companyBillQuantity || item.acceptedQuantity || 0;

            if (grn.supplierId) {
              warehouseStock[whId].suppliers.add(grn.supplierId.name);
              if (!warehouseStock[whId].supplierId) {
                warehouseStock[whId].supplierId = grn.supplierId._id;
              }
            }

            const costPerUnit = item.supplierCostPerUnit || item.unitPrice || 0;
            const billQty = item.companyBillQuantity || item.acceptedQuantity || 0;
            warehouseStock[whId].weightedPriceSum += billQty * costPerUnit;
            warehouseStock[whId].weightedGSTSum += (item.acceptedQuantity || 0) * (item.gst || 0);
          }
        });
      });

      const warehouseMovements = {};
      stockMovements.forEach(movement => {
        if (!movement.warehouseId) return;
        const whId = movement.warehouseId.toString();
        if (!warehouseMovements[whId]) {
          warehouseMovements[whId] = {
            warehouseId: whId,
            warehouseName: 'Unknown Warehouse',
            movements: []
          };
        }
        warehouseMovements[whId].movements.push(movement);
      });

      const movementWarehouseIds = Object.keys(warehouseMovements);
      if (movementWarehouseIds.length > 0) {
        const warehouses = await Warehouse.find({
          _id: { $in: movementWarehouseIds }
        }).select('_id name').lean();

        warehouses.forEach(warehouse => {
          const whId = warehouse._id.toString();
          if (warehouseMovements[whId]) {
            warehouseMovements[whId].warehouseName = warehouse.name;
          }
        });
      }

      Object.keys(warehouseMovements).forEach(whId => {
        if (!warehouseStock[whId]) {
          const warehouseMovement = warehouseMovements[whId];
          warehouseStock[whId] = {
            warehouseId: whId,
            warehouseName: warehouseMovement.warehouseName,
            totalQty: 0,
            damagedQty: 0,
            suppliers: new Set(),
            supplierId: null,
            weightedPriceSum: 0,
            weightedGSTSum: 0,
            totalAcceptedQty: 0,
            totalBillQty: 0,
            openingQty: 0,
            hasGRN: false,
            hasMovements: true
          };
        } else {
          warehouseStock[whId].hasMovements = true;
        }
      });

      // Fold opening stock into the weighted-average cost
      stockMovements.forEach(movement => {
        if (movement.referenceType !== 'OPENING') return;
        if (movement.rate == null) return;
        if (!movement.warehouseId) return;
        const whId = movement.warehouseId.toString();
        if (!warehouseStock[whId]) return;
        const qty = movement.quantity || 0;
        warehouseStock[whId].totalAcceptedQty += qty;
        warehouseStock[whId].openingQty += qty;
        warehouseStock[whId].weightedPriceSum += qty * (movement.rate || 0);
        warehouseStock[whId].weightedGSTSum += qty * (product.gst || 0);
      });

      for (const whId of Object.keys(warehouseStock)) {
        try {
          const currentStock = await StockMovementService.getCurrentStock(product._id, whId, req.dbConnection);
          const blockedResult = await StockMovement.aggregate([
            {
              $match: {
                productId: product._id,
                warehouseId: new mongoose.Types.ObjectId(whId),
                referenceType: 'SALE',
                remarks: { $regex: /Stock (Blocked|Unblocked)/ }
              }
            },
            {
              $group: {
                _id: '$type',
                totalQuantity: { $sum: '$quantity' }
              }
            }
          ]);

          let blockedQty = 0;
          blockedResult.forEach(result => {
            if (result._id === 'OUT') blockedQty += result.totalQuantity;
            else if (result._id === 'IN') blockedQty -= result.totalQuantity;
          });
          blockedQty = Math.max(0, blockedQty);

          const damagedQty = await calculateDamagedQuantity(req.dbConnection, product._id, whId);
          const grnAvailableQty = await calculateGRNAvailableQuantity(req.dbConnection, product._id, whId);
          warehouseStock[whId].currentStock = currentStock;
          warehouseStock[whId].blockedQty = blockedQty;
          warehouseStock[whId].damagedQty = damagedQty;
          warehouseStock[whId].grnAvailableQty = grnAvailableQty;
        } catch (error) {
          console.error(`Error getting current stock for product ${product.productCode} in warehouse ${whId}:`, error);
          warehouseStock[whId].currentStock = warehouseStock[whId].totalQty;
          warehouseStock[whId].blockedQty = 0;
          warehouseStock[whId].grnAvailableQty = 0;
        }
      }

      const warehouseEntries = [];

      if (Object.keys(warehouseStock).length > 0 && (!warehouseFilterId || warehouseStock[warehouseFilterId])) {
        Object.values(warehouseStock).forEach(warehouse => {
          if (warehouseFilterId && warehouse.warehouseId !== warehouseFilterId) {
            return;
          }

          const totalCostQty = (warehouse.totalBillQty || 0) + (warehouse.openingQty || 0);
          const avgCostDenom = totalCostQty > 0 ? totalCostQty : warehouse.totalAcceptedQty;
          const averageUnitPrice = avgCostDenom > 0
            ? warehouse.weightedPriceSum / avgCostDenom
            : (product.unitPrice || 0);
          const averageGST = warehouse.totalAcceptedQty > 0
            ? warehouse.weightedGSTSum / warehouse.totalAcceptedQty
            : (product.gst || 0);
          const blockedQty = warehouse.blockedQty || 0;
          const currentStock = warehouse.currentStock !== undefined ? warehouse.currentStock : warehouse.totalQty;
          const netStock = currentStock;
          const currentStockValue = netStock > 0 ? netStock * averageUnitPrice : 0;

          if (isLowStockOnly && (!product.minStockLevel || netStock > product.minStockLevel)) {
            return;
          }

          warehouseEntries.push({
            productId: product._id,
            productCode: product.productCode,
            hsnCode: product.HSNCode,
            itemName: product.itemName,
            description: product.description,
            supplier: Array.from(warehouse.suppliers).join(', '),
            supplierId: warehouse.supplierId || null,
            warehouse: warehouse.warehouseName,
            warehouseId: warehouse.warehouseId,
            basePrice: averageUnitPrice,
            gst: averageGST,
            totalPrice: currentStockValue,
            totalQty: currentStock,
            damagedQty: warehouse.damagedQty,
            blockedQty,
            grnAvailableQty: warehouse.grnAvailableQty || 0,
            netStock,
            minStockLevel: product.minStockLevel
          });
        });
      } else if (warehouseFilterId) {
        const warehouse = await Warehouse.findById(warehouseFilterId).lean();
        if (warehouse && (!isLowStockOnly || (product.minStockLevel && 0 <= product.minStockLevel))) {
          warehouseEntries.push({
            productId: product._id,
            productCode: product.productCode,
            hsnCode: product.HSNCode,
            itemName: product.itemName,
            description: product.description,
            supplier: '',
            supplierId: null,
            warehouse: warehouse.name,
            warehouseId: warehouse._id.toString(),
            basePrice: product.unitPrice || 0,
            gst: product.gst || 0,
            totalPrice: 0,
            totalQty: 0,
            damagedQty: 0,
            blockedQty: 0,
            netStock: 0,
            minStockLevel: product.minStockLevel
          });
        }
      } else if (!isLowStockOnly || (product.minStockLevel && 0 <= product.minStockLevel)) {
        warehouseEntries.push({
          productId: product._id,
          productCode: product.productCode,
          hsnCode: product.HSNCode,
          itemName: product.itemName,
          description: product.description,
          supplier: '',
          supplierId: null,
          warehouse: 'No Stock',
          warehouseId: null,
          basePrice: product.unitPrice || 0,
          gst: product.gst || 0,
          totalPrice: 0,
          totalQty: 0,
          damagedQty: 0,
          blockedQty: 0,
          netStock: 0,
          minStockLevel: product.minStockLevel
        });
      }

      return warehouseEntries;
    });

    // Wait for all products to be processed
    const allStockEntries = await Promise.all(stockPromises);
    const stockData = allStockEntries.flat().filter(entry => entry); // Flatten and remove nulls

    // Compute global totals from the already-processed current page plus
    // the backend-known totalProducts count. Quantity totals across all pages
    // would require a full scan; expose totalProducts from countDocuments so the
    // frontend stat card is always accurate for the product count.
    res.json({
      success: true,
      data: stockData,
      aggregateStats: {
        totalProducts,                                      // accurate count across all pages
        totalQuantity:   Math.max(0, globalTotalQuantity),  // net IN-OUT across all matching products
        netStock:        Math.max(0, globalTotalQuantity),  // same as totalQuantity (IN minus OUT)
        damagedQuantity: Math.max(0, globalDamagedQuantity),// from GRN damage records
        lowStockItems:   globalLowStockItems,               // products where netStock ≤ minStockLevel
      },
      pagination: {
        currentPage: pageNum,
        totalPages: Math.ceil(totalProducts / limitNum),
        totalRecords: totalProducts,
        hasNextPage: pageNum < Math.ceil(totalProducts / limitNum),
        hasPrevPage: pageNum > 1,
        limit: limitNum
      }
    });
  } catch (error) {
    console.error('Get stock error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

export const getStockHistory = async (req, res) => {
  try {
    // Get models from company-specific connection
    const { StockMovement } = getModels(req.dbConnection);
    
    const { productId } = req.params;
    const { page = 1, limit = 10, warehouseId } = req.query;

    // Use StockMovementService to get stock history
    const result = await StockMovementService.getStockHistory(productId, {
      page,
      limit,
      warehouseId
    }, req.dbConnection);

    res.json({
      success: true,
      data: result.movements,
      pagination: result.pagination
    });
  } catch (error) {
    console.error('Get stock history error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// Stock Transfer Functions
export const createStockTransfer = async (req, res) => {
  // Start a MongoDB session for transaction support
  const session = await req.dbConnection.startSession();
  let stockLease = null;
  let idempotencyKey = null;
  
  try {
    idempotencyKey = getStockRequestIdempotencyKey(req);
    const requestedItems = Array.isArray(req.body.items) ? req.body.items : [];
    const leaseKeys = req.body.fromWarehouse && req.body.toWarehouse
      ? requestedItems
        .filter((item) => item?.productId)
        .flatMap((item) => [
          StockMovementService.stockKey(item.productId, req.body.fromWarehouse),
          StockMovementService.stockKey(item.productId, req.body.toWarehouse)
        ])
      : [];
    if (idempotencyKey) leaseKeys.push(`TRANSFER_REQUEST:${idempotencyKey}`);
    if (leaseKeys.length > 0) {
      stockLease = await StockMovementService.acquireStockLeases(
        req.dbConnection,
        leaseKeys
      );
    }

    // Start transaction
    await session.startTransaction();
    
    const {
      fromWarehouse,
      toWarehouse,
      items,
      transferDate,
      notes,
      status = 'pending'
    } = req.body;

    if (!fromWarehouse || !toWarehouse || !Array.isArray(items) || items.length === 0) {
      await session.abortTransaction();
      return res.status(400).json({
        success: false,
        message: 'Source warehouse, destination warehouse, and at least one item are required'
      });
    }
    if (String(fromWarehouse) === String(toWarehouse)) {
      await session.abortTransaction();
      return res.status(400).json({
        success: false,
        message: 'Source and destination warehouses must be different'
      });
    }

    // Collapse duplicate source stock keys before availability validation and
    // posting. Otherwise two rows can independently pass against one balance.
    const transferByProduct = new Map();
    for (const item of items) {
      const quantity = Number(item.quantity);
      if (!item.productId || !Number.isFinite(quantity) || quantity <= 0) {
        await session.abortTransaction();
        return res.status(400).json({
          success: false,
          message: 'Every transfer item requires a product and a positive quantity'
        });
      }
      const key = String(item.productId);
      const grouped = transferByProduct.get(key) || {
        ...item,
        productId: item.productId,
        quantity: 0
      };
      grouped.quantity += quantity;
      transferByProduct.set(key, grouped);
    }
    const transferItems = [...transferByProduct.values()];
    const requestFingerprint = idempotencyKey
      ? createHash('sha256').update(JSON.stringify({
        fromWarehouse,
        toWarehouse,
        transferDate: transferDate || null,
        notes: notes || '',
        status,
        items: transferItems.map((item) => ({
          productId: String(item.productId),
          quantity: Number(item.quantity)
        }))
      })).digest('hex')
      : null;

    const { StockMovement } = getModels(req.dbConnection);
    if (idempotencyKey) {
      const existingMarker = await StockMovement.findOne({
        referenceType: 'TRANSFER',
        requestKey: idempotencyKey
      }).session(session).lean();
      if (existingMarker) {
        await session.abortTransaction();
        if (existingMarker.requestFingerprint !== requestFingerprint) {
          return res.status(409).json({
            success: false,
            code: 'IDEMPOTENCY_KEY_REUSED',
            message: 'Idempotency key was already used for a different stock transfer'
          });
        }
        const movementCount = await StockMovement.countDocuments({
          referenceNo: existingMarker.referenceNo,
          referenceType: 'TRANSFER'
        });
        return res.status(200).json({
          success: true,
          replayed: true,
          message: 'Stock transfer already created',
          data: {
            transferId: existingMarker.referenceNo,
            movements: movementCount,
            status: 'completed'
          }
        });
      }
    }

    // Validate stock availability before transfer
    for (const item of transferItems) {
      const validation = await StockMovementService.validateStockAvailability(
        item.productId, 
        fromWarehouse, 
        item.quantity,
        req.dbConnection,
        session
      );
      
      if (!validation.isAvailable) {
        await session.abortTransaction();
        return res.status(400).json({
          success: false,
          message: `Insufficient stock for product ${item.productId}. Available: ${validation.availableStock}, Required: ${item.quantity}, Shortfall: ${validation.shortfall}`
        });
      }
    }

    // Generate transfer ID
    const transferId = idempotencyKey
      ? `TRF-REQ-${createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 24)}`
      : `TRF-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

    await StockMovementService.acquireStockLocks(
      req.dbConnection,
      transferItems.flatMap((item) => [
        StockMovementService.stockKey(item.productId, fromWarehouse),
        StockMovementService.stockKey(item.productId, toWarehouse)
      ]),
      session
    );

    const movements = transferItems.flatMap((item, index) => ([
      {
        productId: item.productId,
        warehouseId: fromWarehouse,
        type: 'OUT',
        quantity: item.quantity,
        referenceNo: transferId,
        referenceType: 'TRANSFER',
        operationKey: `TRANSFER:${transferId}:${index}:OUT`,
        movementRole: 'TRANSFER_OUT',
        date: new Date(transferDate),
        remarks: `Transfer to ${toWarehouse} - ${item.quantity} units`,
        createdBy: req.user._id,
        ...(idempotencyKey && index === 0 ? {
          requestKey: idempotencyKey,
          requestFingerprint
        } : {})
      },
      {
        productId: item.productId,
        warehouseId: toWarehouse,
        type: 'IN',
        quantity: item.quantity,
        referenceNo: transferId,
        referenceType: 'TRANSFER',
        operationKey: `TRANSFER:${transferId}:${index}:IN`,
        movementRole: 'TRANSFER_IN',
        date: new Date(transferDate),
        remarks: `Transfer from ${fromWarehouse} - ${item.quantity} units`,
        createdBy: req.user._id
      }
    ]));

    await StockMovementService.appendMovements(movements, {
      dbConnection: req.dbConnection,
      session,
      locksAcquired: true
    });
    
    // Commit transaction
    await session.commitTransaction();

    try {
      const StockArrivalService = (await import('../services/stockArrivalService.js')).default;
      await StockArrivalService.refreshStockKeys(
        transferItems.flatMap((item) => ([
          { productId: item.productId, warehouseId: fromWarehouse },
          { productId: item.productId, warehouseId: toWarehouse }
        ])),
        req.dbConnection
      );
    } catch (refreshError) {
      console.error('Transfer stock queue refresh failed (non-critical):', refreshError.message);
    }
    
    res.json({
      success: true,
      message: 'Stock transfer created successfully',
      data: {
        transferId,
        movements: movements.length,
        status: 'completed'
      }
    });

  } catch (error) {
    // Rollback transaction on error
    if (session.inTransaction()) await session.abortTransaction();
    console.error('Create stock transfer error:', error);
    res.status(error.statusCode || 500).json({
      success: false,
      code: error.code,
      message: error.message
    });
  } finally {
    if (stockLease) {
      try {
        await StockMovementService.releaseStockLeases(req.dbConnection, stockLease);
      } catch (releaseError) {
        console.error('Failed to release stock-transfer lease:', releaseError.message);
      }
    }
    // End session
    session.endSession();
  }
};

export const getStockTransfers = async (req, res) => {
  try {
    // Get models from company-specific connection
    const { StockMovement } = getModels(req.dbConnection);
    
    const { page = 1, limit = 10, status } = req.query;

    // Get all transfer movements grouped by reference number
    const query = { referenceType: 'TRANSFER' };
    if (status) {
      query.status = status;
    }

    const pageNum = Math.max(1, parseInt(page) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit) || 20));
    const startIndex = (pageNum - 1) * limitNum;

    // Paginate distinct transfer referenceNos in MongoDB before populating
    const [refFacet] = await StockMovement.aggregate([
      { $match: query },
      { $group: { _id: '$referenceNo', latestDate: { $max: '$date' } } },
      { $sort: { latestDate: -1 } },
      {
        $facet: {
          total: [{ $count: 'count' }],
          page: [{ $skip: startIndex }, { $limit: limitNum }]
        }
      }
    ]);

    const totalTransfers = refFacet?.total?.[0]?.count || 0;
    const pageRefs = (refFacet?.page || []).map((r) => r._id);

    const movements = pageRefs.length > 0
      ? await StockMovement.find({ ...query, referenceNo: { $in: pageRefs } })
          .populate('productId', 'productCode itemName HSNCode rateSlabs')
          .populate('warehouseId', 'name address')
          .populate('createdBy', 'name')
          .sort({ date: -1 })
          .lean()
      : [];

    // Group by transfer ID (preserving pageRefs order)
    const transfers = {};
    pageRefs.forEach((ref) => { transfers[ref] = null; });
    movements.forEach(movement => {
      if (!transfers[movement.referenceNo]) {
        transfers[movement.referenceNo] = {
          id: movement.referenceNo,
          stockId: movement.referenceNo,
          transferId: movement.referenceNo,
          transferDate: movement.date,
          date: movement.date,
          status: 'completed',
          items: [],
          totalItems: 0,
          fromWarehouse: null,
          toWarehouse: null,
          createdBy: movement.createdBy
        };
      }

      if (movement.type === 'OUT') {
        transfers[movement.referenceNo].fromWarehouse = movement.warehouseId?._id || movement.warehouseId;
      } else if (movement.type === 'IN') {
        transfers[movement.referenceNo].toWarehouse = movement.warehouseId?._id || movement.warehouseId;
      }

      // Only count OUT movements for total items (since IN and OUT are paired)
      if (movement.type === 'OUT') {
        transfers[movement.referenceNo].totalItems += movement.quantity;
      }

      transfers[movement.referenceNo].items.push({
        productId: movement.productId,
        quantity: movement.quantity,
        type: movement.type,
        warehouse: movement.warehouseId
      });
    });

    const paginatedData = pageRefs.map((ref) => transfers[ref]).filter(Boolean);

    const totalPages = Math.ceil(totalTransfers / limitNum);

    res.json({
      success: true,
      data: paginatedData,
      pagination: {
        currentPage: pageNum,
        totalPages,
        totalRecords: totalTransfers,
        hasNextPage: pageNum < totalPages,
        hasPrevPage: pageNum > 1,
        limit: limitNum
      }
    });

  } catch (error) {
    console.error('Get stock transfers error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

export const getWarehouses = async (req, res) => {
  try {
    const { Warehouse } = getModels(req.dbConnection);
    const { search, status } = req.query;
    
    // Build query
    let query = {};
    
    // Add search filter
    if (search) {
      query.$or = [
        { code: { $regex: search, $options: 'i' } },
        { name: { $regex: search, $options: 'i' } },
        { 'contact.managerName': { $regex: search, $options: 'i' } }
      ];
    }
    
    // Add status filter
    if (status && status !== 'all') {
      query.status = status;
    }
    
    const warehouses = await Warehouse.find(query)
      .populate('region', 'name code')
      .select('code name address contact status region')
      .sort({ createdAt: -1 });
    
    res.json({
      success: true,
      data: warehouses
    });
  } catch (error) {
    console.error('Get warehouses error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// Test endpoint to verify stock separation by warehouse
export const testStockSeparation = async (req, res) => {
  try {
    // This handler never resolved its models, so Product/GRN below threw
    // "ReferenceError: X is not defined" on every call.
    const { Product, GRN } = getModels(req.dbConnection);

    console.log(`🧪 [TEST] Testing stock separation by warehouse`);
    
    // Get a sample product
    const product = await Product.findOne({});
    if (!product) {
      return res.json({
        success: false,
        message: 'No products found'
      });
    }

    // Get GRNs for this product
    const grns = await GRN.find({ 'items.productId': product._id })
      .populate('warehouseId', 'name')
      .populate('supplierId', 'name');

    console.log(`🧪 [TEST] Found ${grns.length} GRNs for product ${product.productCode}`);

    // Group by warehouse
    const warehouseStock = {};
    
    grns.forEach(grn => {
      if (!grn.warehouseId) return;
      
      const warehouseId = grn.warehouseId._id.toString();
      const warehouseName = grn.warehouseId.name;
      
      if (!warehouseStock[warehouseId]) {
        warehouseStock[warehouseId] = {
          warehouseId: warehouseId,
          warehouseName: warehouseName,
          totalQty: 0,
          grns: []
        };
      }
      
      grn.items.forEach(item => {
        if (item.productId.toString() === product._id.toString()) {
          warehouseStock[warehouseId].totalQty += item.acceptedQuantity || 0;
          warehouseStock[warehouseId].grns.push({
            grnNo: grn.grnNo,
            quantity: item.acceptedQuantity,
            date: grn.grnDate
          });
        }
      });
    });
    
    res.json({
      success: true,
      message: 'Stock separation test completed',
      data: {
        product: {
          productCode: product.productCode,
          itemName: product.itemName
        },
        warehouses: Object.values(warehouseStock),
        totalWarehouses: Object.keys(warehouseStock).length
      }
    });
  } catch (error) {
    console.error('Test stock separation error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

export const migrateStockMovements = async (req, res) => {
  try {
    console.log(`🔄 [MIGRATION] Starting stock movements migration`);
    
    // This is a placeholder migration function
    // In a real scenario, this would migrate data from old system to new stock movement system
    
    res.json({
      success: true,
      message: 'Stock movements migration completed (placeholder)',
      data: {
        migrated: 0,
        timestamp: new Date().toISOString()
      }
    });
  } catch (error) {
    console.error('Migrate stock movements error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

export const forceCreateStockMovements = async (req, res) => {
  try {
    console.log(`🔄 [FORCE_MIGRATION] Starting forced stock movements creation`);
    
    // This is a placeholder function for forced migration
    // In a real scenario, this would force create stock movements from GRN data
    
    res.json({
      success: true,
      message: 'Forced stock movements creation completed (placeholder)',
      data: {
        created: 0,
        timestamp: new Date().toISOString()
      }
    });
  } catch (error) {
    console.error('Force create stock movements error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

export const debugProductGRNs = async (req, res) => {
  try {
    const { Product, GRN } = getModels(req.dbConnection);

    const { productId } = req.params;
    console.log(`🔍 [DEBUG] Getting GRN details for product: ${productId}`);

    const product = await Product.findById(productId);
    if (!product) {
      return res.status(404).json({
        success: false,
        message: 'Product not found'
      });
    }

    const grns = await GRN.find({ 'items.productId': productId })
      .populate('warehouseId', 'name')
      .populate('supplierId', 'name')
      .populate('items.productId', 'productCode itemName');

    console.log(`🔍 [DEBUG] Found ${grns.length} GRNs for product ${product.productCode}`);
    
    res.json({
      success: true,
      data: {
        product: {
          productCode: product.productCode,
          itemName: product.itemName,
          HSNCode: product.HSNCode
        },
        grns: grns.map(grn => ({
          grnNo: grn.grnNo,
          grnDate: grn.grnDate,
          warehouse: grn.warehouseId?.name || 'No Warehouse',
          supplier: grn.supplierId?.name || 'No Supplier',
          items: grn.items.filter(item => item.productId.toString() === productId).map(item => ({
            unitPrice: item.unitPrice,
            gst: item.gst,
            totalPrice: item.totalPrice,
            acceptedQuantity: item.acceptedQuantity,
            damageQuantity: item.damageQuantity
          }))
        }))
      }
    });
  } catch (error) {
    console.error('Debug product GRNs error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// Simple test endpoint to debug GRN structure
export const testGRNStructure = async (req, res) => {
  try {
    const { GRN } = getModels(req.dbConnection);

    console.log(`🧪 [TEST] Testing GRN structure`);
    
    // Get a single GRN to test
    const grn = await GRN.findOne({})
      .populate('warehouseId', 'name')
      .populate('supplierId', 'name');
    
    if (!grn) {
      return res.json({
        success: false,
        message: 'No GRNs found'
      });
    }

    console.log(`🧪 [TEST] Found GRN: ${grn.grnNo}`);
    console.log(`🧪 [TEST] GRN items length: ${grn.items?.length || 0}`);
    console.log(`🧪 [TEST] GRN items:`, grn.items);

    res.json({
      success: true,
      data: {
        grnNo: grn.grnNo,
        warehouse: grn.warehouseId?.name,
        supplier: grn.supplierId?.name,
        itemsCount: grn.items?.length || 0,
        items: grn.items?.map(item => ({
          productId: item.productId,
          productIdType: typeof item.productId,
          productIdString: item.productId?.toString(),
          acceptedQuantity: item.acceptedQuantity,
          damageQuantity: item.damageQuantity,
          unitPrice: item.unitPrice
        })) || []
      }
    });
  } catch (error) {
    console.error('Test GRN structure error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// Debug endpoint to test stock calculation for specific product
export const debugStockCalculation = async (req, res) => {
  try {
    const { Product, GRN } = getModels(req.dbConnection);
    const { productId } = req.params;
    console.log(`🔍 [DEBUG_STOCK] Testing stock calculation for product: ${productId}`);

    // Get the product
    const product = await Product.findById(productId);
    if (!product) {
      return res.status(404).json({
        success: false,
        message: 'Product not found'
      });
    }

    // Get finalized GRNs for this product
    const grns = await GRN.find({
      'items.productId': productId,
      status: { $in: FINALIZED_GRN_STATUSES }
    })
      .populate('warehouseId', 'name')
      .populate('supplierId', 'name')
      .populate('items.productId', 'productCode itemName');

    console.log(`🔍 [DEBUG_STOCK] Found ${grns.length} GRNs for product ${product.productCode}`);

    // Group by warehouse
    const warehouseStock = {};
    
    grns.forEach(grn => {
      if (!grn.warehouseId) {
        console.log(`⚠️ [DEBUG_STOCK] GRN ${grn.grnNo} has no warehouseId`);
        return;
      }
      
      const warehouseId = grn.warehouseId._id.toString();
      const warehouseName = grn.warehouseId.name;
      
      console.log(`🔍 [DEBUG_STOCK] Processing GRN ${grn.grnNo} for warehouse: ${warehouseName} (${warehouseId})`);
      
      if (!warehouseStock[warehouseId]) {
        warehouseStock[warehouseId] = {
          warehouseId: warehouseId,
          warehouseName: warehouseName,
          totalQty: 0,
          damagedQty: 0,
          suppliers: new Set(),
          weightedPriceSum: 0,
          totalAcceptedQty: 0,
          totalBillQty: 0,
          totalValue: 0,
          grns: []
        };
      }
      
      grn.items.forEach(item => {
        if (item.productId.toString() === productId) {
          console.log(`🔍 [DEBUG_STOCK] Processing item:`, {
            acceptedQuantity: item.acceptedQuantity,
            damageQuantity: item.damageQuantity,
            unitPrice: item.unitPrice,
            totalPrice: item.totalPrice,
            gst: item.gst
          });
          
          warehouseStock[warehouseId].totalQty += item.acceptedQuantity || 0;
          // REMOVED: warehouseStock[warehouseId].damagedQty += item.damageQuantity || 0;
          // Damaged quantity will be calculated from stock movements (source of truth)
          warehouseStock[warehouseId].totalAcceptedQty += item.acceptedQuantity || 0;
          warehouseStock[warehouseId].totalBillQty += item.companyBillQuantity || item.acceptedQuantity || 0;
          
          if (grn.supplierId) {
            warehouseStock[warehouseId].suppliers.add(grn.supplierId.name);
          }
          
          // Calculate weighted averages using supplier cost if available
          const costPerUnit = item.supplierCostPerUnit || item.unitPrice || 0;
          const billQty = item.companyBillQuantity || item.acceptedQuantity || 0;
          const itemValue = billQty * costPerUnit;
          warehouseStock[warehouseId].totalValue += itemValue;
          warehouseStock[warehouseId].weightedPriceSum += itemValue;
          
          warehouseStock[warehouseId].grns.push({
            grnNo: grn.grnNo,
            acceptedQuantity: item.acceptedQuantity,
            damageQuantity: item.damageQuantity,
            unitPrice: item.unitPrice,
            totalPrice: item.totalPrice
          });
        }
      });
    });

    // Calculate damaged quantity from stock movements for each warehouse
    for (const warehouseId of Object.keys(warehouseStock)) {
      const damagedQty = await calculateDamagedQuantity(req.dbConnection, product._id, warehouseId);
      warehouseStock[warehouseId].damagedQty = damagedQty;
    }

    // Calculate final values
    const finalWarehouses = Object.values(warehouseStock).map(warehouse => {
      const averageUnitPrice = (warehouse.totalBillQty || warehouse.totalAcceptedQty) > 0 ? warehouse.weightedPriceSum / (warehouse.totalBillQty || warehouse.totalAcceptedQty) : 0;
      const blockedQty = 0;
      // totalQty already reflects acceptedQuantity (damagedQty is excluded on GRN receipt)
      const netStock = warehouse.totalQty - blockedQty;

      return {
        warehouseId: warehouse.warehouseId,
        warehouseName: warehouse.warehouseName,
        totalQty: warehouse.totalQty,
        damagedQty: warehouse.damagedQty,
        blockedQty,
        netStock,
        averageUnitPrice,
        totalValue: warehouse.totalValue,
        suppliers: Array.from(warehouse.suppliers),
        grns: warehouse.grns
      };
    });
    
    res.json({
      success: true,
      data: {
        product: {
          productCode: product.productCode,
          itemName: product.itemName,
          HSNCode: product.HSNCode
        },
        warehouses: finalWarehouses,
        totalWarehouses: finalWarehouses.length
      }
    });
  } catch (error) {
    console.error('Debug stock calculation error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// Debug endpoint to check stock movements for a specific product-warehouse combination
export const debugStockMovements = async (req, res) => {
  try {
    const { StockMovement, GRN } = getModels(req.dbConnection);

    const { productId, warehouseId } = req.params;
    
    console.log(`🔍 [DEBUG_STOCK_MOVEMENTS] Checking movements for product: ${productId}, warehouse: ${warehouseId}`);
    
    // Get all movements for this product-warehouse combination
    const movements = await StockMovement.find({
      productId,
      warehouseId
    })
    .populate('productId', 'productCode itemName')
    .populate('warehouseId', 'name')
    .sort({ date: 1, createdAt: 1 });
    
    // Get current stock from service
    const currentStock = await StockMovementService.getCurrentStock(productId, warehouseId, req.dbConnection);
    
    // Get GRN data for this product-warehouse
    const grns = await GRN.find({
      'items.productId': productId,
      warehouseId
    })
    .populate('warehouseId', 'name')
    .populate('supplierId', 'name');
    
    let grnTotalQty = 0;
    grns.forEach(grn => {
      grn.items.forEach(item => {
        if (item.productId.toString() === productId) {
          grnTotalQty += item.acceptedQuantity || 0;
        }
      });
    });
    
    res.json({
      success: true,
      data: {
        productId,
        warehouseId,
        movements: movements.map(m => ({
          type: m.type,
          quantity: m.quantity,
          balance: m.balance,
          referenceNo: m.referenceNo,
          referenceType: m.referenceType,
          date: m.date,
          remarks: m.remarks
        })),
        currentStockFromMovements: currentStock,
        grnTotalQty,
        difference: currentStock - grnTotalQty,
        movementsCount: movements.length,
        grnsCount: grns.length
      }
    });
  } catch (error) {
    console.error('Debug stock movements error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// Debug endpoint to check warehouse data structure
export const debugWarehouses = async (req, res) => {
  try {
    const { Warehouse } = getModels(req.dbConnection);
    const warehouses = await Warehouse.find({}).select('name address');
    
    res.json({
      success: true,
      data: warehouses.map(wh => ({
        _id: wh._id,
        name: wh.name,
        address: wh.address,
        hasCity: !!wh.address?.city,
        hasState: !!wh.address?.state,
        city: wh.address?.city || 'No city',
        state: wh.address?.state || 'No state'
      }))
    });
  } catch (error) {
    console.error('Debug warehouses error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// Debug endpoint to check transfer data structure
export const debugTransfers = async (req, res) => {
  try {
    const { StockMovement } = getModels(req.dbConnection);

    const { limit = 2 } = req.query;
    
    const movements = await StockMovement.find({ referenceType: 'TRANSFER' })
      .populate('productId', 'productCode itemName HSNCode rateSlabs')
      .populate('warehouseId', 'name address')
      .sort({ date: -1 })
      .limit(parseInt(limit) * 2); // Get more to see grouping

    // Group by transfer ID
    const transfers = {};
    movements.forEach(movement => {
      if (!transfers[movement.referenceNo]) {
        transfers[movement.referenceNo] = {
          id: movement.referenceNo,
          stockId: movement.referenceNo,
          transferDate: movement.date,
          status: 'completed',
          items: [],
          totalItems: 0,
          fromWarehouse: null,
          toWarehouse: null
        };
      }

      if (movement.type === 'OUT') {
        transfers[movement.referenceNo].fromWarehouse = movement.warehouseId._id || movement.warehouseId;
      } else if (movement.type === 'IN') {
        transfers[movement.referenceNo].toWarehouse = movement.warehouseId._id || movement.warehouseId;
      }

      if (movement.type === 'OUT') {
        transfers[movement.referenceNo].totalItems += movement.quantity;
      }

      transfers[movement.referenceNo].items.push({
        productId: movement.productId,
        quantity: movement.quantity,
        type: movement.type,
        warehouse: movement.warehouseId
      });
    });

    const transferList = Object.values(transfers).slice(0, parseInt(limit));

    res.json({
      success: true,
      data: transferList,
      debug: {
        totalMovements: movements.length,
        totalTransfers: Object.keys(transfers).length,
        sampleMovement: movements[0] ? {
          _id: movements[0]._id,
          productId: movements[0].productId,
          warehouseId: movements[0].warehouseId,
          type: movements[0].type,
          quantity: movements[0].quantity,
          referenceNo: movements[0].referenceNo
        } : null
      }
    });
  } catch (error) {
    console.error('Debug transfers error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

export const getStockAlerts = async (req, res) => {
  try {
    const { Product, StockMovement, Warehouse } = getModels(req.dbConnection);
    const pageNum = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 10, 1), 100);

    const lowStockItems = await getLowStockSnapshot({ Product, StockMovement, Warehouse });
    const startIndex = (pageNum - 1) * limitNum;
    const paginatedData = lowStockItems.slice(startIndex, startIndex + limitNum);

    res.json({
      success: true,
      data: paginatedData,
      pagination: {
        currentPage: pageNum,
        totalPages: Math.ceil(lowStockItems.length / limitNum),
        totalRecords: lowStockItems.length,
        hasNextPage: startIndex + limitNum < lowStockItems.length,
        hasPrevPage: pageNum > 1,
        limit: limitNum
      }
    });
  } catch (error) {
    console.error('Get stock alerts error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};


// @desc    Get canonical inventory aging and risk snapshot
// @route   GET /api/stock/risk/summary
// @access  Private
export const getInventoryRiskSummary = async (req, res) => {
  try {
    const { Product, StockMovement, GRN } = getModels(req.dbConnection);
    const asOfDate = req.query.asOfDate ? new Date(req.query.asOfDate) : new Date();
    if (Number.isNaN(asOfDate.getTime())) {
      return res.status(400).json({ success: false, message: 'Invalid asOfDate' });
    }
    asOfDate.setHours(23, 59, 59, 999);

    const nonMovingDays = Math.min(
      Math.max(Number.parseInt(req.query.nonMovingDays, 10) || 90, 1),
      3650
    );
    const deadStockDays = Math.min(
      Math.max(Number.parseInt(req.query.deadStockDays, 10) || 180, nonMovingDays + 1),
      7300
    );
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 8, 1), 25);

    const data = await getInventoryRiskSnapshot({
      Product,
      StockMovement,
      GRN,
      asOfDate,
      nonMovingDays,
      deadStockDays,
      limit
    });

    return res.json({ success: true, data });
  } catch (error) {
    console.error('Get inventory risk summary error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// Lightweight live stock lookup for a specific list of product IDs (5-15ms)
export const getStockByProducts = async (req, res) => {
  try {
    const { StockMovement, Warehouse } = getModels(req.dbConnection);
    const rawIds = Array.isArray(req.body?.productIds) ? req.body.productIds : [];
    const validIds = [...new Set(
      rawIds
        .map((id) => String(id || '').trim())
        .filter((id) => mongoose.isValidObjectId(id))
    )].slice(0, 500);

    if (validIds.length === 0) {
      return res.json({ success: true, productIds: [], data: [] });
    }

    const objectIds = validIds.map((id) => new mongoose.Types.ObjectId(id));
    const stockRows = await StockMovement.aggregate([
      { $match: { productId: { $in: objectIds } } },
      {
        $group: {
          _id: { productId: '$productId', warehouseId: '$warehouseId' },
          netStock: {
            $sum: {
              $cond: [
                { $eq: ['$type', 'IN'] },
                '$quantity',
                { $multiply: ['$quantity', -1] }
              ]
            }
          }
        }
      },
      {
        $lookup: {
          from: Warehouse.collection.name,
          localField: '_id.warehouseId',
          foreignField: '_id',
          as: 'warehouseInfo'
        }
      },
      {
        $project: {
          _id: 0,
          productId: '$_id.productId',
          warehouseId: '$_id.warehouseId',
          warehouseName: { $ifNull: [{ $first: '$warehouseInfo.name' }, 'Unknown Warehouse'] },
          warehouse: { $ifNull: [{ $first: '$warehouseInfo.name' }, 'Unknown Warehouse'] },
          netStock: 1
        }
      }
    ]);

    return res.json({
      success: true,
      productIds: validIds,
      data: stockRows
    });
  } catch (error) {
    console.error('Get stock by products error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// Real-time Server-Sent Events (SSE) stream for live stock updates
export const streamStockUpdates = (req, res) => {
  const dbName = req.dbConnection?.name;
  if (!dbName) {
    return res.status(400).json({ success: false, message: 'Database connection required' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, dbName })}\n\n`);

  const unsubscribe = subscribeStockUpdates(dbName, (payload) => {
    try {
      res.write(`event: stock-updated\ndata: ${JSON.stringify({
        productIds: payload.productIds,
        timestamp: payload.timestamp
      })}\n\n`);
    } catch {
      // Connection already closed
    }
  });

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      // Connection already closed
    }
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
    res.end();
  });
};