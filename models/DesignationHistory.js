/*
  DesignationHistory — an append-only log of every change to a person's
  designation (job title): the new value, the value it replaced, who changed it
  and when.

  Modeled on models/PayrollAudit.js: append-only by convention — nothing in the
  codebase updates or deletes a row; a correction is another row. Kept in its
  own collection (rather than embedded on the person) so the person document
  stays small and the history is queryable on its own.
*/
const mongoose = require("mongoose");

const designationHistorySchema = new mongoose.Schema(
    {
        // The person whose title changed. `personType` names the collection the
        // id belongs to, so the same log serves employees and managers.
        person: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
        personType: { type: String, enum: ["Employee", "Manager"], required: true },

        designation: { type: String, default: "" },        // the new title
        previousDesignation: { type: String, default: "" }, // the title it replaced

        // Who made the change. Denormalised name so the log stays readable after
        // the actor's account is gone.
        changedBy: {
            userType: { type: String, enum: ["Admin", "Manager", "System"] },
            userId: mongoose.Schema.Types.ObjectId,
            name: String,
            _id: false,
        },

        reason: String,
    },
    { timestamps: true }
);

designationHistorySchema.index({ person: 1, personType: 1, createdAt: -1 });

module.exports = mongoose.model("DesignationHistory", designationHistorySchema);
