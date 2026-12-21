/**
 * No-login web-link live tracking (freelance driver).
 *
 * Flow under test:
 *   agent issues a track-link → mints a tokenized URL (hash stored, raw only in
 *   the URL) → driver's page POSTs GPS points to the PUBLIC token-gated ingest →
 *   client live view renders the trail → driver (or completion) ends it.
 */
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

jest.mock("../utils/push", () => ({
    sendPush: jest.fn().mockResolvedValue({}),
    notifyIfEnabled: jest.fn().mockResolvedValue({}),
}));
jest.mock("../utils/emailService", () => ({ sendEmail: jest.fn().mockResolvedValue({}) }));
jest.mock("../utils/s3", () => ({
    uploadPickupEvidence: jest.fn().mockResolvedValue({ key: "evidence/x.jpg", bucket: "test" }),
    uploadCheckinPhoto: jest.fn().mockResolvedValue({ key: "k", bucket: "b" }),
    uploadFile: jest.fn().mockResolvedValue({ key: "k", bucket: "b" }),
    getS3Client: jest.fn(),
}));
jest.mock("../socketHandler", () => ({ getIo: () => ({ to: () => ({ emit: () => {} }) }) }));
// @react-pdf/renderer ships ESM that jest can't parse; the real Node server
// renders fine. Mock the util so the PDF-export WIRING is still tested here.
jest.mock("../utils/trailReportPdf", () => ({
    renderTrailReportPdf: jest.fn().mockResolvedValue(Buffer.from("%PDF-1.4 mock trail report")),
}));

const Pickup = require("../models/Pickup");
const Client = require("../models/Client");
const Admin = require("../models/Admin");
const Employee = require("../models/Employee");
const Manager = require("../models/Manager");

const supervisor = require("../controllers/supervisorPickupController");
const trip = require("../controllers/tripTrackController");
const clientPickups = require("../controllers/clientPortalPickupController");
const adminPickups = require("../controllers/adminPickupController");

let mongod;

function mockRes() {
    const res = {
        statusCode: 200,
        body: null,
        headers: {},
        status(code) { res.statusCode = code; return res; },
        json(data) { res.body = data; return res; },
        send(data) { res.body = data; return res; },
        end(data) { res.body = data; return res; },
        setHeader(k, v) { res.headers[String(k).toLowerCase()] = v; return res; },
    };
    return res;
}
const mockReq = (o = {}) => ({ body: {}, params: {}, query: {}, ...o });

beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    process.env.PUBLIC_APP_URL = "https://app.test";
});
afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
    delete process.env.WEBLINK_TRACKING_ENABLED;
    delete process.env.PUBLIC_APP_URL;
});

let client;
let sup;
let admin;

beforeEach(async () => {
    process.env.WEBLINK_TRACKING_ENABLED = "true";
    await Promise.all([
        Pickup.deleteMany({}), Client.deleteMany({}),
        Admin.deleteMany({}), Employee.deleteMany({}), Manager.deleteMany({}),
    ]);
    client = await Client.create({
        name: "Acme", contactName: "Ann", contactEmail: "ann@acme.com",
        contactPhone: "1", status: "active", isOnboardingComplete: true,
    });
    admin = await Admin.create({ email: "a@test.com", password: "secret123", canCoordinate: true });
    const mgr = await Manager.create({ name: "M", email: "m@test.com", password: "secret123" });
    sup = await Employee.create({
        name: "Sup", email: "s@test.com", password: "secret123", manager: mgr._id, canSupervise: true,
    });
});

const makePickup = (fields = {}) =>
    Pickup.create({
        pickupID: `PU-TEST-${Math.random().toString(16).slice(2, 8).toUpperCase()}`,
        client: client._id,
        clientNameSnapshot: client.name,
        status: "en-route",
        pipelineVersion: 1,
        supervisor: { userType: "Employee", userId: sup._id, name: "Sup" },
        ...fields,
    });

const asSupervisor = (body, params) => mockReq({ employee: sup, body, params, files: [] });
const rawFromUrl = (url) => url.split("/t/")[1];

// Issue a link for a fresh pickup and return { pickup, raw, body }.
async function issue(fields = {}, body = {}) {
    const pickup = await makePickup(fields);
    const res = mockRes();
    await supervisor.issueTrackLink(asSupervisor(body, { id: String(pickup._id) }), res);
    return { pickup, res, raw: res.body && res.body.url ? rawFromUrl(res.body.url) : null };
}

describe("issueTrackLink (agent side)", () => {
    test("is blocked when the feature flag is off", async () => {
        process.env.WEBLINK_TRACKING_ENABLED = "false";
        const { res } = await issue();
        expect(res.statusCode).toBe(403);
    });

    test("mints a link, stores only the token HASH, sets weblink mode + window", async () => {
        const { pickup, res, raw } = await issue({}, { driverName: "Ravi", driverPhone: "+919999999999" });
        expect(res.statusCode).toBe(200);
        expect(res.body.url).toMatch(/^https:\/\/app\.test\/t\/.+/);
        expect(raw.length).toBeGreaterThanOrEqual(20);

        const saved = await Pickup.findById(pickup._id);
        expect(saved.tracking.mode).toBe("weblink");
        // Raw secret never persisted — only its sha256 hash.
        expect(saved.tracking.token).toBe(Pickup.hashTrackToken(raw));
        expect(saved.tracking.token).not.toBe(raw);
        expect(saved.tracking.startedAt).toBeTruthy();
        expect(new Date(saved.tracking.tokenExpiresAt).getTime()).toBeGreaterThan(Date.now());
        expect(saved.driver.name).toBe("Ravi");
        expect(saved.driver.phone).toBe("+919999999999");
        expect(Pickup.isTrackingLive(saved)).toBe(true);
    });

    test("refuses once the run is over (e.g. closed)", async () => {
        const { res } = await issue({ status: "closed", pipelineVersion: 2 });
        expect(res.statusCode).toBe(409);
    });

    test("can be issued at 'accepted' (dispatch the driver before departure)", async () => {
        const { res } = await issue({ status: "accepted" });
        expect(res.statusCode).toBe(200);
        expect(res.body.url).toMatch(/\/t\//);
    });
});

describe("public ingest (driver side, no auth)", () => {
    test("context resolves by raw token and reports active", async () => {
        const { raw } = await issue();
        const res = mockRes();
        await trip.getTripContext(mockReq({ params: { token: raw } }), res);
        expect(res.statusCode).toBe(200);
        expect(res.body.active).toBe(true);
        expect(res.body.points).toBe(0);
    });

    test("ping stores a point; too-soon second ping is accepted but not stored", async () => {
        const { pickup, raw } = await issue();

        const r1 = mockRes();
        await trip.ping(mockReq({ params: { token: raw }, body: { lat: 17.44, lng: 78.39, accuracy: 25 } }), r1);
        expect(r1.statusCode).toBe(200);
        expect(r1.body.stored).toBe(true);
        expect(r1.body.points).toBe(1);

        const r2 = mockRes();
        await trip.ping(mockReq({ params: { token: raw }, body: { lat: 17.45, lng: 78.40 } }), r2);
        expect(r2.body.stored).toBe(false); // within MIN_POINT_GAP

        const saved = await Pickup.findById(pickup._id);
        expect(saved.tracking.trail).toHaveLength(1);
        expect(saved.tracking.trail[0].acc).toBe(25);
    });

    test("bad coordinates are rejected", async () => {
        const { raw } = await issue();
        const res = mockRes();
        await trip.ping(mockReq({ params: { token: raw }, body: { lat: "x" } }), res);
        expect(res.statusCode).toBe(400);
    });

    test("an unknown / invalid token is a 404 (leaked-link safe)", async () => {
        await issue();
        const res = mockRes();
        await trip.ping(mockReq({ params: { token: "not-a-real-token-xxxxxxxx" }, body: { lat: 1, lng: 1 } }), res);
        expect(res.statusCode).toBe(404);
    });
});

describe("client live view + end of trip", () => {
    test("client getTracking renders the weblink trail", async () => {
        const { pickup, raw } = await issue();
        await trip.ping(mockReq({ params: { token: raw }, body: { lat: 17.44, lng: 78.39 } }), mockRes());

        const res = mockRes();
        await clientPickups.getTracking(mockReq({ client, params: { id: String(pickup._id) } }), res);
        expect(res.body.active).toBe(true);
        expect(res.body.mode).toBe("weblink");
        expect(res.body.trail).toHaveLength(1);
        expect(res.body.last.lat).toBe(17.44);
    });

    test("after the driver stops, the link goes inert (410) and client sees inactive", async () => {
        const { pickup, raw } = await issue();
        const stop = mockRes();
        await trip.stopShare(mockReq({ params: { token: raw } }), stop);
        expect(stop.statusCode).toBe(200);

        // ping now refused — tracking window ended
        const p = mockRes();
        await trip.ping(mockReq({ params: { token: raw }, body: { lat: 1, lng: 1 } }), p);
        expect(p.statusCode).toBe(410);

        const cv = mockRes();
        await clientPickups.getTracking(mockReq({ client, params: { id: String(pickup._id) } }), cv);
        expect(cv.body.active).toBe(false);

        const saved = await Pickup.findById(pickup._id);
        expect(saved.tracking.endedAt).toBeTruthy();
    });

    test("completing the pickup auto-ends an active weblink trail", async () => {
        const { pickup, raw } = await issue({ status: "picked-up" });
        await trip.ping(mockReq({ params: { token: raw }, body: { lat: 17.44, lng: 78.39 } }), mockRes());

        // Advance to a non-active status via the supervisor status machine.
        const res = mockRes();
        await supervisor.updatePickupStatus(
            asSupervisor({ status: "at-facility" }, { id: String(pickup._id) }),
            res
        );
        const saved = await Pickup.findById(pickup._id);
        expect(saved.tracking.endedAt).toBeTruthy();
        expect(Pickup.isTrackingLive(saved)).toBe(false);
    });
});

describe("history export (admin)", () => {
    // Seed two points directly (bypasses the ingest min-gap timing).
    async function withTrail(status = "en-route") {
        const { pickup } = await issue({ status });
        await Pickup.updateOne({ _id: pickup._id }, {
            $set: {
                "tracking.trail": [
                    { lat: 17.44, lng: 78.39, acc: 20, at: new Date(Date.now() - 120000) },
                    { lat: 17.45, lng: 78.40, acc: 18, at: new Date() },
                ],
            },
        });
        return pickup;
    }
    const adminReq = (id, query) => mockReq({ admin, params: { id: String(id) }, query });

    test("CSV export", async () => {
        const pickup = await withTrail();
        const res = mockRes();
        await adminPickups.exportTrail(adminReq(pickup._id, { format: "csv" }), res);
        expect(res.statusCode).toBe(200);
        expect(res.headers["content-type"]).toMatch(/csv/);
        expect(res.body).toMatch(/latitude,longitude/);
        expect(res.body).toMatch(/17\.44/);
    });

    test("GPX export", async () => {
        const pickup = await withTrail();
        const res = mockRes();
        await adminPickups.exportTrail(adminReq(pickup._id, { format: "gpx" }), res);
        expect(res.headers["content-type"]).toMatch(/gpx/);
        expect(res.body).toContain("<gpx");
        expect(res.body).toContain('trkpt lat="17.44"');
    });

    test("PDF export returns a PDF buffer", async () => {
        const pickup = await withTrail();
        const res = mockRes();
        await adminPickups.exportTrail(adminReq(pickup._id, { format: "pdf" }), res);
        expect(res.headers["content-type"]).toBe("application/pdf");
        expect(Buffer.isBuffer(res.body)).toBe(true);
        expect(res.body.slice(0, 5).toString()).toBe("%PDF-");
    });

    test("CSV with no points is a 404", async () => {
        const { pickup } = await issue();
        const res = mockRes();
        await adminPickups.exportTrail(adminReq(pickup._id, { format: "csv" }), res);
        expect(res.statusCode).toBe(404);
    });
});

describe("live fleet (admin)", () => {
    test("lists only pickups currently sharing live", async () => {
        const live = await issue(); // active weblink
        await trip.ping(mockReq({ params: { token: live.raw }, body: { lat: 17.44, lng: 78.39 } }), mockRes());
        // A second pickup with tracking stopped — must NOT appear.
        const ended = await issue();
        await trip.stopShare(mockReq({ params: { token: ended.raw } }), mockRes());

        const res = mockRes();
        await adminPickups.getLiveFleet(mockReq({ admin }), res);
        expect(res.statusCode).toBe(200);
        const ids = res.body.fleet.map((f) => String(f.pickupId));
        expect(ids).toContain(String(live.pickup._id));
        expect(ids).not.toContain(String(ended.pickup._id));
        const row = res.body.fleet.find((f) => String(f.pickupId) === String(live.pickup._id));
        expect(row.mode).toBe("weblink");
        expect(row.last).toBeTruthy();
        expect(row.last.lat).toBe(17.44);
    });
});
