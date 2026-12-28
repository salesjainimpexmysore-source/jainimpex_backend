import cron from 'node-cron';
import fs from 'fs';
import path from 'path';
import { getCompanyConnection } from '../config/multiDatabase.js';
import { attendanceSchema as seAttendanceSchema } from '../SalesExecutiveAppBackend/models/Attendance.js';
import {
  deleteFromCloudinaryBatch,
  extractCloudinaryPublicId,
} from '../utils/mediaStorage.js';

const ATTENDANCE_MASTER_COMPANY = 'jain-impex';
const RETENTION_DAYS = 60;

export const cleanupOldSelfies = async () => {
  try {
    const conn = getCompanyConnection(ATTENDANCE_MASTER_COMPANY);
    if (!conn) return;

    const SEAttendance =
      conn.models.SEAttendance || conn.model('SEAttendance', seAttendanceSchema);

    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - RETENTION_DAYS);

    const oldRecords = await SEAttendance.find({
      date: { $lt: cutoffDate },
      $or: [
        { checkInSelfie: { $nin: ['', null] } },
        { checkOutSelfie: { $nin: ['', null] } },
      ],
    })
      .select('_id checkInSelfie checkOutSelfie')
      .lean();

    if (oldRecords.length === 0) {
      return;
    }

    const cloudinaryPublicIds = [];
    const localPathsToDelete = [];

    for (const rec of oldRecords) {
      for (const selfieUrl of [rec.checkInSelfie, rec.checkOutSelfie]) {
        if (!selfieUrl) continue;
        const publicId = extractCloudinaryPublicId(selfieUrl);
        if (publicId) {
          cloudinaryPublicIds.push(publicId);
        } else if (selfieUrl.startsWith('/uploads/')) {
          localPathsToDelete.push(path.join(process.cwd(), selfieUrl));
        }
      }
    }

    let cloudDeleted = 0;
    if (cloudinaryPublicIds.length > 0) {
      const res = await deleteFromCloudinaryBatch(cloudinaryPublicIds);
      cloudDeleted = res.deleted || 0;
    }

    let localDeleted = 0;
    for (const filePath of localPathsToDelete) {
      try {
        if (fs.existsSync(filePath)) {
          await fs.promises.unlink(filePath);
          localDeleted++;
        }
      } catch {
        // Ignore missing/locked local file
      }
    }

    const ids = oldRecords.map((r) => r._id);
    await SEAttendance.updateMany(
      { _id: { $in: ids } },
      { $set: { checkInSelfie: '', checkOutSelfie: '' } }
    );

    console.log(
      `🧹 [SelfieCleanup] Cleared ${ids.length} attendance selfie record(s) older than ${RETENTION_DAYS} days (Cloudinary: ${cloudDeleted}, Local: ${localDeleted})`
    );
  } catch (error) {
    console.error('❌ [SelfieCleanup] Failed:', error.message);
  }
};

export const startSelfieCleanupCron = () => {
  // Run daily at 2:30 AM IST
  cron.schedule('30 2 * * *', cleanupOldSelfies, {
    timezone: 'Asia/Kolkata',
  });
  console.log('🕒 SE Selfie 60-day auto-cleanup cron scheduled (2:30 AM IST daily)');
};
