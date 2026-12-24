/*
  utils/s3.js

  Purpose:
  - Centralizes AWS S3 upload logic for task attachments.

  Configuration (via .env):
  - AWS_REGION
  - AWS_ACCESS_KEY_ID
  - AWS_SECRET_ACCESS_KEY
  - S3_BUCKET_NAME

  Notes:
  - This file intentionally keeps credentials out of code. Use IAM keys locally
    and an IAM role / managed identity in production.
  - Uploads use keys like: tasks/<taskId>/<timestamp>-<safeFileName>
*/

// Used to make pickup-evidence object keys collision-proof when several
// photos upload concurrently for one status change.
const crypto = require("crypto");

const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  GetBucketLifecycleConfigurationCommand,
  PutBucketLifecycleConfigurationCommand,
} = require("@aws-sdk/client-s3");

// Opt-in test stub. When STUB_S3=1 every upload/delete/lifecycle call becomes a
// no-op that returns a deterministic fake object key WITHOUT touching AWS. This
// exists so UI / integration E2E runs (which drive the real photo-evidence
// endpoints) don't write throwaway images into the live S3 bucket. It changes
// NOTHING unless the env var is explicitly set to "1"; prod never sets it.
const STUB_S3 = process.env.STUB_S3 === "1";

const getS3Client = () => {
  const region = process.env.AWS_REGION;
  if (!region) throw new Error("AWS_REGION is not set");

  // Prefer default AWS credential resolution in production environments.
  // For local dev, allow explicit keys.
  const hasExplicitCreds =
    process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY;
  const config = { region };

  if (hasExplicitCreds) {
    config.credentials = {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    };
  }

  return new S3Client(config);
};

const sanitizeFileName = (name = "file") => {
  // Keep it simple: remove path separators and weird control chars.
  return String(name).replace(/[\\/]/g, "_").replace(/\s+/g, " ").trim();
};

/**
 * Upload a buffer to S3 under a task folder.
 *
 * @param {Object} params
 * @param {string} params.taskId - Task.taskID value (human-friendly) or Mongo _id.
 * @param {Buffer} params.buffer - File bytes.
 * @param {string} params.originalName - Original file name.
 * @param {string} [params.contentType] - MIME type.
 * @returns {Promise<{bucket: string, key: string, fileName: string}>}
 */
const uploadTaskAttachment = async ({
  taskId,
  buffer,
  originalName,
  contentType,
}) => {
  const safeNameStub = sanitizeFileName(originalName);
  if (STUB_S3) return { bucket: "stub-bucket", key: `tasks/${taskId}/${Date.now()}-${safeNameStub}`, fileName: safeNameStub };
  const bucket = process.env.S3_BUCKET_NAME;
  if (!bucket) throw new Error("S3_BUCKET_NAME is not set");

  const safeName = sanitizeFileName(originalName);
  const key = `tasks/${taskId}/${Date.now()}-${safeName}`;

  const client = getS3Client();
  const command = new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    Body: buffer,
    ContentType: contentType || "application/octet-stream",
  });

  await client.send(command);

  return { bucket, key, fileName: safeName };
};

/**
 * Generic upload of a buffer to S3.
 *
 * @param {Object} params
 * @param {string} params.folder - Folder prefix (e.g., 'blogs', 'avatars').
 * @param {Buffer} params.buffer - File bytes.
 * @param {string} params.originalName - Original file name.
 * @param {string} [params.contentType] - MIME type.
 * @returns {Promise<{bucket: string, key: string, location: string}>}
 */
const uploadFile = async ({
  folder,
  buffer,
  originalName,
  contentType,
}) => {
  const safeNameStub = sanitizeFileName(originalName);
  if (STUB_S3) { const k = `${folder}/${Date.now()}-${safeNameStub}`; return { bucket: "stub-bucket", key: k, url: k }; }
  const bucket = process.env.S3_BUCKET_NAME;
  if (!bucket) throw new Error("S3_BUCKET_NAME is not set");

  const safeName = sanitizeFileName(originalName);
  const key = `${folder}/${Date.now()}-${safeName}`;

  const client = getS3Client();
  const command = new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    Body: buffer,
    ContentType: contentType || "application/octet-stream",
  });

  await client.send(command);

  // Return generic info plus the Location equivalent (key)
  return { bucket, key, url: key }; // We return key as url for consistency with specific internal logic if needed, or we can construct full URL
};

/**
 * Upload a check-in selfie photo. Object key is namespaced under
 * `checkin-photos/<role>/<userId>/<YYYY-MM-DD>/<timestamp>.jpg` so the bucket
 * lifecycle rule can target the prefix `checkin-photos/` for 7-day expiration.
 *
 * @param {Object} params
 * @param {"employee"|"manager"} params.role
 * @param {string} params.userId
 * @param {Buffer} params.buffer
 * @param {string} [params.contentType="image/jpeg"]
 * @returns {Promise<{bucket: string, key: string}>}
 */
const uploadCheckinPhoto = async ({ role, userId, buffer, contentType }) => {
  if (STUB_S3) return { bucket: "stub-bucket", key: `checkin-photos/${role}/${userId}/${Date.now()}.jpg` };
  const bucket = process.env.S3_BUCKET_NAME;
  if (!bucket) throw new Error("S3_BUCKET_NAME is not set");

  const today = new Date().toISOString().split("T")[0];
  const key = `checkin-photos/${role}/${userId}/${today}/${Date.now()}.jpg`;

  const client = getS3Client();
  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: buffer,
      ContentType: contentType || "image/jpeg",
    })
  );
  return { bucket, key };
};

/**
 * Upload a pickup-evidence photo. Object key is namespaced under
 * `pickup-evidence/<pickupID>/<status>-<timestamp>-<nonce>.jpg` so the bucket
 * lifecycle rule can target the prefix `pickup-evidence/` for 30-day expiration.
 *
 * The `<nonce>` matters: a status change can now carry several photos, and
 * they upload concurrently. Keyed on `Date.now()` alone, two images captured
 * in the same millisecond would produce identical keys and the second PUT
 * would silently overwrite the first — losing evidence with no error anywhere.
 *
 * @param {Object} params
 * @param {string} params.pickupID - Human-friendly pickup ID (e.g. PU-20260512-A7F2).
 * @param {string} params.status - Status this evidence captures (en-route, at-client, etc.).
 * @param {Buffer} params.buffer
 * @param {string} [params.contentType="image/jpeg"]
 * @param {number} [params.index=0] - Position within a multi-photo capture; keeps
 *        keys ordered and human-readable when listing the prefix.
 * @returns {Promise<{bucket: string, key: string}>}
 */
const uploadPickupEvidence = async ({ pickupID, status, buffer, contentType, index = 0 }) => {
    if (STUB_S3) {
        const nonceStub = crypto.randomBytes(3).toString("hex");
        return { bucket: "stub-bucket", key: `pickup-evidence/${pickupID}/${status}-${Date.now()}-${index}-${nonceStub}.jpg` };
    }
    const bucket = process.env.S3_BUCKET_NAME;
    if (!bucket) throw new Error("S3_BUCKET_NAME is not set");

    // 6 hex chars of randomness — collision-proof even if two supervisors
    // somehow advance the same pickup in the same millisecond.
    const nonce = crypto.randomBytes(3).toString("hex");
    const key = `pickup-evidence/${pickupID}/${status}-${Date.now()}-${index}-${nonce}.jpg`;
    const client = getS3Client();
    await client.send(
        new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: buffer,
            ContentType: contentType || "image/jpeg",
        })
    );
    return { bucket, key };
};

/**
 * Stream an object back from S3 by key. Used by the GET /uploads/* route so
 * profile photos and ID-proof documents survive container rebuilds — the
 * backend container is replaced on every deploy, so anything on its local disk
 * is wiped. Throws when the key is absent (NoSuchKey) so the caller can fall
 * back to the local disk for files that have not been migrated.
 *
 * @param {Object} params
 * @param {string} params.key - Full object key, e.g. "uploads/profiles/<file>".
 * @returns {Promise<{ body: import("stream").Readable, contentType?: string, contentLength?: number }>}
 */
const getObjectStream = async ({ key }) => {
  const bucket = process.env.S3_BUCKET_NAME;
  if (!bucket) throw new Error("S3_BUCKET_NAME is not set");
  const client = getS3Client();
  const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  return {
    body: out.Body,
    contentType: out.ContentType,
    contentLength: out.ContentLength,
  };
};

const deleteS3Object = async ({ bucket, key }) => {
  if (STUB_S3) return;
  if (!bucket || !key) return;
  const client = getS3Client();
  await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
};

/**
 * Apply a 7-day expiration lifecycle rule to objects under the `checkin-photos/`
 * prefix. Idempotent: merges with existing rules and only touches rule id
 * `checkin-photos-7d-expiry`.
 *
 * Requires `s3:PutLifecycleConfiguration` on the bucket.
 */
const applyCheckinPhotoLifecycle = async () => {
  if (STUB_S3) return { bucket: "stub-bucket", ruleId: "checkin-photos-7d-expiry" };
  const bucket = process.env.S3_BUCKET_NAME;
  if (!bucket) throw new Error("S3_BUCKET_NAME is not set");

  const client = getS3Client();
  const RULE_ID = "checkin-photos-7d-expiry";

  let existingRules = [];
  try {
    const current = await client.send(
      new GetBucketLifecycleConfigurationCommand({ Bucket: bucket })
    );
    existingRules = (current.Rules || []).filter((r) => r.ID !== RULE_ID);
  } catch (err) {
    // NoSuchLifecycleConfiguration is expected when no rules exist yet.
    if (err.name !== "NoSuchLifecycleConfiguration") throw err;
  }

  const newRule = {
    ID: RULE_ID,
    Status: "Enabled",
    Filter: { Prefix: "checkin-photos/" },
    Expiration: { Days: 7 },
  };

  await client.send(
    new PutBucketLifecycleConfigurationCommand({
      Bucket: bucket,
      LifecycleConfiguration: { Rules: [...existingRules, newRule] },
    })
  );

  return { bucket, ruleId: RULE_ID };
};

/**
 * Apply a 30-day expiration lifecycle rule to objects under the `pickup-evidence/`
 * prefix. Idempotent: merges with existing rules and only touches rule id
 * `pickup-evidence-30d-expiry`. Preserves any other lifecycle rules already
 * configured on the bucket (e.g., `checkin-photos-7d-expiry`).
 *
 * Requires `s3:PutLifecycleConfiguration` on the bucket.
 */
const applyPickupEvidenceLifecycle = async () => {
    if (STUB_S3) return { bucket: "stub-bucket", ruleId: "pickup-evidence-30d-expiry" };
    const bucket = process.env.S3_BUCKET_NAME;
    if (!bucket) throw new Error("S3_BUCKET_NAME is not set");

    const client = getS3Client();
    const RULE_ID = "pickup-evidence-30d-expiry";

    let existingRules = [];
    try {
        const current = await client.send(
            new GetBucketLifecycleConfigurationCommand({ Bucket: bucket })
        );
        existingRules = (current.Rules || []).filter((r) => r.ID !== RULE_ID);
    } catch (err) {
        // NoSuchLifecycleConfiguration is expected when no rules exist yet.
        if (err.name !== "NoSuchLifecycleConfiguration") throw err;
    }

    const newRule = {
        ID: RULE_ID,
        Status: "Enabled",
        Filter: { Prefix: "pickup-evidence/" },
        Expiration: { Days: 30 },
    };

    await client.send(
        new PutBucketLifecycleConfigurationCommand({
            Bucket: bucket,
            LifecycleConfiguration: { Rules: [...existingRules, newRule] },
        })
    );

    return { bucket, ruleId: RULE_ID };
};

module.exports = {
  uploadTaskAttachment,
  sanitizeFileName,
  getS3Client,
  uploadFile,
  uploadCheckinPhoto,
  uploadPickupEvidence,
  getObjectStream,
  deleteS3Object,
  applyCheckinPhotoLifecycle,
  applyPickupEvidenceLifecycle,
};
