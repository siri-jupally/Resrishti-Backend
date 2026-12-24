/*
  Attendance model

  Purpose:
  - Stores daily attendance records per employee.
  - Tracks check-in/out timestamps, location, work mode, and working hours.
  - Supports approval workflow for managers.

  Key behavior:
  - Compound unique index on { employee, date } ensures one record per employee per day.
  - workingHours is auto-calculated when check-out occurs.
*/
const mongoose = require("mongoose");

const locationSchema = new mongoose.Schema(
    {
        lat: { type: Number },
        lng: { type: Number },
        address: { type: String },
    },
    { _id: false }
);

const attendanceSchema = new mongoose.Schema(
    {
        employee: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Employee",
            required: true,
        },
        date: {
            type: String, // YYYY-MM-DD format for easy querying
            required: true,
        },
        checkIn: {
            time: { type: Date },
            location: locationSchema,
            // How THIS punch was made — the mobile app or the office fingerprint
            // device. Per-side (not just the day-level `source` below) so a mixed
            // day reads correctly, e.g. in = biometric, out = app. Unset on old
            // records; the UI falls back to the day-level `source`.
            source: { type: String, enum: ["app", "biometric", "manual"] },
            // S3-stored selfie photo; auto-expires after 7 days via bucket lifecycle rule.
            photo: {
                key: { type: String },
                bucket: { type: String },
                _id: false,
            },
        },
        checkOut: {
            time: { type: Date },
            location: locationSchema,
            source: { type: String, enum: ["app", "biometric", "manual"] },
        },
        // Multiple check-in/out pairs (used when policy.allowMultipleCheckIns is true).
        // Mirrors checkIn/checkOut for the first/last entry so existing reports keep working.
        sessions: [
            {
                checkIn: {
                    time: { type: Date },
                    location: locationSchema,
                    source: { type: String, enum: ["app", "biometric", "manual"] },
                    photo: {
                        key: { type: String },
                        bucket: { type: String },
                        _id: false,
                    },
                },
                checkOut: {
                    time: { type: Date },
                    location: locationSchema,
                    source: { type: String, enum: ["app", "biometric", "manual"] },
                },
                _id: false,
            },
        ],
        workMode: {
            type: String,
            enum: ["WFO", "WFH", "remote"],
            default: "WFO",
        },
        // How this day's record was created: the mobile app (GPS check-in), a
        // biometric device punch (fingerprint terminal at the office), or a
        // manual admin/manager entry. Lets reports and the payroll breakdown
        // show the source of each day.
        source: { type: String, enum: ["app", "biometric", "manual"], default: "app" },
        // Serial number of the biometric device, when source === "biometric".
        biometricDeviceSn: { type: String },
        workingHours: {
            type: Number, // in decimal hours e.g. 8.5
            default: 0,
        },
        status: {
            type: String,
            enum: ["present", "absent", "half-day", "leave", "holiday", "weekend"],
            default: "present",
        },
        approvalStatus: {
            type: String,
            enum: ["pending", "approved", "rejected", "auto-approved"],
            default: "pending",
        },
        managerRemarks: { type: String },
        // Set when an admin approves or rejects the record directly.
        adminRemarks: { type: String },
        // Who decided a pending record, for audit. Pending out-of-premises days
        // do not count toward worked days or hours until approved
        // (utils/attendanceCounting.js), so the decision needs to be traceable.
        approvedBy: {
            userType: { type: String, enum: ["Manager", "Admin"] },
            userId: { type: mongoose.Schema.Types.ObjectId },
        },
        approvedAt: { type: Date },
        wfhTaskSummary: { type: String },
        isLateCheckIn: { type: Boolean, default: false },
        isEarlyCheckOut: { type: Boolean, default: false },
        // True when this check-in happened on a weekly-off day (voluntary/overtime work).
        isWeekendWork: { type: Boolean, default: false },

        /*
          Extra pay for this day, decided by an admin in the month review.

          A day worked on a weekly-off or a holiday becomes overtime, which is
          pay created out of attendance with nobody having approved the money.
          The month review lists these days and lets an admin take one out:
          the day stays recorded exactly as it was, it just stops counting
          toward extra pay. See controllers/attendanceLockSettlements.js.
        */
        extraPayExcluded: { type: Boolean, default: false },
        extraPayNote: { type: String, trim: true },
        extraPayDecidedByName: { type: String, trim: true },
        extraPayDecidedAt: { type: Date },
        locationWithinBoundary: { type: Boolean },
        // true when a WFO check-in captured NO location at all (distinct from a
        // check-in confirmed outside the office). Both await approval, but only
        // this flag lets the UI say "no location captured" instead of mislabelling
        // the day as "away from the office" (#13).
        locationMissing: { type: Boolean, default: false },
    },
    { timestamps: true }
);

// One attendance record per employee per date
// A locked month refuses every write — see utils/attendanceLock.js. Sitting on
// the schema rather than in each controller means no write path can miss it.
require("../utils/attendanceLock").applyLockGuard(attendanceSchema);

attendanceSchema.index({ employee: 1, date: 1 }, { unique: true });
attendanceSchema.index({ date: 1 });
attendanceSchema.index({ employee: 1, status: 1 });

module.exports = mongoose.model("Attendance", attendanceSchema);
