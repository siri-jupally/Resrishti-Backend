const Employee = require("../models/Employee");
const Manager = require("../models/Manager");
const { applyBankChange, notifyBankChange } = require("../utils/bankAccount");
const { recordDesignationChange } = require("../utils/designationHistory");
const { uploadFile } = require("../utils/s3");
const multer = require("multer");

// Profile uploads go to S3, not the container's local disk. The backend runs in
// a Docker container that is replaced on every deploy, so anything written to
// local disk (as this used to do) is wiped the next time we ship — which is why
// older profile photos vanished. Objects are stored under the same path shape
// the app already serves them from ("uploads/profiles/..", "uploads/id-proofs/..")
// so the stored value and the public URL stay identical, and the GET /uploads/*
// route streams them straight back from S3.
const upload = multer({ storage: multer.memoryStorage() });

// Persist one in-memory uploaded file to S3 and return the stored key, which
// doubles as the value kept on the person and the path it is served under.
const persistUpload = async (file, folder) => {
    const { key } = await uploadFile({
        folder,
        // Keep the name URL-safe: the frontend builds `${API}/${key}` without
        // encoding, so spaces or odd characters would break the <img> src.
        originalName: file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_"),
        buffer: file.buffer,
        contentType: file.mimetype,
    });
    return key;
};

const PROFILE_FIELDS = [
    "name", "dateOfBirth", "gender", "bloodGroup", "phone", "personalEmail",
    "emergencyContactName", "emergencyContactPhone", "currentAddress",
    "idProofType", "idProofNumber",
];

function computeProfileComplete(user) {
    const required = ["name", "dateOfBirth", "gender", "phone", "currentAddress"];
    return required.every((f) => user[f] && String(user[f]).trim() !== "");
}


// Bank-account changes (with salary-redirect-fraud safeguards) live in
// utils/bankAccount.js so the self-service editor here and the accountant's
// payroll screen apply exactly the same audit trail and notification.

// ==================== EMPLOYEE PROFILE ====================

// POST /api/employee/profile/change-password
const employeeChangePassword = async (req, res) => {
    try {
        const { currentPassword, newPassword } = req.body;
        if (!currentPassword || !newPassword) {
            return res.status(400).json({ message: "Both currentPassword and newPassword are required" });
        }
        if (newPassword.length < 6) {
            return res.status(400).json({ message: "New password must be at least 6 characters" });
        }

        const employee = await Employee.findById(req.employee._id);
        const isMatch = await employee.comparePassword(currentPassword);
        if (!isMatch) {
            return res.status(400).json({ message: "Current password is incorrect" });
        }

        employee.password = newPassword;
        employee.isFirstLogin = false;
        await employee.save();

        res.json({ message: "Password changed successfully" });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// GET /api/employee/profile
const getEmployeeProfile = async (req, res) => {
    try {
        const employee = await Employee.findById(req.employee._id)
            .select("-password")
            .populate("manager", "name email");
        res.json(employee);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// PUT /api/employee/profile
const updateEmployeeProfile = async (req, res) => {
    try {
        const employee = await Employee.findById(req.employee._id);
        if (!employee) return res.status(404).json({ message: "Not found" });

        // Only allow updating personal fields (not job fields)
        PROFILE_FIELDS.forEach((f) => {
            if (req.body[f] !== undefined) employee[f] = req.body[f];
        });

        // Handle file uploads (persisted to S3 so they survive deploys).
        if (req.files) {
            if (req.files.profilePhoto && req.files.profilePhoto[0]) {
                employee.profilePhoto = await persistUpload(req.files.profilePhoto[0], "uploads/profiles");
            }
            if (req.files.idProofDocument && req.files.idProofDocument[0]) {
                employee.idProofDocument = await persistUpload(req.files.idProofDocument[0], "uploads/id-proofs");
            }
        }

        // Bank details are deliberately not in PROFILE_FIELDS: they need the
        // change history and the notification, so they go through here.
        const bankChanged = applyBankChange(employee, req.body.bank, employee.name);

        employee.isProfileComplete = computeProfileComplete(employee);
        await employee.save();
        if (bankChanged) await notifyBankChange(employee);

        const updated = await Employee.findById(employee._id)
            .select("-password")
            .populate("manager", "name email");
        res.json(updated);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// ==================== MANAGER PROFILE ====================

// POST /api/manager/profile/change-password
const managerChangePassword = async (req, res) => {
    try {
        const { currentPassword, newPassword } = req.body;
        if (!currentPassword || !newPassword) {
            return res.status(400).json({ message: "Both currentPassword and newPassword are required" });
        }
        if (newPassword.length < 6) {
            return res.status(400).json({ message: "New password must be at least 6 characters" });
        }

        const manager = await Manager.findById(req.manager._id);
        const isMatch = await manager.comparePassword(currentPassword);
        if (!isMatch) {
            return res.status(400).json({ message: "Current password is incorrect" });
        }

        manager.password = newPassword;
        manager.isFirstLogin = false;
        await manager.save();

        res.json({ message: "Password changed successfully" });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// GET /api/manager/profile
const getManagerProfile = async (req, res) => {
    try {
        const manager = await Manager.findById(req.manager._id).select("-password");
        res.json(manager);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// PUT /api/manager/profile
const updateManagerProfile = async (req, res) => {
    try {
        const manager = await Manager.findById(req.manager._id);
        if (!manager) return res.status(404).json({ message: "Not found" });

        PROFILE_FIELDS.forEach((f) => {
            if (req.body[f] !== undefined) manager[f] = req.body[f];
        });

        if (req.files) {
            if (req.files.profilePhoto && req.files.profilePhoto[0]) {
                manager.profilePhoto = await persistUpload(req.files.profilePhoto[0], "uploads/profiles");
            }
            if (req.files.idProofDocument && req.files.idProofDocument[0]) {
                manager.idProofDocument = await persistUpload(req.files.idProofDocument[0], "uploads/id-proofs");
            }
        }

        // Bank details are deliberately not in PROFILE_FIELDS: they need the
        // change history and the notification, so they go through here.
        const bankChanged = applyBankChange(manager, req.body.bank, manager.name);

        manager.isProfileComplete = computeProfileComplete(manager);
        await manager.save();
        if (bankChanged) await notifyBankChange(manager);

        const updated = await Manager.findById(manager._id).select("-password");
        res.json(updated);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// ==================== MANAGER VIEWING EMPLOYEE PROFILES ====================

// GET /api/manager/employees/:id/profile
const getEmployeeProfileByManager = async (req, res) => {
    try {
        // A manager has no business with their team's salary accounts — that
        // is between the employee, the accountant and payroll. Excluded here
        // rather than masked, so it cannot leak through a later field addition.
        const employee = await Employee.findOne({
            _id: req.params.id,
            manager: req.manager._id,
        })
            .select("-password -bank -bankHistory -bankUpdatedAt")
            .populate("manager", "name email");
        if (!employee) return res.status(404).json({ message: "Employee not found" });
        res.json(employee);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// PATCH /api/manager/employees/:id/profile (manager can edit job fields)
const updateEmployeeProfileByManager = async (req, res) => {
    try {
        const employee = await Employee.findOne({
            _id: req.params.id,
            manager: req.manager._id,
        });
        if (!employee) return res.status(404).json({ message: "Employee not found" });

        const { jobRole, department, joiningDate, designation } = req.body;
        const prevDesignation = employee.designation;
        if (jobRole !== undefined) employee.jobRole = jobRole;
        if (department !== undefined) employee.department = department;
        if (joiningDate !== undefined) employee.joiningDate = joiningDate;
        if (designation !== undefined) employee.designation = designation;
        await employee.save();

        if (designation !== undefined) {
            await recordDesignationChange({
                person: employee._id, personType: "Employee",
                from: prevDesignation, to: employee.designation,
                actor: { userType: "Manager", userId: req.manager._id, name: req.manager.name || req.manager.email },
            });
        }

        const updated = await Employee.findById(employee._id)
            .select("-password").populate("manager", "name email");
        res.json(updated);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// ==================== ADMIN VIEWING/EDITING ANY PROFILE ====================

// GET /api/admin/employees/:id/profile
const getEmployeeProfileByAdmin = async (req, res) => {
    try {
        const employee = await Employee.findById(req.params.id)
            .select("-password").populate("manager", "name email");
        if (!employee) return res.status(404).json({ message: "Employee not found" });
        res.json(employee);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// PATCH /api/admin/employees/:id/profile
const updateEmployeeProfileByAdmin = async (req, res) => {
    try {
        const employee = await Employee.findById(req.params.id);
        if (!employee) return res.status(404).json({ message: "Employee not found" });

        const prevDesignation = employee.designation;
        const allFields = [...PROFILE_FIELDS, "jobRole", "designation", "department", "joiningDate"];
        allFields.forEach((f) => {
            if (req.body[f] !== undefined) employee[f] = req.body[f];
        });

        // An admin can correct a bank account too — for somebody who cannot get
        // into the app, say. The history records who did it either way.
        const bankChanged = applyBankChange(employee, req.body.bank, "Administrator");

        employee.isProfileComplete = computeProfileComplete(employee);
        await employee.save();
        if (bankChanged) await notifyBankChange(employee);

        if (req.body.designation !== undefined) {
            await recordDesignationChange({
                person: employee._id, personType: "Employee",
                from: prevDesignation, to: employee.designation,
                actor: { userType: "Admin", userId: req.admin._id, name: req.admin.name || req.admin.email },
            });
        }

        const updated = await Employee.findById(employee._id)
            .select("-password").populate("manager", "name email");
        res.json(updated);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// GET /api/admin/managers/:id/profile
const getManagerProfileByAdmin = async (req, res) => {
    try {
        const manager = await Manager.findById(req.params.id).select("-password");
        if (!manager) return res.status(404).json({ message: "Manager not found" });
        res.json(manager);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// PATCH /api/admin/managers/:id/profile
const updateManagerProfileByAdmin = async (req, res) => {
    try {
        const manager = await Manager.findById(req.params.id);
        if (!manager) return res.status(404).json({ message: "Manager not found" });

        const prevDesignation = manager.designation;
        const allFields = [...PROFILE_FIELDS, "jobRole", "designation", "department", "joiningDate"];
        allFields.forEach((f) => {
            if (req.body[f] !== undefined) manager[f] = req.body[f];
        });

        // An admin can correct a bank account too — for somebody who cannot get
        // into the app, say. The history records who did it either way.
        const bankChanged = applyBankChange(manager, req.body.bank, "Administrator");

        manager.isProfileComplete = computeProfileComplete(manager);
        await manager.save();
        if (bankChanged) await notifyBankChange(manager);

        if (req.body.designation !== undefined) {
            await recordDesignationChange({
                person: manager._id, personType: "Manager",
                from: prevDesignation, to: manager.designation,
                actor: { userType: "Admin", userId: req.admin._id, name: req.admin.name || req.admin.email },
            });
        }

        const updated = await Manager.findById(manager._id).select("-password");
        res.json(updated);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

module.exports = {
    upload,
    employeeChangePassword,
    getEmployeeProfile,
    updateEmployeeProfile,
    managerChangePassword,
    getManagerProfile,
    updateManagerProfile,
    getEmployeeProfileByManager,
    updateEmployeeProfileByManager,
    getEmployeeProfileByAdmin,
    updateEmployeeProfileByAdmin,
    getManagerProfileByAdmin,
    updateManagerProfileByAdmin,
};
