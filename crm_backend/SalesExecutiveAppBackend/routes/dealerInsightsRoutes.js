import express from 'express';
import * as dealerInsightsController from '../controllers/dealerInsightsController.js';
import protect from '../middleware/protect.js';
import protectAdmin from '../middleware/protectAdmin.js';

const router = express.Router();

// Routes (accessible by both Sales Executives and Admin/HR CRM)
router.get('/invoice/:invoiceId/pdf', protectAdmin, dealerInsightsController.downloadDealerInvoicePDF);
router.get('/:dealerId/invoices',    protectAdmin, dealerInsightsController.getDealerInvoices);
router.get('/:dealerId/ledger/pdf',  protectAdmin, dealerInsightsController.downloadDealerLedgerPDF);
router.get('/:dealerId',             protectAdmin, dealerInsightsController.getDealerInsights);
router.get('/:dealerId/profile',     protectAdmin, dealerInsightsController.getDealerProfile);
router.get('/:dealerId/outstanding', protectAdmin, dealerInsightsController.getOutstandingSummary);
router.get('/:dealerId/ageing',      protectAdmin, dealerInsightsController.getAgeingAnalysis);

// Admin routes (Web CRM) - for future use
// router.post('/scheme', protectAdmin, dealerInsightsController.createScheme);
// router.post('/recommendation', protectAdmin, dealerInsightsController.addRecommendation);

export default router;
