import express from "express";
import { protect } from "../middleware/authMiddleware.js";
import { attachCompanyDB } from "../middleware/companyMiddleware.js";
import {
  getDeletedRecords,
  restoreDeletedRecord,
  permanentlyDeleteArchivedRecord,
} from "../controllers/deletedRecordController.js";

const router = express.Router();

router.use(protect);
router.use(attachCompanyDB);

router.get("/", getDeletedRecords);
router.post("/:id/restore", restoreDeletedRecord);
router.delete("/:id", permanentlyDeleteArchivedRecord);

export default router;
