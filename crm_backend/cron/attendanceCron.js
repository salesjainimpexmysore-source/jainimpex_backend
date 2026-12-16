import cron from "node-cron";
import { attendanceSchema } from "../models/Attendance.js";
import { employeeSchema } from "../models/Employee.js";
import { leaveSchema } from "../models/Leave.js";
import {
  getCompanyConnection,
  getValidCompanies,
} from "../config/multiDatabase.js";

// Resolve company-scoped models from a database connection
const getModels = (dbConnection) => {
  return {
    Attendance:
      dbConnection.models.Attendance ||
      dbConnection.model("Attendance", attendanceSchema),
    Employee:
      dbConnection.models.Employee ||
      dbConnection.model("Employee", employeeSchema),
    Leave:
      dbConnection.models.Leave || dbConnection.model("Leave", leaveSchema),
  };
};

// Mark absent for employees of a single company who didn't punch in today
const markAbsentForCompany = async (company) => {
  try {
    const dbConnection = getCompanyConnection(company);
    const { Attendance, Employee, Leave } = getModels(dbConnection);

    // IST midnight for today (server is UTC; IST = UTC+5:30)
    const now = new Date();
    const istMs = now.getTime() + 5.5 * 60 * 60 * 1000;
    const istDate = new Date(istMs);
    istDate.setUTCHours(0, 0, 0, 0);
    const today = new Date(istDate.getTime() - 5.5 * 60 * 60 * 1000);

    const todayDow = new Date(istMs).getUTCDay(); // day-of-week in IST
    const DAY_INDEX = {
      Sunday: 0, Monday: 1, Tuesday: 2, Wednesday: 3,
      Thursday: 4, Friday: 5, Saturday: 6,
    };

    const activeEmployees = await Employee.find({ status: "Active" }).select(
      "_id weeklyOff"
    );
    // Present = anyone with a punch today (web sets punchIn.time; biometric sets sessions)
    const presentEmployees = await Attendance.find({
      date: today,
      $or: [
        { "punchIn.time": { $exists: true } },
        { "sessions.0": { $exists: true } },
      ],
    }).select("employee");

    const presentEmployeeIds = presentEmployees.map((att) =>
      att.employee.toString()
    );

    // Employees who didn't punch in today AND are not on their weekly off
    const absentEmployees = activeEmployees.filter((emp) => {
      if (presentEmployeeIds.includes(emp._id.toString())) return false;
      const getOffDays = (weeklyOff) => {
        if (!weeklyOff) return [];
        const days = Array.isArray(weeklyOff) ? weeklyOff : [weeklyOff];
        return days.map(d => DAY_INDEX[d]).filter(d => d !== undefined);
      };
      const offDays = getOffDays(emp.weeklyOff);
      return !offDays.includes(todayDow); // skip weekly-off (paid, not absent)
    });

    // Approved leaves covering today
    const approvedLeaves = await Leave.find({
      startDate: { $lte: today },
      endDate: { $gte: today },
      status: "Approved",
    }).populate("employee");

    const leaveEmployeeIds = approvedLeaves
      .filter((leave) => leave.employee)
      .map((leave) => leave.employee._id.toString());

    for (const employee of absentEmployees) {
      const isOnLeave = leaveEmployeeIds.includes(employee._id.toString());

      await Attendance.findOneAndUpdate(
        { employee: employee._id, date: today },
        {
          employee: employee._id,
          date: today,
          status: isOnLeave ? "Leave" : "Absent",
          leaveType: isOnLeave
            ? approvedLeaves.find(
                (leave) =>
                  leave.employee &&
                  leave.employee._id.toString() === employee._id.toString()
              )?.leaveType
            : null,
          reason: isOnLeave ? "Approved leave" : "Not punched in",
        },
        { upsert: true, new: true }
      );
    }

    console.log(
      `[${company}] Auto-marked absent for ${absentEmployees.length} employees`
    );
  } catch (error) {
    console.error(`[${company}] Auto mark absent error:`, error.message);
  }
};

// Run every day at 11:59 PM IST to mark absent across all companies
cron.schedule("59 23 * * *", async () => {
  const companies = getValidCompanies();
  for (const company of companies) {
    await markAbsentForCompany(company);
  }
}, { timezone: "Asia/Kolkata" });
