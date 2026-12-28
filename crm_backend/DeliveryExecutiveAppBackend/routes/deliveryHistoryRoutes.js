import express from 'express';
const router = express.Router();
import {
  getDeliveryHistory,
  getDeliveryHistoryStats,
  getDeliveryById,
} from '../controllers/deliveryHistoryController.js';
import { protect } from '../middleware/protect.js';
import { protect as protectAdmin } from '../../middleware/authMiddleware.js';
import { attachDeModels } from '../middleware/deCompanyMiddleware.js';

// Admin/Web routes - must come before parameterized routes
router.get('/all', protectAdmin, attachDeModels, getDeliveryHistory);
router.get('/stats/all', protectAdmin, attachDeModels, getDeliveryHistoryStats);

// Mobile App routes (protected) - must come before parameterized routes
router.get('/history', protect, attachDeModels, getDeliveryHistory); // Mobile app uses /deliveries/history
router.get('/stats', protect, attachDeModels, getDeliveryHistoryStats);
router.get('/', protect, attachDeModels, getDeliveryHistory);

// Parameterized routes (must come last)
router.get('/:deliveryId', protect, attachDeModels, getDeliveryById);

export default router;

