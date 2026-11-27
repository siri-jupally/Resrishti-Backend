/*
  Carrying a staff person's records across collections on promotion.

  Promotion creates a NEW record in the target collection (new _id) and archives
  the original. Identity, password and the payroll PROFILE are carried in the
  controller; this module carries the ATTENDANCE history, which otherwise stays
  stranded under the old employee _id while the person's new manager identity
  reads the (empty) ManagerAttendance collection — so they'd show "absent"
  despite a full history (the data is never lost, just detached).

  Design choices:
  - Native driver (`collection.insertMany`), NOT Mongoose .create/.save. Two
    reasons: (1) a locked payroll month installs a save-guard that would refuse
    these writes (utils/attendanceLock) — a historical migration must not be
    blocked by it; (2) rows are copied verbatim, with no re-validation or
    schema defaults rewriting old data.
  - Idempotent: a {manager, date} that already exists is skipped, so re-running
    (or a device/app that already wrote a manager row for a day) never
    duplicates and never trips the unique {manager,date} index.
  - Non-destructive: the original employee rows are left in place. The archived
    employee is off every active roster, so nothing double-counts; and it keeps
    the migration trivially reversible (drop the copied manager rows).
*/
const Attendance = require("../models/Attendance");
const ManagerAttendance = require("../models/ManagerAttendance");
const CorrectionRequest = require("../models/CorrectionRequest");
const ManagerCorrectionRequest = require("../models/ManagerCorrectionRequest");

async function carryAttendanceEmployeeToManager(employeeId, managerId, { dryRun = false } = {}) {
    const src = await Attendance.find({ employee: employeeId }).sort({ date: 1 }).lean();
    const existing = await ManagerAttendance.find({ manager: managerId }).select("date").lean();
    const have = new Set(existing.map((d) => d.date));

    const toInsert = src
        .filter((r) => !have.has(r.date))
        .map((r) => {
            // Re-key employee -> manager; drop identifiers that must be fresh.
            const { _id, employee, __v, ...rest } = r;
            return { ...rest, manager: managerId };
        });

    const summary = {
        found: src.length,
        willInsert: toInsert.length,
        skippedExisting: src.length - toInsert.length,
        firstDate: src[0]?.date || null,
        lastDate: src.length ? src[src.length - 1].date : null,
    };

    if (!dryRun && toInsert.length) {
        // ordered:false — a stray duplicate on one date can't abort the rest.
        await ManagerAttendance.collection.insertMany(toInsert, { ordered: false });
    }
    return summary;
}

/*
  Carry the person's ATTENDANCE-CORRECTION requests the same way.

  A CorrectionRequest is keyed on the employee _id (and reviewed by a Manager);
  the manager side reads ManagerCorrectionRequest (reviewed by an Admin). On
  promotion the old requests stay stranded under the archived employee, so the
  person's correction history vanishes from the manager view and any still
  PENDING request becomes unreviewable. Copy each request across, re-keyed to
  the manager, with its Attendance ref remapped to the carried ManagerAttendance
  row for the same date.

  - reviewedBy is dropped: it referenced a Manager, but ManagerCorrectionRequest
    reviewedBy is an Admin. The original reviewer is preserved on the untouched
    source row (this copy is non-destructive, like the attendance carry).
  - Idempotent via a `carriedFrom` stamp (the source _id): re-running skips what
    is already carried, and never touches requests the person filed AS a manager
    (those have no carriedFrom).
  - Must run AFTER carryAttendanceEmployeeToManager so the ManagerAttendance
    rows exist for the date->attendance remap.
*/
async function carryCorrectionsEmployeeToManager(employeeId, managerId, { dryRun = false } = {}) {
    const src = await CorrectionRequest.find({ employee: employeeId }).sort({ createdAt: 1 }).lean();

    const carried = await ManagerCorrectionRequest
        .find({ manager: managerId, carriedFrom: { $ne: null } })
        .select("carriedFrom").lean();
    const have = new Set(carried.map((c) => String(c.carriedFrom)));

    const mAtt = await ManagerAttendance.find({ manager: managerId }).select("date").lean();
    const attByDate = Object.fromEntries(mAtt.map((a) => [a.date, a._id]));

    const toInsert = src
        .filter((c) => !have.has(String(c._id)))
        .map((c) => {
            const { _id, employee, attendance, reviewedBy, __v, ...rest } = c;
            return {
                ...rest,
                manager: managerId,
                attendance: attendance ? (attByDate[c.date] || undefined) : undefined,
                carriedFrom: _id,
            };
        });

    const summary = {
        found: src.length,
        willInsert: toInsert.length,
        skippedExisting: src.length - toInsert.length,
        pending: toInsert.filter((c) => c.status === "pending").length,
    };

    if (!dryRun && toInsert.length) {
        await ManagerCorrectionRequest.collection.insertMany(toInsert, { ordered: false });
    }
    return summary;
}

module.exports = { carryAttendanceEmployeeToManager, carryCorrectionsEmployeeToManager };
