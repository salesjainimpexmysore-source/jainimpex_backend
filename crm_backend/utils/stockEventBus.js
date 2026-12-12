import { EventEmitter } from 'node:events';

const bus = new EventEmitter();
bus.setMaxListeners(500);

const getChannel = (dbName) => `stock:${dbName}`;

/**
 * Emit a live stock-updated notification for a specific tenant database.
 * Listeners (SSE streams) only receive the affected productIds — zero DB load.
 */
export const emitStockUpdate = (dbNameOrConnection, productIds = []) => {
  try {
    const dbName = typeof dbNameOrConnection === 'string'
      ? dbNameOrConnection
      : dbNameOrConnection?.name || dbNameOrConnection?.db?.databaseName;
    if (!dbName) return;

    const normalizedIds = [...new Set(
      (Array.isArray(productIds) ? productIds : [productIds])
        .filter(Boolean)
        .map((id) => String(id))
    )];

    if (normalizedIds.length === 0) return;

    bus.emit(getChannel(dbName), {
      dbName,
      productIds: normalizedIds,
      timestamp: Date.now()
    });
  } catch (err) {
    // Never fail a stock write because of a notification error
    console.error('emitStockUpdate error:', err.message);
  }
};

export const subscribeStockUpdates = (dbName, listener) => {
  if (!dbName || typeof listener !== 'function') return () => {};
  const channel = getChannel(dbName);
  bus.on(channel, listener);
  return () => {
    bus.off(channel, listener);
  };
};

export default { emitStockUpdate, subscribeStockUpdates };
