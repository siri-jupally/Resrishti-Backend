const express = require('express');
const router = express.Router();
const {
    loginAdmin,
    getAllTestimonials,
    updateTestimonialStatus,
    deleteTestimonial,
    seedAdmin
} = require('../controllers/adminController');
const {
    getPolicy,
    updatePolicy,
    addHoliday,
    removeHoliday,
    getReports,
} = require('../controllers/attendanceAdminController');
const {
    createManager,
    listManagers,
    updateManager,
    deleteManager,
    listAllEmployees,
    reassignEmployee,
    updateEmployeePermissions,
    archiveEmployee,
    archiveManager,
    deleteEmployeeHard,
    promoteEmployeeToManager,
    promoteManagerToAdmin,
    getMyPickupAgentFlag,
    updateMyPickupAgentFlag,
    getAllLeaveRequests,
    adminReviewLeave,
    getOrgOverview,
    getOrgChart,
    getPendingApprovals,
} = require('../controllers/adminOrgController');
const {
    getManagersAttendance,
    getManagersSummary,
    getManagerCalendar,
    approveAttendance: approveManagerAttendance,
    getCorrectionRequests: getManagerCorrections,
    reviewCorrection: reviewManagerCorrection,
    getLeaveRequests: getManagerLeaveRequests,
    reviewLeave: reviewManagerLeave,
} = require('../controllers/adminManagerAttendanceController');
const {
    getEmployeesAttendance,
    getEmployeesSummary,
    getEmployeeCalendar,
    getCorrectionRequests: getEmployeeCorrections,
    reviewCorrection: reviewEmployeeCorrection,
} = require('../controllers/adminEmployeeAttendanceController');
const {
    getEmployeeProfileByAdmin,
    updateEmployeeProfileByAdmin,
    getManagerProfileByAdmin,
    updateManagerProfileByAdmin,
} = require('../controllers/profileController');
const { getEmployeeTrailByAdmin, getManagerTrailByAdmin } = require('../controllers/locationController');
const { getTaskPolicy, updateTaskPolicy } = require('../controllers/taskPolicyController');
const {
    getSettings: getNotificationSettings,
    updateSettings: updateNotificationSettings,
} = require('../controllers/notificationSettingsController');
const workModeRequests = require('../controllers/workModeRequestController');
const staffReset = require('../controllers/staffPasswordResetController');
const workAccess = require('../controllers/workAccessController');
const { protect } = require('../middleware/authMiddleware');
const { subscribe } = require('../controllers/notificationController');

router.post('/login', loginAdmin);

// Forgot / reset password — PUBLIC (the caller has no session).
// `forgot-password` is rate-limited centrally in server.js.
router.post('/forgot-password', staffReset.forgotPassword('admin'));
router.get('/reset-password/:token', staffReset.verifyResetToken('admin'));
router.post('/reset-password', staffReset.resetPassword('admin'));
router.post('/seed', seedAdmin); // Remove or protect in production

// Web Push subscription for admins (default coordinators) — so new-pickup and
// certificate-ready notifications actually reach them.
router.post('/subscribe', protect, subscribe);

router.route('/testimonials')
    .get(protect, getAllTestimonials);

router.route('/testimonials/:id')
    .patch(protect, updateTestimonialStatus)
    .delete(protect, deleteTestimonial);

// Attendance policy & reports routes
// Attendance month lock — payroll may only compute on a closed month, and a
// closed month refuses every attendance write. See utils/attendanceLock.js.
const attendanceLock = require('../controllers/attendanceLockController');
router.get('/attendance/locks', protect, attendanceLock.listLocks);
router.get('/attendance/locks/:month', protect, attendanceLock.getLock);
// Every unresolved record standing between the month and being closed.
const lockIssues = require('../controllers/attendanceLockIssues');
router.get('/attendance/locks/:month/issues', protect, lockIssues.getMonthIssues);
// Ping the managers who own this month's pending employee corrections (#4).
router.post('/attendance/locks/:month/notify-corrections', protect, lockIssues.notifyCorrectionManagers);
// Extra-pay days and leave days: already decided, but they are where
// attendance turns into money, so an admin signs them off before the close.
const lockSettlements = require('../controllers/attendanceLockSettlements');
router.get('/attendance/locks/:month/settlements', protect, lockSettlements.getSettlements);
router.post('/attendance/locks/:month/confirm', protect, lockSettlements.confirmSettlement);
router.patch('/attendance/locks/:month/extra-pay/:type/:id', protect, lockSettlements.adjustExtraPay);
router.post('/attendance/locks/:month/lock', protect, attendanceLock.lockMonth);
router.post('/attendance/locks/:month/reopen', protect, attendanceLock.reopenMonth);

router.get('/attendance/policy', protect, getPolicy);
router.put('/attendance/policy', protect, updatePolicy);
router.post('/attendance/policy/holidays', protect, addHoliday);
router.delete('/attendance/policy/holidays/:id', protect, removeHoliday);
router.get('/attendance/reports', protect, getReports);

// Manager CRUD
router.route('/managers')
    .get(protect, listManagers)
    .post(protect, createManager);
router.route('/managers/:id')
    .put(protect, updateManager)
    .delete(protect, deleteManager);

// Employee oversight
/*
  Everybody who works here, in one list, with role as a field rather than as
  the choice of endpoint - a manager is a member of staff whose role is
  manager. The two older lists stay for the screens that still use them.
*/
router.get('/staff', protect, require('../controllers/adminStaffController').listStaff);

router.get('/employees', protect, listAllEmployees);
router.patch('/employees/:id/reassign', protect, reassignEmployee);

// WFH / remote requests org-wide. Admin decisions override the manager's.
router.get('/work-mode-requests', protect, workModeRequests.getAllRequests);
router.patch('/work-mode-requests/:id', protect, workModeRequests.adminReviewRequest);

// Job roles and per-person attendance modes — see controllers/workAccessController.js.
router.get('/job-roles', protect, workAccess.listJobRoles);
router.post('/job-roles', protect, workAccess.createJobRole);
router.patch('/job-roles/:id', protect, workAccess.updateJobRole);
router.delete('/job-roles/:id', protect, workAccess.deleteJobRole);
router.get('/work-access', protect, workAccess.listWorkAccess);
router.patch('/employees/:id/work-access', protect, workAccess.updateWorkAccess('employee'));
router.patch('/managers/:id/work-access', protect, workAccess.updateWorkAccess('manager'));

// Out-of-premises check-ins awaiting a decision. They do not count toward
// worked days or hours until approved (utils/attendanceCounting.js).
router.get('/attendance/pending', protect, workAccess.getPendingEmployeeAttendance);
router.patch('/attendance/:id/approve', protect, workAccess.adminApproveEmployeeAttendance);
router.get('/manager-attendance/pending', protect, workAccess.getPendingManagerAttendance);
// Make an employee a pickup agent (canSupervise) — see updateEmployeePermissions.
router.patch('/employees/:id/permissions', protect, updateEmployeePermissions);
// Staff lifecycle: archive (soft, reversible) and hard delete (guarded + cleanup).
router.patch('/employees/:id/archive', protect, archiveEmployee);
router.patch('/managers/:id/archive', protect, archiveManager);
router.delete('/employees/:id', protect, deleteEmployeeHard);
// Role promotion: employee -> manager, manager -> admin. Carries identity +
// RES code, archives the original. manager->admin is blocked if they have a team.
router.post('/employees/:id/promote-to-manager', protect, promoteEmployeeToManager);
router.post('/managers/:id/promote-to-admin', protect, promoteManagerToAdmin);

// Whether the signed-in admin can be assigned pickups themselves.
router.get('/me/pickup-agent', protect, getMyPickupAgentFlag);
router.patch('/me/pickup-agent', protect, updateMyPickupAgentFlag);

// Leave oversight & override
router.get('/leaves', protect, getAllLeaveRequests);
router.patch('/leaves/:id', protect, adminReviewLeave);

// Org overview
router.get('/org/overview', protect, getOrgOverview);
router.get('/org/chart', protect, getOrgChart);
router.get('/pending-approvals', protect, getPendingApprovals);

// Manager attendance oversight
// Admin oversight of ALL employees' attendance (day view across the company,
// grouped by manager). Approve reuses PATCH /attendance/:id/approve.
router.get('/employee-attendance/team', protect, getEmployeesAttendance);
router.get('/employee-attendance/team/summary', protect, getEmployeesSummary);
router.get('/employee-attendance/employee/:employeeId/calendar', protect, getEmployeeCalendar);
router.get('/employee-attendance/corrections', protect, getEmployeeCorrections);
router.patch('/employee-attendance/corrections/:id', protect, reviewEmployeeCorrection);

router.get('/manager-attendance/team', protect, getManagersAttendance);
router.get('/manager-attendance/team/summary', protect, getManagersSummary);
router.get('/manager-attendance/manager/:managerId/calendar', protect, getManagerCalendar);
router.patch('/manager-attendance/:id/approve', protect, approveManagerAttendance);
router.get('/manager-attendance/corrections', protect, getManagerCorrections);
router.patch('/manager-attendance/corrections/:id', protect, reviewManagerCorrection);
router.get('/manager-attendance/leaves', protect, getManagerLeaveRequests);
router.patch('/manager-attendance/leaves/:id', protect, reviewManagerLeave);

// Profile management
router.get('/employees/:id/profile', protect, getEmployeeProfileByAdmin);
router.patch('/employees/:id/profile', protect, updateEmployeeProfileByAdmin);
router.get('/managers/:id/profile', protect, getManagerProfileByAdmin);
router.patch('/managers/:id/profile', protect, updateManagerProfileByAdmin);

// Designation (job-title) change history — admin can read any person's.
const designationHistory = require('../controllers/designationController');
router.get('/employees/:id/designation-history', protect, designationHistory.adminEmployeeHistory);
router.get('/managers/:id/designation-history', protect, designationHistory.adminManagerHistory);

// Task policy
router.get('/task-policy', protect, getTaskPolicy);
router.put('/task-policy', protect, updateTaskPolicy);

// Location trail viewing
router.get('/location/trail/employee/:employeeId/:date', protect, getEmployeeTrailByAdmin);
router.get('/location/trail/manager/:managerId/:date', protect, getManagerTrailByAdmin);

// Notification settings
router.get('/notification-settings', protect, getNotificationSettings);
router.patch('/notification-settings', protect, updateNotificationSettings);

// Staff app reviews (read-only list + summary for the admin dashboard)
const { listReviews } = require('../controllers/appReviewController');
router.get('/reviews', protect, listReviews);

// Biometric attendance devices (ZKTeco ADMS) — register, monitor, manage.
const bio = require('../controllers/biometricController');
router.post('/biometric-devices', protect, bio.registerDevice);
router.get('/biometric-devices', protect, bio.listDevices);
router.patch('/biometric-devices/:id', protect, bio.updateDevice);
router.delete('/biometric-devices/:id', protect, bio.deleteDevice);
router.get('/biometric-punches', protect, bio.listPunches);

module.exports = router;
