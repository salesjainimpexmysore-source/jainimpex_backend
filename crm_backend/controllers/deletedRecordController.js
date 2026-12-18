import {
  getDeletedRecordModel,
  restoreArchivedRecord,
} from "../utils/safeDeleteService.js";
import { scheduleDealerPricingDiscountRefresh } from "../utils/dealerPricingSync.js";

const isSuperAdminUser = (user) => {
  const role = String(user?.role || "").toLowerCase().replace(/\s+/g, "_");
  return role === "super_admin";
};

export const getDeletedRecords = async (req, res) => {
  try {
    if (!isSuperAdminUser(req.user)) {
      return res.status(403).json({
        success: false,
        message: "Only Super Admin can access the Recycle Bin",
      });
    }

    const DeletedRecord = getDeletedRecordModel(req.dbConnection);
    const { entityType, status = "deleted", search = "", page = 1, limit = 50 } = req.query;

    const filter = {};
    if (status && status !== "all") filter.status = status;
    if (entityType && entityType !== "all") filter.entityType = entityType;
    if (search && search.trim()) {
      const regex = new RegExp(search.trim(), "i");
      filter.$or = [{ label: regex }, { code: regex }, { entityType: regex }, { deletedByName: regex }];
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));

    const [items, totalItems] = await Promise.all([
      DeletedRecord.find(filter)
        .sort({ deletedAt: -1 })
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum)
        .lean(),
      DeletedRecord.countDocuments(filter),
    ]);

    res.json({
      success: true,
      data: items,
      pagination: {
        currentPage: pageNum,
        totalPages: Math.max(1, Math.ceil(totalItems / limitNum)),
        totalItems,
      },
    });
  } catch (error) {
    console.error("Get deleted records error:", error);
    res.status(500).json({
      success: false,
      message: error.message || "Failed to load deleted records",
    });
  }
};

export const restoreDeletedRecord = async (req, res) => {
  try {
    if (!isSuperAdminUser(req.user)) {
      return res.status(403).json({
        success: false,
        message: "Only Super Admin can restore deleted records",
      });
    }

    const { record, restoredRelatedCount } = await restoreArchivedRecord({
      dbConnection: req.dbConnection,
      recordId: req.params.id,
      user: req.user,
    });

    if (
      record.entityType === "DiscountMapping" ||
      record.entityType === "PurchaseDiscountMapping"
    ) {
      scheduleDealerPricingDiscountRefresh(req.dbConnection);
    }

    res.json({
      success: true,
      message: `Restored "${record.label}" successfully${
        restoredRelatedCount > 0 ? ` (with ${restoredRelatedCount} linked item(s))` : ""
      }`,
      data: record,
    });
  } catch (error) {
    console.error("Restore deleted record error:", error);
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to restore record",
    });
  }
};

export const permanentlyDeleteArchivedRecord = async (req, res) => {
  try {
    if (!isSuperAdminUser(req.user)) {
      return res.status(403).json({
        success: false,
        message: "Only Super Admin can permanently purge Recycle Bin records",
      });
    }

    const DeletedRecord = getDeletedRecordModel(req.dbConnection);
    const deleted = await DeletedRecord.findByIdAndDelete(req.params.id);
    if (!deleted) {
      return res.status(404).json({
        success: false,
        message: "Archived record not found",
      });
    }

    res.json({
      success: true,
      message: `Permanently removed "${deleted.label}" from Recycle Bin`,
    });
  } catch (error) {
    console.error("Permanent delete error:", error);
    res.status(500).json({
      success: false,
      message: error.message || "Failed to purge archived record",
    });
  }
};
