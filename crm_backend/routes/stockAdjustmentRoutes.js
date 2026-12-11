import express from 'express';
import {
  createStockAdjustment,
  approveStockAdjustment,
  rejectStockAdjustment,
  getStockAdjustments,
  getStockAdjustment,
  getProductStockAdjustments,
  getStockAdjustmentStats,
  deleteStockAdjustment
} from '../controllers/stockAdjustmentController.js';
import { protect, requireRole } from '../middleware/authMiddleware.js';
import { attachCompanyDB } from '../middleware/companyMiddleware.js';
import { logActivity } from '../middleware/activityLogMiddleware.js';

const router = express.Router();

// All routes are protected
router.use(protect);
router.use(attachCompanyDB);

router.post('/', logActivity("Manual Stock Adjustment", "Created stock adjustment", "CREATE"), createStockAdjustment);
router.patch('/:id/approve', requireRole(['super_admin']), logActivity("Manual Stock Adjustment", "Approved stock adjustment", "UPDATE"), approveStockAdjustment);
router.patch('/:id/reject', requireRole(['super_admin']), logActivity("Manual Stock Adjustment", "Rejected stock adjustment", "UPDATE"), rejectStockAdjustment);
router.get('/', logActivity("Manual Stock Adjustment", "Viewed stock adjustments list", "READ"), getStockAdjustments);
router.get('/stats', logActivity("Manual Stock Adjustment", "Viewed stock adjustment statistics", "READ"), getStockAdjustmentStats);
router.get('/product/:productId', logActivity("Manual Stock Adjustment", "Viewed product stock adjustments", "READ"), getProductStockAdjustments);
router.get('/:id', logActivity("Manual Stock Adjustment", "Viewed stock adjustment details", "READ"), getStockAdjustment);
router.delete('/:id', requireRole(['super_admin', 'admin']), logActivity("Manual Stock Adjustment", "Deleted stock adjustment", "DELETE"), deleteStockAdjustment);

export default router;