/*
  Employee routes

  Endpoints mounted at: /api/employee

  Routes:
  - POST /login               -> loginEmployee
  - GET  /tasks               -> listTasksForEmployee (protected)
  - PATCH /tasks/:id          -> updateTaskByEmployee (protected)
  - Attendance & Leave routes (protected)

  Notes:
  - Protected routes require a valid employee JWT (use protectEmployee middleware).
*/
const express = require("express");
const router = express.Router();
const {
  loginEmployee,
  listTasksForEmployee,
  updateTaskByEmployee,
  postMessageToTaskAsEmployee,
  uploadAttachmentAndPostMessageAsEmployee,
} = require("../controllers/employeeController");
const {
  checkIn,
  checkInUpload,
  checkOut,
  getToday,
  getCalendar,
  submitCorrection,
  getCorrections,
  getLeaves,
  applyLeave,
  getPolicy,
} = require("../controllers/attendanceController");
const { subscribe } = require("../controllers/notificationController");
const {
  employeeChangePassword,
  getEmployeeProfile,
  updateEmployeeProfile,
  upload: profileUpload,
} = require("../controllers/profileController");
const { employeeBatchLocations } = require("../controllers/locationController");
const workModeRequests = require("../controllers/workModeRequestController");
const staffReset = require("../controllers/staffPasswordResetController");
const { protectEmployee } = require("../middleware/authEmployee");

router.post("/login", loginEmployee);

// Forgot / reset password — PUBLIC by definition (the caller has no session).
// Kept next to /login so the unauthenticated surface stays obvious.
// `forgot-password` is rate-limited centrally in server.js.
router.post("/forgot-password", staffReset.forgotPassword("employee"));
router.get("/reset-password/:token", staffReset.verifyResetToken("employee"));
router.post("/reset-password", staffReset.resetPassword("employee"));
router.get("/tasks", protectEmployee, listTasksForEmployee);
router.patch("/tasks/:id", protectEmployee, updateTaskByEmployee);

// Threaded messages
router.post(
  "/tasks/:id/messages",
  protectEmployee,
  postMessageToTaskAsEmployee
);
router.post(
  "/tasks/:id/messages/upload",
  protectEmployee,
  uploadAttachmentAndPostMessageAsEmployee
);

// Attendance routes
router.post("/attendance/checkin", protectEmployee, checkInUpload, checkIn);
router.post("/attendance/checkout", protectEmployee, checkOut);
router.get("/attendance/today", protectEmployee, getToday);
router.get("/attendance/calendar", protectEmployee, getCalendar);
router.post("/attendance/correction", protectEmployee, submitCorrection);
router.get("/attendance/corrections", protectEmployee, getCorrections);
router.get("/attendance/policy", protectEmployee, getPolicy);

// Work-mode (WFH / remote) request routes — an approved request is what lets
// the employee check in with that mode. See utils/workModeGuard.js.
router.post("/work-mode-requests", protectEmployee, workModeRequests.createRequest);
router.get("/work-mode-requests", protectEmployee, workModeRequests.getMyRequests);
router.patch("/work-mode-requests/:id/cancel", protectEmployee, workModeRequests.cancelRequest);

// Leave routes
router.get("/leaves", protectEmployee, getLeaves);
router.post("/leaves", protectEmployee, applyLeave);

// Profile routes
router.post("/profile/change-password", protectEmployee, employeeChangePassword);
router.get("/profile", protectEmployee, getEmployeeProfile);
router.put("/profile", protectEmployee, profileUpload.fields([
  { name: "profilePhoto", maxCount: 1 },
  { name: "idProofDocument", maxCount: 1 },
]), updateEmployeeProfile);

// An employee can see the history of changes to their own designation.
router.get("/profile/designation-history", protectEmployee, require("../controllers/designationController").myEmployeeHistory);

// Location tracking
router.post("/location/batch", protectEmployee, employeeBatchLocations);

router.post("/subscribe", protectEmployee, subscribe);

// One-time mandatory app review
const { getMyReviewStatus, submitReview } = require("../controllers/appReviewController");
router.get("/review/status", protectEmployee, getMyReviewStatus);
router.post("/review", protectEmployee, submitReview);

// ---- payslips -------------------------------------------------------------
// Their own, and only once released. The download streams through this
// server rather than handing out a storage link — see payslipController.
const payslips = require("../controllers/payslipController");
router.get("/payslips", protectEmployee, payslips.listMyPayslips);
router.get("/payslips/:lineId/download", protectEmployee, payslips.downloadMyPayslip);
module.exports = router;

