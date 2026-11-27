/*
  Device-facing ADMS endpoints for ZKTeco-style fingerprint terminals.

  Mounted at /iclock (outside /api, so no JWT and no /api rate limiter — the
  terminal polls frequently and can't authenticate). Trust is enforced in the
  controller by the device serial-number allowlist.

  The body is tab-delimited text/plain, not JSON, so these routes use their own
  text parser instead of the app's global express.json().
*/
const express = require("express");
const router = express.Router();
const bio = require("../controllers/biometricController");

// Capture the raw request body as a string for any content-type.
const rawText = express.text({ type: () => true, limit: "4mb" });

// Acknowledge-and-ignore handler for tables we don't process (file data,
// command results). Returning OK stops the device from retrying.
const ackOk = (_req, res) => res.type("text/plain").send("OK");

/*
  Two URL shapes reach these handlers, depending on the terminal's firmware:

    - Newer push firmware uses extensionless paths:  /iclock/cdata
    - Older "iClock Proxy" firmware (pushver 2.x, e.g. the eSSL X990) appends
      a legacy ".aspx" suffix:                        /iclock/cdata.aspx

  Both must map to the same handler, or the older devices 404 on every poll and
  never register (their requests never reach authDevice, so lastSeenAt stays
  "never"). We register each route under both spellings.
*/
router.get(["/cdata", "/cdata.aspx"], bio.cdataHandshake);     // registry handshake
router.get(["/getrequest", "/getrequest.aspx"], bio.getrequest); // command poll
router.post(["/cdata", "/cdata.aspx"], rawText, bio.cdataPost);  // punch logs (ATTLOG)
router.post(["/fdata", "/fdata.aspx"], rawText, ackOk);          // file data — ignore
router.post(["/devicecmd", "/devicecmd.aspx"], rawText, ackOk);  // command results — ack
router.get("/ping", (_req, res) => res.type("text/plain").send("OK"));

module.exports = router;
