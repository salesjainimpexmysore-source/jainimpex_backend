import StockMovementService from "../services/stockMovementService.js";

/**
 * Serializes ledger read-last-balance + save operations per company + party
 * so concurrent transactions for the same dealer or supplier cannot compute
 * the same runningBalance.
 */
export const withPartyLedgerLock = async (dbConnection, partyType, partyId, fn) => {
  if (!dbConnection || !partyId) {
    return await fn();
  }
  const lease = await StockMovementService.acquireStockLeases(dbConnection, [
    `LEDGER:${partyType}:${String(partyId)}`
  ]);
  try {
    return await fn();
  } finally {
    try {
      await StockMovementService.releaseStockLeases(dbConnection, lease);
    } catch (_) {}
  }
};
