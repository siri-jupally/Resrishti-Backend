/*
  Public trip-tracking ingest — the freelance driver's no-login web link.

  A driver opens /t/<rawToken> (served by the frontend), which posts GPS points
  here. There is NO auth header: the opaque token in the URL IS the capability.
  We store only the SHA-256 HASH of that token on the pickup, so these handlers
  hash the incoming token and look the pickup up by that hash. Points land in
  the SAME pickup.tracking.trail the staff 'gps' mode uses, so the existing
  client live view and office map render them unchanged.

  Safety:
  - Every handler gates on Pickup.isTrackingLive() — once the pickup completes
    (endedAt stamped) or the token window (tokenExpiresAt) passes, a leaked link
    is inert.
  - ping only accepts lat / lng / accuracy; nothing else on the pickup is
    mutable through these routes.
  - A minimum gap between STORED points bounds write volume; the trail is capped
    at MAX_TRACKING_POINTS (model constant).
  - The public context endpoint returns no client PII — only that a trip is
    active, its point count, and a non-identifying label.
*/

const Pickup = require("../models/Pickup");
const { MAX_TRACKING_POINTS, isTrackingLive, hashTrackToken } = Pickup;
const { getIo } = require("../socketHandler");

// Smallest spacing between STORED points (seconds). A browser watchPosition can
// fire far more often; anything closer than this to the last stored point is
// accepted but not persisted, so a chatty device can't bloat the trail.
const MIN_POINT_GAP_SECONDS = 15;

const emitTracking = (pickup) => {
    try {
        getIo().to(`pickup_${pickup._id}`).emit("pickup:tracking", { pickupId: pickup._id });
    } catch (e) {
        console.error("Socket emit error (trip tracking):", e.message || e);
    }
};

// Resolve a 'weblink' pickup from the raw URL token, or send an error response
// and return null. `requireLive:false` lets the context endpoint report an
// ended/expired trip as {active:false} rather than erroring.
const resolveByToken = async (req, res, { requireLive = true } = {}) => {
    const raw = String(req.params.token || "");
    if (raw.length < 20) {
        res.status(404).json({ message: "Invalid tracking link." });
        return null;
    }
    const pickup = await Pickup.findOne({
        "tracking.token": hashTrackToken(raw),
        "tracking.mode": "weblink",
    });
    if (!pickup) {
        res.status(404).json({ message: "This tracking link is not valid." });
        return null;
    }
    if (requireLive && !isTrackingLive(pickup)) {
        res.status(410).json({ message: "This tracking link has ended." });
        return null;
    }
    return pickup;
};

// GET /api/track/:token — minimal context for the driver's page (no client PII).
const getTripContext = async (req, res) => {
    try {
        const pickup = await resolveByToken(req, res, { requireLive: false });
        if (!pickup) return;
        return res.json({
            active: isTrackingLive(pickup),
            startedAt: (pickup.tracking && pickup.tracking.startedAt) || null,
            points: Array.isArray(pickup.tracking && pickup.tracking.trail)
                ? pickup.tracking.trail.length
                : 0,
            label: pickup.pickupID || "Pickup",
        });
    } catch (err) {
        console.error("getTripContext error:", err);
        return res.status(500).json({ message: err.message });
    }
};

// POST /api/track/:token/ping   { lat, lng, accuracy? }
const ping = async (req, res) => {
    try {
        const pickup = await resolveByToken(req, res);
        if (!pickup) return;

        const lat = Number(req.body.lat);
        const lng = Number(req.body.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
            return res.status(400).json({ message: "lat and lng are required numbers." });
        }
        const acc = Number(req.body.accuracy);

        pickup.tracking.trail = pickup.tracking.trail || [];
        const last = pickup.tracking.trail[pickup.tracking.trail.length - 1];
        if (last && Date.now() - new Date(last.at).getTime() < MIN_POINT_GAP_SECONDS * 1000) {
            return res.json({ ok: true, stored: false, points: pickup.tracking.trail.length });
        }

        pickup.tracking.trail.push({
            lat,
            lng,
            acc: Number.isFinite(acc) ? acc : undefined,
            at: new Date(),
        });
        if (pickup.tracking.trail.length > MAX_TRACKING_POINTS) {
            pickup.tracking.trail = pickup.tracking.trail.slice(-MAX_TRACKING_POINTS);
        }
        await pickup.save();
        emitTracking(pickup);
        return res.json({ ok: true, stored: true, points: pickup.tracking.trail.length });
    } catch (err) {
        console.error("trip ping error:", err);
        return res.status(500).json({ message: err.message });
    }
};

// POST /api/track/:token/stop — driver taps "stop sharing".
const stopShare = async (req, res) => {
    try {
        const pickup = await resolveByToken(req, res, { requireLive: false });
        if (!pickup) return;
        if (pickup.tracking && !pickup.tracking.endedAt) {
            pickup.tracking.endedAt = new Date();
            await pickup.save();
            emitTracking(pickup);
        }
        return res.json({ ok: true });
    } catch (err) {
        console.error("trip stop error:", err);
        return res.status(500).json({ message: err.message });
    }
};

module.exports = { getTripContext, ping, stopShare };
