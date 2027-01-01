import admin from 'firebase-admin';
import { getCompanyConnection } from '../../config/multiDatabase.js';
import { userSchema } from '../../models/User.js';
import { employeeSchema } from '../../models/Employee.js';
import { attendanceSchema as hrmsAttendanceSchema } from '../../models/Attendance.js';
import { deAttendanceSchema } from '../models/DEAttendance.js';

const ATTENDANCE_MASTER_COMPANY = 'jain-impex';
const ALL_COMPANIES = ['jain-impex', 'ridhi', 'shree-jain-impex'];
const RTDB_URL = 'https://jain-impex-default-rtdb.asia-southeast1.firebasedatabase.app';

const getMasterConnectionAndModel = () => {
  const conn = getCompanyConnection(ATTENDANCE_MASTER_COMPANY);
  const DEAttendance = conn.models.DEAttendance || conn.model('DEAttendance', deAttendanceSchema);
  return { conn, DEAttendance };
};

const getMasterUserId = async (req) => {
  if (req.user?.company === ATTENDANCE_MASTER_COMPANY || req.company === ATTENDANCE_MASTER_COMPANY) {
    return req.user._id;
  }
  const masterConn = getCompanyConnection(ATTENDANCE_MASTER_COMPANY);
  const MasterUser = masterConn.models.User || masterConn.model('User', userSchema);
  const phone = req.user?.phone;
  if (!phone) return req.user._id;

  const masterUser = await MasterUser.findOne({
    phone,
    role: 'delivery_executive',
    status: 'Active',
  })
    .select('_id')
    .lean();

  return masterUser ? masterUser._id : req.user._id;
};

const getTodayStart = () => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
};

const markDEOfflineInFirebase = async (userId) => {
  try {
    const db = admin.app().database(RTDB_URL);
    for (const company of ALL_COMPANIES) {
      await db.ref(`/tracking/${company}/${userId}`).update({
        status: 'offline',
        lastUpdated: admin.database.ServerValue.TIMESTAMP,
      });
    }
  } catch (e) {
    console.error('Failed to mark DE offline in Firebase:', e.message);
  }
};

// @desc    Check-in with GPS location only (no selfie)
// @route   POST /api/de/attendance/check-in
// @access  Private (Delivery Executive)
export const checkIn = async (req, res) => {
  try {
    const { latitude, longitude, address } = req.body;
    const lat = parseFloat(latitude);
    const lng = parseFloat(longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return res.status(400).json({
        success: false,
        message: 'Valid GPS latitude and longitude are required to punch in',
      });
    }

    const userId = await getMasterUserId(req);
    const { DEAttendance } = getMasterConnectionAndModel();
    const today = getTodayStart();

    const existing = await DEAttendance.findOne({ user: userId, date: today });
    if (existing && existing.checkInTime) {
      return res.status(400).json({
        success: false,
        message: 'Already punched in today',
      });
    }

    const checkInTime = new Date();
    const lateThreshold = 9 * 60 + 30;
    const checkInMinutes = checkInTime.getHours() * 60 + checkInTime.getMinutes();

    const attendanceData = {
      user: userId,
      date: today,
      checkInTime,
      checkInLocation: {
        type: 'Point',
        coordinates: [lng, lat],
        address: address || '',
      },
      status: checkInMinutes > lateThreshold ? 'late' : 'present',
    };

    const attendance = existing
      ? await DEAttendance.findByIdAndUpdate(existing._id, attendanceData, { new: true })
      : await DEAttendance.create(attendanceData);

    // Sync to HRMS Attendance (same pattern as SE)
    try {
      const masterConn = getCompanyConnection(ATTENDANCE_MASTER_COMPANY);
      const Employee = masterConn.models.Employee || masterConn.model('Employee', employeeSchema);
      const HRMSAttendance =
        masterConn.models.Attendance || masterConn.model('Attendance', hrmsAttendanceSchema);
      const linkedEmp = await Employee.findOne({ linkedUserId: userId, status: 'Active' })
        .select('_id')
        .lean();
      if (linkedEmp) {
        const istMid = (d) => {
          const ms = new Date(d).getTime() + 5.5 * 3600000;
          const ist = new Date(ms);
          ist.setUTCHours(0, 0, 0, 0);
          return new Date(ist.getTime() - 5.5 * 3600000);
        };
        const dayStart = istMid(checkInTime);
        let hrmsAtt = await HRMSAttendance.findOne({ employee: linkedEmp._id, date: dayStart });
        if (!hrmsAtt) {
          hrmsAtt = new HRMSAttendance({ employee: linkedEmp._id, date: dayStart, sessions: [] });
        }
        const sessions = hrmsAtt.sessions || [];
        const hasOpenApp = sessions.some(
          (s) => ['app', 'delivery_executive_app'].includes(s.in?.source) && !s.out?.time
        );
        if (!hasOpenApp) {
          sessions.push({
            in: {
              time: checkInTime,
              location: address || 'Field',
              source: 'delivery_executive_app',
            },
          });
          hrmsAtt.sessions = sessions;
          hrmsAtt.markModified('sessions');
          await hrmsAtt.save();
        }
      }
    } catch (syncErr) {
      console.error('DE→HRMS attendance sync (check-in) failed:', syncErr.message);
    }

    res.status(200).json({
      success: true,
      message: 'Punched in successfully',
      attendance,
    });
  } catch (error) {
    console.error('DE Check-in error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to punch in',
      error: error.message,
    });
  }
};

// @desc    Check-out with GPS location only (no selfie)
// @route   POST /api/de/attendance/check-out
// @access  Private (Delivery Executive)
export const checkOut = async (req, res) => {
  try {
    const { latitude, longitude, address } = req.body;
    const lat = parseFloat(latitude) || 0;
    const lng = parseFloat(longitude) || 0;

    const userId = await getMasterUserId(req);
    const { DEAttendance } = getMasterConnectionAndModel();
    const today = getTodayStart();

    const attendance = await DEAttendance.findOne({ user: userId, date: today });
    if (!attendance || !attendance.checkInTime) {
      return res.status(404).json({
        success: false,
        message: 'No punch-in found for today',
      });
    }

    if (attendance.checkOutTime) {
      return res.status(400).json({
        success: false,
        message: 'Already punched out today',
      });
    }

    attendance.checkOutTime = new Date();
    attendance.checkOutLocation = {
      type: 'Point',
      coordinates: [lng, lat],
      address: address || '',
    };
    await attendance.save();

    // Sync to HRMS Attendance
    try {
      const masterConn = getCompanyConnection(ATTENDANCE_MASTER_COMPANY);
      const Employee = masterConn.models.Employee || masterConn.model('Employee', employeeSchema);
      const HRMSAttendance =
        masterConn.models.Attendance || masterConn.model('Attendance', hrmsAttendanceSchema);
      const linkedEmp = await Employee.findOne({ linkedUserId: userId, status: 'Active' })
        .select('_id')
        .lean();
      if (linkedEmp) {
        const istMid = (d) => {
          const ms = new Date(d).getTime() + 5.5 * 3600000;
          const ist = new Date(ms);
          ist.setUTCHours(0, 0, 0, 0);
          return new Date(ist.getTime() - 5.5 * 3600000);
        };
        const dayStart = istMid(new Date());
        const hrmsAtt = await HRMSAttendance.findOne({ employee: linkedEmp._id, date: dayStart });
        if (hrmsAtt) {
          const sessions = hrmsAtt.sessions || [];
          const openIdx = sessions.findIndex(
            (s) => ['app', 'delivery_executive_app'].includes(s.in?.source) && !s.out?.time
          );
          if (openIdx >= 0) {
            sessions[openIdx].out = {
              time: attendance.checkOutTime,
              location: address || 'Field',
              source: 'delivery_executive_app',
            };
            hrmsAtt.sessions = sessions;
            hrmsAtt.markModified('sessions');
            await hrmsAtt.save();
          }
        }
      }
    } catch (syncErr) {
      console.error('DE→HRMS attendance sync (check-out) failed:', syncErr.message);
    }

    await markDEOfflineInFirebase(userId.toString());
    if (req.user?._id && req.user._id.toString() !== userId.toString()) {
      await markDEOfflineInFirebase(req.user._id.toString());
    }

    res.status(200).json({
      success: true,
      message: 'Punched out successfully',
      attendance,
      trackingStopped: true,
    });
  } catch (error) {
    console.error('DE Check-out error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to punch out',
      error: error.message,
    });
  }
};

// @desc    Get today's attendance status
// @route   GET /api/de/attendance/today
// @access  Private (Delivery Executive)
export const getTodayStatus = async (req, res) => {
  try {
    const userId = await getMasterUserId(req);
    const { DEAttendance } = getMasterConnectionAndModel();
    const today = getTodayStart();

    const attendance = await DEAttendance.findOne({ user: userId, date: today }).lean();
    res.status(200).json({
      success: true,
      checkedIn: Boolean(attendance?.checkInTime),
      checkedOut: Boolean(attendance?.checkOutTime),
      attendance: attendance || null,
    });
  } catch (error) {
    console.error('DE Get today status error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get attendance status',
      error: error.message,
    });
  }
};

// @desc    Get attendance history
// @route   GET /api/de/attendance/history
// @access  Private (Delivery Executive)
export const getHistory = async (req, res) => {
  try {
    const userId = await getMasterUserId(req);
    const { DEAttendance } = getMasterConnectionAndModel();
    const limit = Math.min(parseInt(req.query.limit || '30', 10), 90);

    const history = await DEAttendance.find({ user: userId })
      .sort({ date: -1 })
      .limit(limit)
      .lean();

    res.status(200).json({
      success: true,
      history,
    });
  } catch (error) {
    console.error('DE Get history error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get attendance history',
      error: error.message,
    });
  }
};

// @desc    Get all DE attendance records (Admin/Web view)
// @route   GET /api/de/attendance/all
// @access  Private (Admin)
export const getAllAttendance = async (req, res) => {
  try {
    const { date, userId, startDate, endDate, page = 1, limit = 100 } = req.query;
    const { DEAttendance } = getMasterConnectionAndModel();

    const masterConn = getCompanyConnection(ATTENDANCE_MASTER_COMPANY);
    const MasterUser = masterConn.models.User || masterConn.model('User', userSchema);

    const query = {};

    if (date) {
      const targetDate = new Date(date);
      const startOfDay = new Date(targetDate);
      startOfDay.setHours(0, 0, 0, 0);
      const endOfDay = new Date(targetDate);
      endOfDay.setHours(23, 59, 59, 999);
      query.date = { $gte: startOfDay, $lte: endOfDay };
    }

    if (startDate && endDate) {
      const start = new Date(startDate);
      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999);
      query.date = { $gte: start, $lte: end };
    }

    if (userId) query.user = userId;

    const skip = (parseInt(page, 10) - 1) * parseInt(limit, 10);

    const [attendances, total] = await Promise.all([
      DEAttendance.find(query)
        .sort({ date: -1, checkInTime: -1 })
        .skip(skip)
        .limit(parseInt(limit, 10))
        .lean(),
      DEAttendance.countDocuments(query),
    ]);

    const userIds = [...new Set(attendances.map((a) => a.user?.toString()).filter(Boolean))];
    const userMap = {};

    if (userIds.length > 0) {
      const users = await MasterUser.find({ _id: { $in: userIds } })
        .select('name phone email')
        .lean();
      users.forEach((u) => {
        userMap[u._id.toString()] = { ...u, company: ATTENDANCE_MASTER_COMPANY };
      });

      const missingIds = userIds.filter((id) => !userMap[id]);
      if (missingIds.length > 0) {
        for (const company of ['ridhi', 'shree-jain-impex']) {
          if (missingIds.length === 0) break;
          try {
            const conn = getCompanyConnection(company);
            const CompanyUser = conn.models.User || conn.model('User', userSchema);
            const found = await CompanyUser.find({ _id: { $in: missingIds } })
              .select('name phone email')
              .lean();
            found.forEach((u) => {
              userMap[u._id.toString()] = { ...u, company };
              const idx = missingIds.indexOf(u._id.toString());
              if (idx >= 0) missingIds.splice(idx, 1);
            });
          } catch {
            // Skip company on connection error
          }
        }
      }
    }

    const enriched = attendances
      .map((a) => {
        const u = userMap[a.user?.toString()] || null;
        return {
          ...a,
          user: u,
          company: a.company || u?.company || ATTENDANCE_MASTER_COMPANY,
        };
      })
      .filter((a) => a.user !== null);

    res.status(200).json({
      success: true,
      data: enriched,
      pagination: {
        currentPage: parseInt(page, 10),
        totalPages: Math.ceil(total / parseInt(limit, 10)),
        totalItems: total,
        itemsPerPage: parseInt(limit, 10),
      },
    });
  } catch (error) {
    console.error('Get all DE attendance error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get delivery attendance records',
      error: error.message,
    });
  }
};
