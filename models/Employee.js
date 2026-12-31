/*
  Employee model

  Purpose:
  - Defines the Employee user schema used by managers to assign tasks.
  - Fields include name, email, password and a reference to the manager (_manager_).

  Key behavior:
  - Passwords are hashed with bcrypt before save.
  - Provides comparePassword for credential checks.

  Usage:
  - Imported by controllers and middleware to authenticate employees and to link tasks.

  Security/notes:
  - Do not expose the password field in responses (controllers use .select('-password')).
*/
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");

const employeeSchema = new mongoose.Schema(
  {
    name: { type: String },
    // Human-readable staff code, e.g. 12 -> shown as "GEIF-012" (see
    // utils/staffCode.js). The NUMBER is immutable once assigned and is ALSO the
    // User ID enrolled on the biometric attendance device, so it must stay
    // unique across Employees AND Managers — both draw from one shared sequence
    // (models/Counter.js). Assigned on create; existing staff are backfilled by
    // scripts/backfillEmpNo.js. sparse: records without one don't collide on null.
    empNo: { type: Number, unique: true, sparse: true, index: true },
    // Marks an account the Cosmiron/dev team uses only for testing. Test
    // accounts are deliberately left OUT of staff-code assignment (no empNo, no
    // biometric enrolment) — see utils/staffCode.js consumers and
    // scripts/backfillEmpNo.js.
    isTestAccount: { type: Boolean, default: false },
    // Soft-delete for staff who have left. Archived people keep all their
    // history but drop out of active staff lists and out of new payroll runs /
    // biometric mapping. Reversible (unarchive). Prefer this over a hard delete
    // for anyone who was ever paid.
    archived: { type: Boolean, default: false },
    archivedAt: { type: Date },
    archivedByName: { type: String, trim: true },
    // Why this record was archived: "left" (default when empty) vs "promoted".
    // A promoted record is kept intact for history; the person now lives as a
    // Manager (see promotedToManager) and logs in through that portal.
    archivedReason: { type: String, enum: ["left", "promoted", ""], default: "" },
    promotedToManager: { type: mongoose.Schema.Types.ObjectId, ref: "Manager" },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    password: { type: String, required: true },
    // When the password was last set. Read by middleware/authEmployee to reject
    // JWTs minted BEFORE this moment, which is what makes a password reset log
    // the employee out everywhere instead of leaving old sessions alive for the
    // remainder of their 30-day token life. Stamped by the pre-save hook below.
    passwordChangedAt: { type: Date },
    manager: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Manager",
      required: true,
    },
    pushSubscription: { type: Object },
    homeLocation: {
      lat: { type: Number },
      lng: { type: Number },
    },
    defaultWorkMode: {
      type: String,
      enum: ["WFO", "WFH", "remote"],
      default: "WFO",
    },
    // Admin-assigned job role from the fixed JobRole list. Decides which
    // attendance modes this employee may use — see utils/workModePermissions.js.
    jobRoleId: { type: mongoose.Schema.Types.ObjectId, ref: "JobRole" },
    // Individual exception to the role. Empty / unset = follow the role.
    workModesOverride: {
      type: [{ type: String, enum: ["WFO", "WFH", "remote"] }],
      default: undefined,
    },

    // When true, this person cannot use the mobile app to check in/out on an
    // office (WFO) day — office attendance must be a biometric fingerprint punch.
    // The app still works on an approved work-from-home / remote day (which is
    // already approval-gated and home-geofenced). Set by an admin or the person's
    // manager. See controllers/attendanceController.js for enforcement.
    officeCheckinRequiresBiometric: { type: Boolean, default: false },

    // Profile fields
    isFirstLogin: { type: Boolean, default: true },
    isProfileComplete: { type: Boolean, default: false },
    profilePhoto: { type: String }, // S3 key or URL
    dateOfBirth: { type: String },
    gender: { type: String, enum: ["male", "female", "other", ""] },
    // Shown on the printed ID card (useful in an emergency). Optional.
    bloodGroup: { type: String, enum: ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-", ""], default: "" },
    phone: { type: String },
    personalEmail: { type: String },
    emergencyContactName: { type: String },
    emergencyContactPhone: { type: String },
    currentAddress: { type: String },
    idProofType: { type: String, enum: ["aadhaar", "pan", "passport", ""] },
    idProofNumber: { type: String },
    idProofDocument: { type: String }, // S3 key or URL

    /*
      KYC documents the payroll accountant (or an admin) collects for this
      person — Aadhaar, PAN, and any other labelled proof. Separate from the
      single idProof* fields above, which the person fills in during their own
      first-login setup; this is a growing list the office maintains. Each entry
      keeps who uploaded it and when, so there is an audit trail on sensitive ID.
    */
    kycDocuments: [
        {
            kind: { type: String, enum: ["aadhaar", "pan", "other"], default: "other" },
            label: { type: String, trim: true },   // "Aadhaar", "PAN", "Driving Licence"...
            number: { type: String, trim: true },  // the document's own number, if any
            file: { type: String },                // uploaded file path (uploads/kyc/...)
            uploadedAt: { type: Date, default: Date.now },
            uploadedByName: { type: String, trim: true },
        },
    ],

    /*
      Bank account for salary. The person's own, not payroll's.

      It lives here rather than on the PayrollProfile because the employee is
      the one who knows the account number, and typing it themselves is both
      better data and one less thing an accountant handles. Payroll reads it;
      it does not own it.

      Deliberately NOT part of isProfileComplete — a new joiner rarely has
      these details on their first morning, and blocking setup over it would
      stop them using the app at all. A missing account shows as a standing
      reminder on their dashboard and as a warning on the payroll run instead.

      Changing an account is the classic salary-redirect fraud, so every change
      is kept in bankHistory and the employee is emailed. `bankUpdatedAt` lets
      a run flag an account that moved after it was generated.
    */
    bank: {
        accountHolderName: { type: String, trim: true },
        accountNumber: { type: String, trim: true },
        ifsc: { type: String, trim: true, uppercase: true },
        bankName: { type: String, trim: true },
        branch: { type: String, trim: true },
        _id: false,
    },
    bankUpdatedAt: { type: Date },
    bankHistory: [
        {
            // Only the last four digits of what it was — enough to see that it
            // changed and to recognise the old account, without keeping a
            // second full copy of it around.
            accountNumberLast4: String,
            ifsc: String,
            bankName: String,
            changedAt: { type: Date, default: Date.now },
            changedByName: String,
            _id: false,
        },
    ],

    // Job fields (set by manager at creation, read-only for employee)
    jobRole: { type: String },
    // Designation — the person's job TITLE (e.g. "Field Supervisor"). Distinct
    // from jobRole/jobRoleId, which is an attendance-policy role. Free text,
    // editable by the person's manager or an admin; every change is logged in
    // models/DesignationHistory.js via utils/designationHistory.js.
    designation: { type: String, trim: true },
    department: { type: String },
    joiningDate: { type: String },

    // Client-Management module — job tags (not roles).
    // canSupervise: can be assigned as the on-site supervisor for a pickup.
    // canCoordinate: can triage incoming client pickup requests (typically Admin/Manager only).
    canSupervise: { type: Boolean, default: false },
    canCoordinate: { type: Boolean, default: false },

    // One-time in-app review gate. Flipped true once the user submits their
    // mandatory review (see models/AppReview.js) so the popup never re-appears.
    hasReviewed: { type: Boolean, default: false },

    // Payroll module — another job tag, in the same spirit as the two above.
    // An employee an admin has assigned as the payroll accountant prepares and
    // calculates runs, exports the bank file and records payments, through
    // their ordinary employee login. There is no separate accountant account.
    //
    // Approving stays with admins, so maker–checker survives: the control is
    // that one person must not approve their own work, not that the preparer
    // holds a different kind of credential.
    canPreparePayroll: { type: Boolean, default: false },
    payrollAssignedAt: { type: Date },
    payrollAssignedByName: { type: String, trim: true },
  },
  { timestamps: true }
);

// Always trim the password before hashing and comparing. Without this, a single
// stray trailing space / newline (introduced by copy-paste in the admin form,
// autofill, or mobile autocorrect) gets baked into the hash and the user is
// then locked out when they type the "clean" version. Symmetric trim on both
// hash and compare keeps the comparison stable regardless of where the value
// originated.
employeeSchema.pre("save", async function () {
  if (!this.isModified("password")) return;
  const cleaned = String(this.password ?? "").trim();
  if (!cleaned) throw new Error("Password cannot be empty or whitespace-only");
  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(cleaned, salt);

  // Stamped one second in the PAST on purpose. A JWT's `iat` has whole-second
  // precision, so a token minted in the same second as this save would compare
  // as "issued before the password changed" and be rejected the instant it was
  // handed out. Same reasoning as the Client model.
  this.passwordChangedAt = new Date(Date.now() - 1000);
});

employeeSchema.methods.comparePassword = async function (candidatePassword) {
  const cleaned = String(candidatePassword ?? "").trim();
  if (!cleaned || !this.password) return false;
  return await bcrypt.compare(cleaned, this.password);
};

module.exports = mongoose.model("Employee", employeeSchema);
