/*
  recordDesignationChange — write one DesignationHistory row, but only when the
  designation actually changed. Centralised so every edit path (manager edit,
  admin edit, creation) logs the same way and logging can't be forgotten.

  `from`/`to` are compared after trimming; a no-op (same value, or both empty)
  writes nothing. `actor` is { userType, userId, name } built from the request,
  e.g. { userType: "Manager", userId: req.manager._id, name: req.manager.name }.

  History is best-effort: a failed log write never fails the caller's save.
*/
const DesignationHistory = require("../models/DesignationHistory");

const norm = (v) => (v == null ? "" : String(v).trim());

async function recordDesignationChange({ person, personType, from, to, actor, reason }) {
    const prev = norm(from);
    const next = norm(to);
    if (prev === next) return null; // nothing actually changed

    try {
        return await DesignationHistory.create({
            person,
            personType,
            designation: next,
            previousDesignation: prev,
            changedBy: actor || { userType: "System", name: "system" },
            reason: reason || undefined,
        });
    } catch (err) {
        console.error("recordDesignationChange failed:", err.message);
        return null;
    }
}

module.exports = { recordDesignationChange };
