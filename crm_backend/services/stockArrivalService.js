import { salesOrderSchema } from '../models/SalesOrder.js';
import { warehouseSchema } from '../models/Warehouse.js';
import StockMovementService from './stockMovementService.js';

const getModels = (dbConnection) => {
  if (!dbConnection) {
    throw new Error('dbConnection is required for StockArrivalService');
  }
  return {
    SalesOrder: dbConnection.models.SalesOrder
      || dbConnection.model('SalesOrder', salesOrderSchema),
    Warehouse: dbConnection.models.Warehouse
      || dbConnection.model('Warehouse', warehouseSchema)
  };
};

const lineStockKey = (line, fallbackWarehouseId = null) => {
  const wh = line?.warehouse || fallbackWarehouseId;
  return line?.product && wh
    ? StockMovementService.stockKey(line.product, wh)
    : null;
};

// One in-flight refresh per database connection. WeakMap so a closed
// connection's entry is collectable.
const inFlightRefreshes = new WeakMap();

const summarizeOrder = (products) => {
  const totalProducts = products.length;
  const availableProducts = products.filter((line) => line.stockStatus === 'available').length;
  const partialProducts = products.filter((line) => line.stockStatus === 'partial').length;
  const waitingProducts = products.filter((line) => line.stockStatus === 'waiting').length;
  const overallStatus = totalProducts > 0 && availableProducts === totalProducts
    ? 'ready'
    : (availableProducts > 0 || partialProducts > 0 ? 'partial' : 'waiting');

  return {
    totalProducts,
    availableProducts,
    partialProducts,
    waitingProducts,
    overallStatus,
    lastChecked: new Date()
  };
};

class StockArrivalService {
  /**
   * Recalculate virtual stock allocation for every actionable Pending order.
   * Orders are processed FIFO and each unit is promised at most once. This is
   * advisory only: explicit confirmation rechecks stock and creates the actual
   * reservation movement.
   *
   * COALESCED: concurrent callers on the same connection share one run. The
   * save path schedules this in the background, and an auto-split save would
   * otherwise queue two identical full-queue scans back to back.
   */
  static async refreshAllPendingOrders(dbConnection, options = {}) {
    const inFlight = inFlightRefreshes.get(dbConnection);
    if (inFlight) return inFlight;

    const run = StockArrivalService.refreshAllPendingOrdersUncoalesced(dbConnection, options)
      .finally(() => { inFlightRefreshes.delete(dbConnection); });

    inFlightRefreshes.set(dbConnection, run);
    return run;
  }

  /**
   * Schedule a refresh to run AFTER the current response has been flushed.
   *
   * The sales-order save path called this inline, awaited, before responding —
   * and its cost scales with the pending-order backlog, so a save could exceed
   * the client's request timeout even though the order had already been saved.
   * Nothing in the create response depends on the result, so it is safe to run
   * afterwards.
   *
   * Tied to the response's `finish`/`close` event rather than `setImmediate`:
   * the handler continues doing awaits after the save, so a bare setImmediate
   * could still fire while the client is waiting, re-creating the contention
   * this exists to remove.
   *
   * Errors are swallowed — this is advisory reconciliation.
   */
  static schedulePendingRefresh(dbConnection, res = null) {
    if (!dbConnection) return;

    let scheduled = false;
    const run = () => {
      if (scheduled) return;
      scheduled = true;
      setImmediate(() => {
        StockArrivalService.refreshAllPendingOrders(dbConnection).catch((error) => {
          console.error('Background pending-order refresh failed (non-critical):', error.message);
        });
      });
    };

    if (res && typeof res.once === 'function') {
      res.once('finish', run);
      res.once('close', run);
      return;
    }
    run();
  }

  static async refreshAllPendingOrdersUncoalesced(dbConnection, { maxRetries = 3 } = {}) {
    const { SalesOrder, Warehouse } = getModels(dbConnection);
    const activeWarehouses = await Warehouse.find({ isActive: true }).select('_id isDefault').lean();
    const defaultWh = activeWarehouses.find((w) => w.isDefault)
      || (activeWarehouses.length === 1 ? activeWarehouses[0] : null);
    const fallbackWarehouseId = defaultWh?._id || null;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const orders = await SalesOrder.find({
        status: 'Pending',
        isExpired: { $ne: true }
      })
        .sort({ orderDate: 1, createdAt: 1, _id: 1 })
        .lean();

      if (orders.length === 0) {
        return { ordersChecked: 0, ordersUpdated: 0, ordersReady: 0, ordersPartial: 0 };
      }

      const keys = [...new Set(orders.flatMap((order) => (
        (order.products || []).map((line) => lineStockKey(line, fallbackWarehouseId)).filter(Boolean)
      )))];

      // One aggregation for every product/warehouse pair in the whole queue.
      // This used to be one `getCurrentStock` aggregation PER KEY, which made
      // the cost of saving a single order grow with the entire pending backlog.
      const balancesByKey = await StockMovementService.getCurrentStockBulk(
        keys.map((key) => {
          const [productId, warehouseId] = key.split(':');
          return { productId, warehouseId };
        }),
        dbConnection
      );
      const remainingByKey = new Map();
      for (const key of keys) {
        remainingByKey.set(key, Math.max(0, Number(balancesByKey.get(key) || 0)));
      }

      const operations = [];
      let ordersReady = 0;
      let ordersPartial = 0;

      for (const order of orders) {
        const now = new Date();
        const products = (order.products || []).map((line) => {
          const key = lineStockKey(line, fallbackWarehouseId);
          const requested = Math.max(0, Number(line.quantity || 0));
          const remaining = key ? Number(remainingByKey.get(key) || 0) : 0;
          const allocated = Math.min(remaining, requested);
          if (key) remainingByKey.set(key, Math.max(0, remaining - allocated));

          let stockStatus = 'waiting';
          if (requested > 0 && allocated >= requested) stockStatus = 'available';
          else if (allocated > 0) stockStatus = 'partial';

          return {
            ...line,
            stockStatus,
            availableQuantity: allocated,
            stockCheckedAt: now,
            stockArrivedAt: stockStatus === 'available'
              ? (line.stockArrivedAt || now)
              : line.stockArrivedAt
          };
        });

        const orderStockStatus = summarizeOrder(products);
        const wasReady = order.stockAvailable === true;
        const stockAvailable = order.isOutOfStock === true
          && orderStockStatus.overallStatus === 'ready';
        const stockAvailableNotifiedAt = stockAvailable && (!wasReady || !order.stockAvailableNotifiedAt)
          ? now
          : order.stockAvailableNotifiedAt;

        if (orderStockStatus.overallStatus === 'ready') ordersReady++;
        if (orderStockStatus.overallStatus === 'partial') ordersPartial++;

        operations.push({
          updateOne: {
            // updatedAt is the optimistic revision. If a Pending-order edit wins
            // after this snapshot, the stale products array is never written.
            filter: {
              _id: order._id,
              status: 'Pending',
              isExpired: { $ne: true },
              updatedAt: order.updatedAt || { $exists: false }
            },
            update: {
              $set: {
                products,
                orderStockStatus,
                stockAvailable,
                stockAvailableNotifiedAt,
                updatedAt: now
              }
            }
          }
        });
      }

      const result = operations.length > 0
        ? await SalesOrder.bulkWrite(operations, { ordered: true })
        : null;
      const matchedCount = result?.matchedCount ?? result?.nMatched ?? 0;

      if (matchedCount === operations.length) {
        return {
          ordersChecked: orders.length,
          ordersUpdated: result?.modifiedCount || 0,
          ordersReady,
          ordersPartial
        };
      }

      // A business edit or another queue refresh changed at least one order.
      // Rebuild the whole FIFO pool so later orders are not allocated from a
      // stale quantity/warehouse snapshot.
      if (attempt === maxRetries - 1) {
        const error = new Error('Pending Sales Orders changed while stock readiness was being refreshed. Retry the operation.');
        error.statusCode = 409;
        error.code = 'STOCK_QUEUE_REFRESH_CONFLICT';
        throw error;
      }
    }

    throw new Error('Stock readiness refresh exhausted unexpectedly');
  }

  static async refreshStockKeys(keys, dbConnection) {
    const normalizedKeys = [...new Set((keys || []).map((entry) => {
      if (typeof entry === 'string') return entry;
      return entry?.productId && entry?.warehouseId
        ? StockMovementService.stockKey(entry.productId, entry.warehouseId)
        : null;
    }).filter(Boolean))];

    const result = await this.refreshAllPendingOrders(dbConnection);
    return { ...result, stockKeys: normalizedKeys };
  }

  static async checkWaitingOrdersForStock(
    productId,
    warehouseId,
    arrivedQuantity = 0,
    dbConnection = null
  ) {
    console.log(`📦 [STOCK_ARRIVAL] Reallocating Pending orders for ${productId}:${warehouseId}`);
    const result = await this.refreshStockKeys([{ productId, warehouseId }], dbConnection);
    const currentStock = await StockMovementService.getCurrentStock(
      productId,
      warehouseId,
      dbConnection
    );
    return { ...result, currentStock, arrivedQuantity };
  }

  static async checkOrderStockStatus(orderId, dbConnection = null) {
    const { SalesOrder } = getModels(dbConnection);
    const existingOrder = await SalesOrder.findById(orderId)
      .select('status isExpired stockAvailable')
      .lean();
    if (!existingOrder) throw new Error('Order not found');
    if (existingOrder.isExpired || ['Delivered', 'Cancelled', 'Rejected', 'Expired'].includes(existingOrder.status)) {
      return {
        success: false,
        message: `Stock status is not actionable for ${existingOrder.status || 'closed'} orders`
      };
    }

    await this.refreshAllPendingOrders(dbConnection);
    const order = await SalesOrder.findById(orderId).lean();
    if (order.status !== 'Pending') {
      return {
        success: false,
        message: `Stock status allocation is only maintained for Pending orders`
      };
    }

    return {
      success: true,
      orderNumber: order.orderNumber,
      orderStockStatus: order.orderStockStatus,
      stockAvailable: order.stockAvailable === true,
      enteredReadyQueue: existingOrder.stockAvailable !== true && order.stockAvailable === true,
      products: (order.products || []).map((line) => ({
        productName: line.productName,
        productCode: line.productCode,
        quantity: line.quantity,
        availableQuantity: line.availableQuantity,
        stockStatus: line.stockStatus
      }))
    };
  }

  static async sendStockArrivalNotification(order) {
    const status = order.orderStockStatus?.overallStatus;
    const available = order.orderStockStatus?.availableProducts || 0;
    const total = order.orderStockStatus?.totalProducts || 0;
    const message = status === 'ready'
      ? `All products are now available for order ${order.orderNumber}. You can proceed with confirmation.`
      : `${available}/${total} products are now available for order ${order.orderNumber}.`;
    console.log(`📧 [NOTIFICATION] ${message}`);
    return { sent: true, message };
  }
}

export default StockArrivalService;
