/*
  adminPickupRoutes.js — admin/coordinator pickup triage routes.

  Mounted at /api/admin/pickups (see server.js). All routes pass through
  `protectTriage`, which accepts either an Admin token or a Manager
  token whose user has `canCoordinate: true` — see middleware/authTriage.js.

  Spec: clientmngmt.md §7.2.
*/
const express = require("express");
const router = express.Router();

const { protectTriage } = require("../middleware/authTriage");
const {
    listPickups,
    getPickup,
    acceptPickup,
    rejectPickup,
    reassignSupervisor,
    cancelPickup,
    deletePickup,
    reschedulePickup,
    correctWasteData,
    getSupervisorPool,
    getLiveFleet,
    exportTrail,
} = require("../controllers/adminPickupController");

// Supervisor pool — declared BEFORE the /:id routes so Express doesn't
// route a literal `supervisor-pool` segment into the :id param handler.
// Note: the pool is also reached at /api/admin/supervisor-pool via a
// dedicated mount line in server.js, but exposing it here too means a
// client only needs to know the /pickups base path.
router.get("/supervisor-pool", protectTriage, getSupervisorPool);
// Live fleet — every pickup currently sharing live location. Literal segment,
// declared before /:id so it isn't captured as a pickup id.
router.get("/live-fleet", protectTriage, getLiveFleet);

router.get("/", protectTriage, listPickups);
router.get("/:id", protectTriage, getPickup);
// Download a pickup's tracking trail (location/date/time/route) as csv|gpx|pdf.
router.get("/:id/trail/export", protectTriage, exportTrail);

router.patch("/:id/accept", protectTriage, acceptPickup);
router.patch("/:id/reject", protectTriage, rejectPickup);
router.patch("/:id/reassign-supervisor", protectTriage, reassignSupervisor);
router.patch("/:id/cancel", protectTriage, cancelPickup);
// Permanent, and refused once a certificate has been issued — see the handler.
// Cancel is the right tool for a collection that did not happen; this is for a
// record that should never have existed.
router.delete("/:id", protectTriage, deletePickup);
// Move a pickup to another date, keeping the previous one on record.
router.patch("/:id/reschedule", protectTriage, reschedulePickup);
// Correct recorded weights; every change is kept in wasteDataHistory.
router.patch("/:id/waste-data", protectTriage, correctWasteData);

module.exports = router;
