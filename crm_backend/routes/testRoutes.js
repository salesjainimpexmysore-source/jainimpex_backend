import express from 'express';
import { migrateStockMovements, forceCreateStockMovements } from '../controllers/stockController.js';
import { protect, requireRole } from '../middleware/authMiddleware.js';
import { attachCompanyDB } from '../middleware/companyMiddleware.js';

const router = express.Router();

router.use(protect);
router.use(attachCompanyDB);
router.use(requireRole(['super_admin']));

router.post('/migrate-test', migrateStockMovements);
router.post('/force-migrate', forceCreateStockMovements);

export default router;
