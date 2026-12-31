/**
 * Designation (job title) — editable by manager (own team) and admin (anyone),
 * separate from jobRole, with an append-only change history.
 *
 * Covers:
 *   - manager sets/changes an own-team employee's designation (+ history, actor Manager)
 *   - manager cannot touch an employee outside their team (404, no history)
 *   - admin sets an employee's and a manager's designation (+ history, actor Admin)
 *   - a no-op (same value) writes no history row
 *   - history endpoints are correctly role-scoped (admin / manager-team / self)
 */
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

jest.mock("../utils/push", () => ({
    sendPush: jest.fn().mockResolvedValue({}),
    notifyIfEnabled: jest.fn().mockResolvedValue({}),
}));
jest.mock("../utils/s3", () => ({ uploadFile: jest.fn() }));

const Employee = require("../models/Employee");
const Manager = require("../models/Manager");
const DesignationHistory = require("../models/DesignationHistory");
const profile = require("../controllers/profileController");
const history = require("../controllers/designationController");

function mockRes() {
    const res = {
        statusCode: 200,
        body: null,
        status(code) { res.statusCode = code; return res; },
        json(data) { res.body = data; return res; },
    };
    return res;
}
const mockReq = (o = {}) => ({ body: {}, params: {}, query: {}, ...o });

let mongod;
beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
});
afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
});

let manager, otherManager, employee, admin;
beforeEach(async () => {
    await Promise.all([
        Employee.deleteMany({}),
        Manager.deleteMany({}),
        DesignationHistory.deleteMany({}),
    ]);
    manager = await Manager.create({ name: "Meena Rao", email: "meena@x.com", password: "pw123456" });
    otherManager = await Manager.create({ name: "Other Mgr", email: "other@x.com", password: "pw123456" });
    employee = await Employee.create({ name: "Anjali Verma", email: "anjali@x.com", password: "pw123456", manager: manager._id });
    admin = { _id: new mongoose.Types.ObjectId(), name: "Admin User", email: "admin@x.com" };
});

const historyRows = (person, personType) =>
    DesignationHistory.find({ person, personType }).sort({ createdAt: 1 }).lean();

describe("Manager edits own team's designation", () => {
    test("sets designation + logs one history row with Manager actor", async () => {
        const req = mockReq({ manager, params: { id: String(employee._id) }, body: { designation: "Field Supervisor" } });
        const res = mockRes();
        await profile.updateEmployeeProfileByManager(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body.designation).toBe("Field Supervisor");

        const rows = await historyRows(employee._id, "Employee");
        expect(rows).toHaveLength(1);
        expect(rows[0].previousDesignation).toBe("");
        expect(rows[0].designation).toBe("Field Supervisor");
        expect(rows[0].changedBy.userType).toBe("Manager");
        expect(rows[0].changedBy.name).toBe("Meena Rao");
    });

    test("changing it again logs a second row with the correct previous value", async () => {
        for (const d of ["Field Supervisor", "Senior Supervisor"]) {
            const res = mockRes();
            await profile.updateEmployeeProfileByManager(
                mockReq({ manager, params: { id: String(employee._id) }, body: { designation: d } }), res);
        }
        const rows = await historyRows(employee._id, "Employee");
        expect(rows).toHaveLength(2);
        expect(rows[1].previousDesignation).toBe("Field Supervisor");
        expect(rows[1].designation).toBe("Senior Supervisor");
    });

    test("re-saving the same designation writes no new history row", async () => {
        for (let i = 0; i < 2; i++) {
            await profile.updateEmployeeProfileByManager(
                mockReq({ manager, params: { id: String(employee._id) }, body: { designation: "Driver" } }), mockRes());
        }
        const rows = await historyRows(employee._id, "Employee");
        expect(rows).toHaveLength(1);
    });

    test("cannot edit an employee outside the team (404, no change, no history)", async () => {
        const res = mockRes();
        await profile.updateEmployeeProfileByManager(
            mockReq({ manager: otherManager, params: { id: String(employee._id) }, body: { designation: "Hacked" } }), res);
        expect(res.statusCode).toBe(404);

        const fresh = await Employee.findById(employee._id).lean();
        expect(fresh.designation == null || fresh.designation === "").toBe(true);
        expect(await DesignationHistory.countDocuments({ person: employee._id })).toBe(0);
    });
});

describe("Admin edits anyone's designation", () => {
    test("admin sets an employee's designation (+ history, Admin actor)", async () => {
        const res = mockRes();
        await profile.updateEmployeeProfileByAdmin(
            mockReq({ admin, params: { id: String(employee._id) }, body: { designation: "Accounts Executive" } }), res);
        expect(res.statusCode).toBe(200);
        expect(res.body.designation).toBe("Accounts Executive");

        const rows = await historyRows(employee._id, "Employee");
        expect(rows).toHaveLength(1);
        expect(rows[0].changedBy.userType).toBe("Admin");
        expect(rows[0].changedBy.name).toBe("Admin User");
    });

    test("admin sets a manager's designation (+ history)", async () => {
        const res = mockRes();
        await profile.updateManagerProfileByAdmin(
            mockReq({ admin, params: { id: String(manager._id) }, body: { designation: "Operations Head" } }), res);
        expect(res.statusCode).toBe(200);
        expect(res.body.designation).toBe("Operations Head");

        const rows = await historyRows(manager._id, "Manager");
        expect(rows).toHaveLength(1);
        expect(rows[0].changedBy.userType).toBe("Admin");
    });
});

describe("History endpoints are role-scoped", () => {
    beforeEach(async () => {
        await profile.updateEmployeeProfileByManager(
            mockReq({ manager, params: { id: String(employee._id) }, body: { designation: "Field Supervisor" } }), mockRes());
    });

    test("admin reads any employee's history", async () => {
        const res = mockRes();
        await history.adminEmployeeHistory(mockReq({ admin, params: { id: String(employee._id) } }), res);
        expect(res.statusCode).toBe(200);
        expect(res.body.history).toHaveLength(1);
        expect(res.body.history[0].designation).toBe("Field Supervisor");
    });

    test("manager reads own team's history, 404 for another team", async () => {
        const ok = mockRes();
        await history.managerEmployeeHistory(mockReq({ manager, params: { id: String(employee._id) } }), ok);
        expect(ok.statusCode).toBe(200);
        expect(ok.body.history).toHaveLength(1);

        const denied = mockRes();
        await history.managerEmployeeHistory(mockReq({ manager: otherManager, params: { id: String(employee._id) } }), denied);
        expect(denied.statusCode).toBe(404);
    });

    test("employee reads their own history", async () => {
        const res = mockRes();
        await history.myEmployeeHistory(mockReq({ employee }), res);
        expect(res.statusCode).toBe(200);
        expect(res.body.history).toHaveLength(1);
    });
});
