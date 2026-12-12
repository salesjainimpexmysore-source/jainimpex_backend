import express from 'express';
import {
  getStock,
  getStockByProducts,
  streamStockUpdates,
  getStockHistory,
  getStockAlerts,
  getInventoryRiskSummary,
  migrateStockMovements,
  debugProductGRNs,
  createStockTransfer,
  getStockTransfers,
  getWarehouses,
  testStockSeparation,
  debugStockCalculation,
  testGRNStructure,
  debugStockMovements,
  debugWarehouses,
  debugTransfers,
  recalculateStockBalances
} from '../controllers/stockController.js';
import { protect, requireRole } from '../middleware/authMiddleware.js';
import { attachCompanyDB } from '../middleware/companyMiddleware.js';
import { logActivity } from '../middleware/activityLogMiddleware.js';

const router = express.Router();

router.use(protect);
router.use(attachCompanyDB);

// Admin-only diagnostic and migration endpoints
router.post('/migrate-test', requireRole(['super_admin']), migrateStockMovements);
router.get('/test-separation', requireRole(['super_admin']), testStockSeparation);
router.get('/debug-calculation/:productId', requireRole(['super_admin']), debugStockCalculation);
router.get('/test-grn-structure', requireRole(['super_admin']), testGRNStructure);
router.get('/debug-warehouses', requireRole(['super_admin']), debugWarehouses);
router.get('/debug-transfers', requireRole(['super_admin']), debugTransfers);
router.post('/recalculate-balances-test', requireRole(['super_admin']), recalculateStockBalances);

router.get('/', logActivity("Stock Management", "Viewed stock list", "READ"), getStock);
router.get('/stream', streamStockUpdates);
router.post('/by-products', getStockByProducts);
router.get('/alerts', logActivity("Stock Management", "Viewed stock alerts", "READ"), getStockAlerts);
router.get('/risk/summary', logActivity("Stock Management", "Viewed inventory risk summary", "READ"), getInventoryRiskSummary);
router.get('/warehouses', logActivity("Stock Management", "Viewed warehouses", "READ"), getWarehouses);
router.get('/transfers', logActivity("Stock Management", "Viewed stock transfers", "READ"), getStockTransfers);
router.get('/:productId/history', logActivity("Stock Management", "Viewed stock history", "READ"), getStockHistory);
router.get('/:productId/debug', requireRole(['super_admin']), debugProductGRNs);
router.get('/debug-movements/:productId/:warehouseId', requireRole(['super_admin']), debugStockMovements);
router.post('/transfer', logActivity("Stock Management", "Created stock transfer", "CREATE"), createStockTransfer);
router.post('/migrate', requireRole(['super_admin']), logActivity("Stock Management", "Migrated stock movements", "CREATE"), migrateStockMovements);
router.post('/recalculate-balances', requireRole(['super_admin']), logActivity("Stock Management", "Recalculated stock balances", "UPDATE"), recalculateStockBalances);

export default router;