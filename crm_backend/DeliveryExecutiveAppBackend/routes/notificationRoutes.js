import express from 'express';
const router = express.Router();
import {
  getNotifications,
  getUnreadCount,
  markAsRead,
  markAllAsRead,
  deleteNotification,
  createNotification
} from '../controllers/notificationController.js';
import { protect } from '../middleware/protect.js';
import { protect as protectAdmin } from '../../middleware/authMiddleware.js';
import { attachDeModels } from '../middleware/deCompanyMiddleware.js';

// All routes require authentication + company DB models
router.get('/', protect, attachDeModels, getNotifications);
router.get('/unread-count', protect, attachDeModels, getUnreadCount);
router.put('/:notificationId/read', protect, attachDeModels, markAsRead);
router.put('/mark-all-read', protect, attachDeModels, markAllAsRead);
router.delete('/:notificationId', protect, attachDeModels, deleteNotification);

// Admin route for creating notifications
router.post('/create', protectAdmin, attachDeModels, createNotification);

export default router;
