/*
  Supervisor Pickup Routes — Client Management module (Phase 1, Chunk 2)

  Purpose:
  - Mounts the supervisor field-execution endpoints under each of the three
    role prefixes (employee / manager / admin). Any user with `canSupervise:
    true` can advance pickups assigned to them — regardless of their base role.

  Pattern:
  - This module exports a FACTORY function that takes a role-specific auth
    middleware and returns a fresh Express router. server.js calls it three
    times with `protectEmployee`, `protectManager`, and `protect` (admin).
    The controller (`controllers/supervisorPickupController.js`) reads
    whichever of req.employee / req.manager / req.admin the middleware set.

  Routes returned by each factory call:
  - GET    /                 → listMyPickups (mine, by supervisor.userId)
  - PATCH  /:id/status       → updatePickupStatus (multipart 'photos[]' field,
                               up to MAX_EVIDENCE_PHOTOS images per change)
  - POST   /:id/waste-data   → recordWasteData (multipart 'weighbridgePhoto'
                               optional; advances weighed → processed →
                               cert-draft and creates the draft Certificate).
*/

const express = require("express");
const ctrl = require("../controllers/supervisorPickupController");

/**
 * @param {Function} roleAuth - auth middleware that populates req.employee /
 *                              req.manager / req.admin on the request.
 * @returns {express.Router}
 */
const factory = (roleAuth, opts = {}) => {
    const r = express.Router();
    // Literal path first, so it is not read as a pickup id.
    r.get("/waste-categories", roleAuth, ctrl.listWasteCategories);
    // Pickup Agent "create pickup for an existing client" — only mounted where
    // opts.allowCreate is set (employee prefix today; managers/admins can be
    // enabled later by passing the flag). Handlers also enforce canSupervise.
    // Literal "/clients" before the "/" list route.
    if (opts.allowCreate) {
        r.get("/clients", roleAuth, ctrl.listClientsForPickup);
        // Literal "/clients/:id/sites" before the "/:id" pickup routes below.
        r.get("/clients/:id/sites", roleAuth, ctrl.listClientSitesForPickup);
        r.post("/", roleAuth, ctrl.createPickupOnBehalf);
    }
    r.get("/", roleAuth, ctrl.listMyPickups);
    // ctrl.uploadEvidence parses the multipart form before updatePickupStatus
    // runs, and converts multer failures (too many files, oversized image,
    // wrong MIME) into readable 400s. Accepts `photos[]` — one or many — plus
    // the legacy single `photo` field from older installed app builds.
    r.patch("/:id/status", roleAuth, ctrl.uploadEvidence, ctrl.updatePickupStatus);
    // Set / correct the collection vehicle number (JSON, no multipart, no status
    // change). The agent can tag it from any stage; shown across the whole run.
    r.patch("/:id/vehicle", roleAuth, ctrl.setVehicleNumber);
    // Live tracking (JSON, no multipart): start/switch, append a GPS point, stop.
    // Only the assigned supervisor, only while the pickup is active.
    r.put("/:id/tracking", roleAuth, ctrl.setTracking);
    r.post("/:id/tracking/ping", roleAuth, ctrl.pingTracking);
    r.delete("/:id/tracking", roleAuth, ctrl.stopTracking);
    // Generate a no-login web link to share with a freelance driver (their phone
    // streams location via the public token-gated /api/track endpoints).
    r.post("/:id/track-link", roleAuth, ctrl.issueTrackLink);
    // Waste-data submission. Multer parses multipart and optionally lifts a
    // file off the `weighbridgePhoto` field. lineItems arrives as a JSON
    // string in req.body (multipart can't carry arrays natively).
    r.post("/:id/waste-data", roleAuth, ctrl.wasteDataUpload, ctrl.recordWasteData);
    // v2 closure (JSON): confirm final stream weights and mark the pickup closed.
    r.post("/:id/close", roleAuth, ctrl.closeRun);
    return r;
};

module.exports = factory;
