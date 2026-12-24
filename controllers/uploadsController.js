/*
  uploadsController — serves files under GET /uploads/*.

  Profile photos and ID-proof documents now live in S3 (see profileController),
  because the backend container is replaced on every deploy and anything left on
  its local disk is wiped — which is why older profile photos disappeared. This
  route streams the object back from S3 by its key, which is exactly the path
  requested ("uploads/profiles/<file>"), so stored values and public URLs are
  unchanged and the frontend needs no edit.

  It stays UNAUTHENTICATED — the same posture as the express.static middleware it
  replaces — so plain <img src> tags (which cannot send an auth header) keep
  working. Files still written to local disk by upload paths that have not been
  migrated (testimonials, KYC) are served from disk as a fallback, so nothing
  that works today regresses.
*/
const path = require("path");
const fs = require("fs");
const { getObjectStream } = require("../utils/s3");

const UPLOADS_DIR = path.join(process.cwd(), "uploads");

// Mounted at /uploads, so req.path is the sub-path ("/profiles/<file>").
const serveUpload = async (req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") return res.sendStatus(405);

    let key;
    try {
        key = decodeURIComponent(("uploads" + req.path).replace(/\/+/g, "/").replace(/^\/+/, ""));
    } catch {
        return res.status(400).json({ message: "Bad path" });
    }
    // Defence-in-depth against path traversal (matters for the disk fallback).
    if (!key || key === "uploads" || key.includes("..")) {
        return res.status(400).json({ message: "Bad path" });
    }

    try {
        const { body, contentType, contentLength } = await getObjectStream({ key });
        if (contentType) res.setHeader("Content-Type", contentType);
        if (contentLength != null) res.setHeader("Content-Length", contentLength);
        res.setHeader("Cache-Control", "private, max-age=300");
        body.on("error", () => {
            if (!res.headersSent) res.sendStatus(500);
            else res.destroy();
        });
        return body.pipe(res);
    } catch (err) {
        // Not in S3 — maybe still on this box (local dev, or testimonial/KYC
        // uploads that have not been migrated). Serve from disk if present.
        const localPath = path.join(UPLOADS_DIR, key.replace(/^uploads\//, ""));
        if (localPath.startsWith(UPLOADS_DIR + path.sep) && fs.existsSync(localPath)) {
            return res.sendFile(localPath);
        }
        return res.status(404).json({ message: "Not found" });
    }
};

module.exports = { serveUpload };
