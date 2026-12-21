/*
  Public trip-tracking routes — intentionally NO auth middleware.

  The opaque token in the URL is the capability (see
  controllers/tripTrackController.js). A freelance driver reaches these from the
  no-login /t/<token> page; the handlers hash the token and operate only on the
  single matching pickup's live tracking trail, always gated on
  Pickup.isTrackingLive(). Mounted at /api/track in server.js.
*/

const express = require("express");
const router = express.Router();
const ctrl = require("../controllers/tripTrackController");

router.get("/:token", ctrl.getTripContext);
router.post("/:token/ping", ctrl.ping);
router.post("/:token/stop", ctrl.stopShare);

module.exports = router;
