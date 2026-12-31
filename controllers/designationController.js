/*
  designationController — read the designation (job-title) change history.

  Rows are written by utils/designationHistory.js from the edit paths; this only
  reads them. Access mirrors who may edit a person:
    - Admin:   any employee or manager.
    - Manager: an employee on their own team only.
    - Self:    a person's own history (shown on their profile).
*/
const mongoose = require("mongoose");
const DesignationHistory = require("../models/DesignationHistory");
const Employee = require("../models/Employee");

const serialize = (rows) =>
    rows.map((r) => ({
        _id: r._id,
        designation: r.designation || "",
        previousDesignation: r.previousDesignation || "",
        changedBy: r.changedBy
            ? { userType: r.changedBy.userType || null, name: r.changedBy.name || null }
            : null,
        reason: r.reason || null,
        at: r.createdAt,
    }));

const fetchHistory = (person, personType) =>
    DesignationHistory.find({ person, personType }).sort({ createdAt: -1 }).lean();

// Admin — any person. `personType` fixed by which route calls this.
const adminHistory = (personType) => async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(400).json({ message: "Invalid id" });
        }
        const rows = await fetchHistory(req.params.id, personType);
        res.json({ history: serialize(rows) });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// Manager — only an employee on their own team.
const managerEmployeeHistory = async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(400).json({ message: "Invalid id" });
        }
        const emp = await Employee.findOne({ _id: req.params.id, manager: req.manager._id })
            .select("_id").lean();
        if (!emp) return res.status(404).json({ message: "Employee not found" });
        const rows = await fetchHistory(emp._id, "Employee");
        res.json({ history: serialize(rows) });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// Self — the caller's own history.
const myEmployeeHistory = async (req, res) => {
    try {
        const rows = await fetchHistory(req.employee._id, "Employee");
        res.json({ history: serialize(rows) });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};
const myManagerHistory = async (req, res) => {
    try {
        const rows = await fetchHistory(req.manager._id, "Manager");
        res.json({ history: serialize(rows) });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

module.exports = {
    adminEmployeeHistory: adminHistory("Employee"),
    adminManagerHistory: adminHistory("Manager"),
    managerEmployeeHistory,
    myEmployeeHistory,
    myManagerHistory,
};
