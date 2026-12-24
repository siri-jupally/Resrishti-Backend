const mongoose = require("mongoose");

const locationSchema = new mongoose.Schema(
    {
        lat: { type: Number },
        lng: { type: Number },
        address: { type: String },
    },
    { _id: false }
);

const managerAttendanceSchema = new mongoose.Schema(
    {
        manager: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Manager",
            required: true,
        },
        date: {
            type: String, // YYYY-MM-DD
            required: true,
        },
        checkIn: {
            time: { type: Date },
            location: locationSchema,
            // How THIS punch was made (app / biometric / manual) — per-side so a
            // mixed day reads correctly. See Attendance.js. Unset on old records.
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
        // See Attendance.js — how the record was created (app / biometric / manual).
        source: { type: String, enum: ["app", "biometric", "manual"], default: "app" },
        biometricDeviceSn: { type: String },
        workingHours: {
            type: Number,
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
        adminRemarks: { type: String },
        // Audit of who decided a pending record — see models/Attendance.js.
        approvedBy: {
            userType: { type: String, enum: ["Admin"] },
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
        // See Attendance.js — "no location captured" vs "outside premises" (#13).
        locationMissing: { type: Boolean, default: false },
    },
    { timestamps: true }
);

// Managers are on the same payroll clock as everyone else, so a locked month
// refuses their attendance writes too. See utils/attendanceLock.js.
require("../utils/attendanceLock").applyLockGuard(managerAttendanceSchema);

managerAttendanceSchema.index({ manager: 1, date: 1 }, { unique: true });
managerAttendanceSchema.index({ date: 1 });
managerAttendanceSchema.index({ manager: 1, status: 1 });

module.exports = mongoose.model("ManagerAttendance", managerAttendanceSchema);
