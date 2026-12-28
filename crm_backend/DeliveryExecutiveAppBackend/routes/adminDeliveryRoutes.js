import express from 'express';
const router = express.Router();
import {
  getPendingReschedules,
  approveReschedule,
  rejectReschedule,
  getFailedDeliveries,
  reassignDelivery,
  editRescheduleDate
} from '../controllers/adminDeliveryController.js';
import { protect } from '../../middleware/authMiddleware.js';
import { attachDeModels } from '../middleware/deCompanyMiddleware.js';

const requireDeAdmin = (req, res, next) => {
  const role = req.user?.role;
  if (!role || role === 'delivery_executive' || role === 'sales_executive') {
    return res.status(403).json({ success: false, message: 'Admin access required' });
  }
  next();
};

// Admin routes for delivery management
router.get('/pending-reschedules', protect, requireDeAdmin, attachDeModels, getPendingReschedules);
router.post('/assignment/:assignmentId/approve-reschedule', protect, requireDeAdmin, attachDeModels, approveReschedule);
router.post('/assignment/:assignmentId/reject-reschedule', protect, requireDeAdmin, attachDeModels, rejectReschedule);
router.put('/assignment/:assignmentId/edit-reschedule-date', protect, requireDeAdmin, attachDeModels, editRescheduleDate);
router.get('/failed-deliveries', protect, requireDeAdmin, attachDeModels, getFailedDeliveries);
router.post('/assignment/:assignmentId/reassign', protect, requireDeAdmin, attachDeModels, reassignDelivery);

export default router;
