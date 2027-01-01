import express from 'express';
import { protect, isDeliveryExecutive } from '../middleware/protect.js';
import { protect as protectAdmin } from '../../middleware/authMiddleware.js';
import {
  checkIn,
  checkOut,
  getTodayStatus,
  getHistory,
  getAllAttendance,
} from '../controllers/attendanceController.js';

const router = express.Router();

const requireDeAdmin = (req, res, next) => {
  const role = req.user?.role;
  if (!role || role === 'delivery_executive' || role === 'sales_executive') {
    return res.status(403).json({ success: false, message: 'Admin access required' });
  }
  next();
};

// Admin/Web route
router.get('/all', protectAdmin, requireDeAdmin, getAllAttendance);

// Mobile DE routes
router.use(protect, isDeliveryExecutive);

router.post('/check-in', checkIn);
router.post('/check-out', checkOut);
router.get('/today', getTodayStatus);
router.get('/history', getHistory);

export default router;
