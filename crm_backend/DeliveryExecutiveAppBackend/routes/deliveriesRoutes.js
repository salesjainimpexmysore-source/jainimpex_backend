import express from 'express';
const router = express.Router();
import { getMyAssignments } from '../controllers/assignmentController.js';
import { startDelivery, downloadDeliveryInvoicePDF } from '../controllers/deliveryExecutionController.js';
import { protect } from '../middleware/protect.js';
import { attachDeModels } from '../middleware/deCompanyMiddleware.js';

// Mobile app route - /deliveries/today
router.get('/today', protect, attachDeModels, (req, res, next) => {
  // Local IST date (YYYY-MM-DD) so midnight-5:29am IST doesn't shift to yesterday
  req.query.date = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  return getMyAssignments(req, res, next);
});

// Start delivery (marks in_transit)
router.post('/:id/start', protect, attachDeModels, startDelivery);

// Download linked Tax Invoice PDF (same Web CRM format)
router.get('/:deliveryId/invoice/pdf', protect, attachDeModels, downloadDeliveryInvoicePDF);

export default router;




