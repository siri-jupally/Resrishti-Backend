/*
  Attendance Controller (Employee-facing)

  Purpose:
  - Handles employee attendance operations:
    - checkIn: POST /api/employee/attendance/checkin
    - checkOut: POST /api/employee/attendance/checkout
    - getToday: GET /api/employee/attendance/today
    - getCalendar: GET /api/employee/attendance/calendar
    - submitCorrection: POST /api/employee/attendance/correction
    - getCorrections: GET /api/employee/attendance/corrections
    - getLeaves: GET /api/employee/leaves
    - applyLeave: POST /api/employee/leaves

  Notes:
  - Geo-boundary validation uses Haversine formula.
  - Working hours are auto-calculated on checkout.
*/
const Attendance = require("../models/Attendance");
const AttendancePolicy = require("../models/AttendancePolicy");
const CorrectionRequest = require("../models/CorrectionRequest");
const Leave = require("../models/Leave");
const Manager = require("../models/Manager");
const Admin = require("../models/Admin");
const multer = require("multer");
const { sendPush, notifyIfEnabled } = require("../utils/push");
const { uploadCheckinPhoto } = require("../utils/s3");
const { isWeekOff } = require("../utils/attendanceDays");
const { checkWorkModeAllowed, getWorkModeUsage } = require("../utils/workModeGuard");
const { checkModePermitted, resolveAllowedWorkModes } = require("../utils/workModePermissions");

// In-memory multer for the check-in selfie. We only accept a live JPEG capture
// from the browser (camera-only on the client); cap to 5 MB to bound abuse.
const checkInUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (!/^image\/(jpeg|png|webp)$/i.test(file.mimetype)) {
            return cb(new Error("Only image/jpeg, image/png, image/webp allowed"));
        }
        cb(null, true);
    },
}).single("photo");

// Haversine distance in meters between two lat/lng points
function haversineDistance(lat1, lng1, lat2, lng2) {
    const R = 6371000; // Earth's radius in meters
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Get today's date as YYYY-MM-DD string
function getTodayStr() {
    const now = new Date();
    return now.toISOString().split("T")[0];
}

// Parse HH:MM time string to { hours, minutes }
function parseTime(timeStr) {
    const [h, m] = timeStr.split(":").map(Number);
    return { hours: h, minutes: m };
}

// POST /api/employee/attendance/checkin
const checkIn = async (req, res) => {
    try {
        // Live camera capture is mandatory — block check-in if no photo file present.
        if (!req.file || !req.file.buffer) {
            return res.status(400).json({ message: "Check-in photo is required" });
        }
        const { lat, lng, address, workMode, wfhTaskSummary } = req.body;
        const employeeId = req.employee._id;
        const today = getTodayStr();

        // Fetch policy first — needed to know if multiple check-ins are allowed
        const policy = await AttendancePolicy.findOne();
        const allowMultiple = policy?.allowMultipleCheckIns === true;
        console.log("[EmployeeCheckIn] allowMultiple:", allowMultiple, "policy.allowMultipleCheckIns:", policy?.allowMultipleCheckIns);

        // Check if already checked in today
        const existing = await Attendance.findOne({ employee: employeeId, date: today });
        if (existing && existing.checkIn && existing.checkIn.time) {
            console.log("[EmployeeCheckIn] Existing record. checkIn:", !!existing.checkIn?.time, "checkOut:", !!existing.checkOut?.time, "sessions:", existing.sessions?.length || 0);
            if (!allowMultiple) {
                return res.status(400).json({ message: "Already checked in today" });
            }
            const sessionsArr = existing.sessions || [];
            const lastSession = sessionsArr[sessionsArr.length - 1];
            const lastSessionOpen = lastSession && lastSession.checkIn?.time && !lastSession.checkOut?.time;
            const legacyOpen = sessionsArr.length === 0 && existing.checkIn?.time && !existing.checkOut?.time;
            if (lastSessionOpen || legacyOpen) {
                return res.status(400).json({ message: "Please check out from your current session first" });
            }
        }
        // Enforce the remote-work policy BEFORE anything is written or the
        // selfie is uploaded. Blocking here is the whole point: once a record
        // exists the day has effectively been claimed.
        const requestedWorkMode = workMode || req.employee.defaultWorkMode || "WFO";

        // Is this mode available to this person at all? Set by admin through
        // job roles / individual overrides. Checked before the org-wide policy
        // so someone whose role has no remote option is told that, rather than
        // being asked to request approval for something they can never use.
        const denied = await checkModePermitted(req.employee, requestedWorkMode);
        if (denied) {
            return res.status(denied.status).json({
                message: denied.message,
                allowedWorkModes: denied.allowedWorkModes,
            });
        }

        // Office-biometric lock: a person flagged "office check-in must be
        // biometric" cannot use the app for an office (WFO) day — they punch the
        // fingerprint device instead. Approved WFH/remote days (gated below and
        // geofenced to home) still work through the app.
        if (req.employee.officeCheckinRequiresBiometric && requestedWorkMode === "WFO") {
            return res.status(403).json({
                code: "biometric_required",
                message:
                    "Office check-in must be done at the fingerprint device. The app works only on an approved work-from-home day.",
            });
        }

        const modeCheck = await checkWorkModeAllowed({
            policy,
            Attendance,
            employeeId,
            workMode: requestedWorkMode,
            date: today,
        });
        if (!modeCheck.allowed) {
            return res.status(modeCheck.status).json({ message: modeCheck.message });
        }

        let locationWithinBoundary = null;
        // "No GPS at all" is distinct from "confirmed outside the office". Both
        // wait for approval, but only the second is genuinely away from premises;
        // this flag keeps the first from being mislabelled downstream (#13).
        let locationMissing = false;
        let isLateCheckIn = false;

        if (lat !== undefined && lng !== undefined) {
            // Check against office locations (for WFO) or home location (for WFH)
            const effectiveWorkMode = workMode || req.employee.defaultWorkMode || "WFO";

            if (effectiveWorkMode === "WFO" && policy && policy.officeLocations.length > 0) {
                locationWithinBoundary = policy.officeLocations.some((loc) => {
                    const dist = haversineDistance(lat, lng, loc.lat, loc.lng);
                    return dist <= loc.radiusMeters;
                });
            } else if (effectiveWorkMode === "WFH" && req.employee.homeLocation) {
                const homeLat = req.employee.homeLocation.lat;
                const homeLng = req.employee.homeLocation.lng;
                if (homeLat && homeLng) {
                    const dist = haversineDistance(lat, lng, homeLat, homeLng);
                    locationWithinBoundary = dist <= 500; // 500m radius for home
                }
            } else if (effectiveWorkMode === "remote") {
                locationWithinBoundary = true; // Remote always accepted
            }
        }

        // An office check-in that can't be verified as on premises (no GPS sent)
        // is treated as out of premises whenever offices are configured. It used
        // to be auto-approved, so switching location off bypassed the geofence.
        // Out-of-premises days wait for a manager or admin and do not count
        // toward hours until approved (utils/attendanceCounting.js).
        if (
            requestedWorkMode === "WFO" &&
            locationWithinBoundary === null &&
            policy?.officeLocations?.length > 0
        ) {
            locationWithinBoundary = false;
            locationMissing = true; // no location captured, not "outside premises"
        }

        // Admin toggle: when out-of-premises office check-in is switched off,
        // refuse it here — before the selfie upload or any record is written —
        // instead of saving it for approval. Applies to additional sessions too.
        if (
            requestedWorkMode === "WFO" &&
            locationWithinBoundary === false &&
            policy?.allowOutOfPremisesOfficeCheckIn === false
        ) {
            const noLocation = lat === undefined || lng === undefined || lat === "" || lng === "";
            return res.status(403).json({
                code: noLocation ? "location_required" : "outside_premises",
                message: noLocation
                    ? "Turn on location to check in at the office. We couldn't confirm you're on site."
                    : "You're outside office premises. Office check-in is only allowed on site.",
            });
        }

        // Check for late check-in
        if (policy && policy.checkInStartTime) {
            const now = new Date();
            const { hours, minutes } = parseTime(policy.checkInStartTime);
            const threshold = new Date(now);
            threshold.setHours(hours, minutes + (policy.lateThresholdMinutes || 15), 0, 0);
            if (now > threshold) {
                isLateCheckIn = true;
            }
        }

        const effectiveWorkMode = workMode || req.employee.defaultWorkMode || "WFO";
        const now = new Date();

        // Upload selfie to S3 (under `checkin-photos/` — auto-expires after 7 days
        // via the bucket lifecycle rule applied by scripts/apply-checkin-photo-lifecycle.js).
        let photo;
        try {
            photo = await uploadCheckinPhoto({
                role: "employee",
                userId: String(employeeId),
                buffer: req.file.buffer,
                contentType: req.file.mimetype || "image/jpeg",
            });
        } catch (uploadErr) {
            console.error("Check-in photo upload failed:", uploadErr);
            return res.status(500).json({ message: "Failed to store check-in photo" });
        }

        const newCheckIn = {
            time: now,
            location: lat !== undefined ? { lat, lng, address } : undefined,
            photo,
            source: "app",
        };

        if (existing) {
            const sessionsArr = existing.sessions || [];
            const lastSessionClosed =
                sessionsArr.length > 0 &&
                !!sessionsArr[sessionsArr.length - 1].checkIn?.time &&
                !!sessionsArr[sessionsArr.length - 1].checkOut?.time;
            const legacyClosed =
                sessionsArr.length === 0 &&
                !!existing.checkIn?.time &&
                !!existing.checkOut?.time;
            const isAdditionalSession = allowMultiple && (legacyClosed || lastSessionClosed);

            if (isAdditionalSession) {
                if (sessionsArr.length === 0) {
                    const ci = existing.checkIn?.toObject ? existing.checkIn.toObject() : existing.checkIn;
                    const co = existing.checkOut?.toObject ? existing.checkOut.toObject() : existing.checkOut;
                    existing.sessions.push({ checkIn: ci, checkOut: co });
                }
                existing.sessions.push({ checkIn: newCheckIn });
                // Sessions array is the source of truth; legacy checkOut stays as the latest checkout time.
                existing.workMode = effectiveWorkMode;
                existing.status = "present";
                // A later session from outside premises sends the whole day back
                // for approval. Previously only the first check-in set approval,
                // so one office check-in covered every later session anywhere.
                if (locationWithinBoundary === false) {
                    existing.approvalStatus = "pending";
                    existing.locationWithinBoundary = false;
                    existing.locationMissing = locationMissing;
                }
                if (wfhTaskSummary) existing.wfhTaskSummary = wfhTaskSummary;
                await existing.save();
                return res.status(200).json(existing);
            }

            // First check-in for an existing record (e.g. leave-created)
            existing.checkIn = newCheckIn;
            existing.workMode = effectiveWorkMode;
            existing.status = "present";
            existing.approvalStatus = locationWithinBoundary === false ? "pending" : "auto-approved";
            existing.isLateCheckIn = isLateCheckIn;
            existing.isWeekendWork = isWeekOff(today, policy);
            existing.locationWithinBoundary = locationWithinBoundary;
            existing.locationMissing = locationMissing;
            if (wfhTaskSummary) existing.wfhTaskSummary = wfhTaskSummary;
            await existing.save();
            return res.status(200).json(existing);
        }

        const attendance = await Attendance.create({
            employee: employeeId,
            date: today,
            checkIn: newCheckIn,
            workMode: effectiveWorkMode,
            status: "present",
            approvalStatus: locationWithinBoundary === false ? "pending" : "auto-approved",
            isLateCheckIn,
            isWeekendWork: isWeekOff(today, policy),
            locationWithinBoundary,
            locationMissing,
            wfhTaskSummary: wfhTaskSummary || undefined,
        });

        // Notify manager if out of boundary
        if (locationWithinBoundary === false) {
            try {
                const manager = await Manager.findById(req.employee.manager).select("pushSubscription");
                if (manager && manager.pushSubscription) {
                    await notifyIfEnabled("attendance", manager.pushSubscription, {
                        title: "⚠️ Out-of-Boundary Check-in",
                        body: `${req.employee.name} checked in from outside the designated area`,
                        icon: "/android-chrome-512x512.png",
                        data: { url: "/manager/dashboard?tab=attendance" },
                    });
                }
            } catch (pushErr) {
                console.error("Push error (attendance):", pushErr);
            }
        }

        res.status(201).json(attendance);
    } catch (err) {
        console.error("CheckIn error:", err);
        res.status(500).json({ message: err.message });
    }
};

// POST /api/employee/attendance/checkout
const checkOut = async (req, res) => {
    try {
        const { lat, lng, address, wfhTaskSummary } = req.body;
        const employeeId = req.employee._id;
        const today = getTodayStr();

        const attendance = await Attendance.findOne({ employee: employeeId, date: today });
        if (!attendance || !attendance.checkIn || !attendance.checkIn.time) {
            return res.status(400).json({ message: "No check-in found for today" });
        }

        // Office-biometric lock (see checkIn): on an office day a locked person
        // also checks out at the fingerprint device, so the whole office day is a
        // single device record. Approved WFH/remote days still check out via app.
        if (req.employee.officeCheckinRequiresBiometric && attendance.workMode === "WFO") {
            return res.status(403).json({
                code: "biometric_required",
                message:
                    "Office check-out must be done at the fingerprint device. The app works only on an approved work-from-home day.",
            });
        }

        // Find the most recent open session
        const lastSession = attendance.sessions?.[attendance.sessions.length - 1];
        const lastSessionOpen = lastSession && lastSession.checkIn?.time && !lastSession.checkOut?.time;
        const legacyOpen = attendance.checkIn?.time && !attendance.checkOut?.time && (!attendance.sessions || attendance.sessions.length === 0);

        if (!lastSessionOpen && !legacyOpen) {
            return res.status(400).json({ message: "No active session to check out from" });
        }

        const now = new Date();
        const checkOutPayload = {
            time: now,
            location: lat !== undefined ? { lat, lng, address } : undefined,
            source: "app",
        };

        // Close the active session (either the latest in the array, or the legacy single session)
        if (lastSessionOpen) {
            attendance.sessions[attendance.sessions.length - 1].checkOut = checkOutPayload;
        }
        // Always update the canonical checkOut so existing reports still see "the last checkout of the day"
        attendance.checkOut = checkOutPayload;

        // Recalculate total working hours: prefer sessions if present, else fall back to legacy single span
        let totalMs = 0;
        if (attendance.sessions && attendance.sessions.length > 0) {
            for (const s of attendance.sessions) {
                if (s.checkIn?.time && s.checkOut?.time) {
                    totalMs += new Date(s.checkOut.time) - new Date(s.checkIn.time);
                }
            }
        } else {
            totalMs = now - new Date(attendance.checkIn.time);
        }
        attendance.workingHours = Math.round((totalMs / (1000 * 60 * 60)) * 100) / 100;

        // Check for early checkout
        const policy = await AttendancePolicy.findOne();
        if (policy && policy.checkOutMinTime) {
            const { hours, minutes } = parseTime(policy.checkOutMinTime);
            const minCheckout = new Date(now);
            minCheckout.setHours(hours, minutes, 0, 0);
            if (now < minCheckout) {
                attendance.isEarlyCheckOut = true;
            }
        }

        // Determine half-day vs present status from the EXPLICIT threshold field
        // (`halfDayThresholdHours`). Previously this used `workingHoursPerDay / 2`,
        // which silently broke when the admin set workingHoursPerDay to 24 — half
        // a 24-hour day is 12 hours, and an 11.7h day got misflagged as half-day.
        // Also flip back to "present" when above threshold so a corrected/longer
        // session clears a prior half-day marking.
        if (policy && attendance.status !== "leave" && attendance.status !== "holiday" && attendance.status !== "weekend") {
            const threshold = policy.halfDayThresholdHours || 4;
            attendance.status = attendance.workingHours < threshold ? "half-day" : "present";
        }

        if (wfhTaskSummary) {
            attendance.wfhTaskSummary = wfhTaskSummary;
        }

        await attendance.save();
        res.json(attendance);
    } catch (err) {
        console.error("CheckOut error:", err);
        res.status(500).json({ message: err.message });
    }
};

// GET /api/employee/attendance/today
const getToday = async (req, res) => {
    try {
        const today = getTodayStr();
        const attendance = await Attendance.findOne({
            employee: req.employee._id,
            date: today,
        });
        res.json(attendance || { date: today, status: null });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// GET /api/employee/attendance/calendar?month=3&year=2026
const getCalendar = async (req, res) => {
    try {
        const month = parseInt(req.query.month) || new Date().getMonth() + 1;
        const year = parseInt(req.query.year) || new Date().getFullYear();

        const startDate = `${year}-${String(month).padStart(2, "0")}-01`;
        const endMonth = month === 12 ? 1 : month + 1;
        const endYear = month === 12 ? year + 1 : year;
        const endDate = `${endYear}-${String(endMonth).padStart(2, "0")}-01`;

        const records = await Attendance.find({
            employee: req.employee._id,
            date: { $gte: startDate, $lt: endDate },
        }).sort({ date: 1 });

        // Also fetch holidays for this month
        const policy = await AttendancePolicy.findOne();
        const holidays = policy
            ? policy.holidays.filter((h) => h.date >= startDate && h.date < endDate)
            : [];

        // Fetch leaves for this month
        const leaves = await Leave.find({
            employee: req.employee._id,
            status: "approved",
            startDate: { $lte: endDate },
            endDate: { $gte: startDate },
        });

        res.json({ records, holidays, leaves, weeklyOffDays: policy?.weeklyOffDays || [0, 6], weekendExceptions: policy?.weekendExceptions || [] });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// POST /api/employee/attendance/correction
const submitCorrection = async (req, res) => {
    try {
        const { attendanceId, date, correctionType, requestedCheckIn, requestedCheckOut, reason } = req.body;
        if (!reason) {
            return res.status(400).json({ message: "reason is required" });
        }

        // Resolve the target date. Employees can now file a correction for ANY date in
        // the current month — including absent days that have no Attendance record yet.
        // A legacy `attendanceId` reference is still accepted for backward compatibility.
        let attendance = null;
        let targetDate = date;

        if (attendanceId) {
            attendance = await Attendance.findById(attendanceId);
            if (!attendance) {
                return res.status(404).json({ message: "Attendance record not found" });
            }
            if (String(attendance.employee) !== String(req.employee._id)) {
                return res.status(403).json({ message: "Not authorized" });
            }
            targetDate = attendance.date;
        }

        if (!targetDate || !/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) {
            return res.status(400).json({ message: "A valid date is required" });
        }

        // Validation: allowed window is current + previous month, no future dates.
        // Employees regularly notice missed check-outs a few days into the next
        // month, so we widen the window to include the whole previous month too.
        const now = new Date();
        const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
        const prevMonthDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        const windowStart = `${prevMonthDate.getFullYear()}-${String(prevMonthDate.getMonth() + 1).padStart(2, "0")}-01`;
        if (targetDate < windowStart) {
            return res.status(400).json({ message: "Corrections are only allowed for the current or previous month" });
        }
        if (targetDate > todayStr) {
            return res.status(400).json({ message: "Cannot submit a correction for a future date" });
        }

        // Link an existing record for this date if one exists (absent days have none).
        if (!attendance) {
            attendance = await Attendance.findOne({ employee: req.employee._id, date: targetDate });
        }

        // Parse the requested times. The frontend sends a full ISO timestamp built from
        // the target date + picked HH:MM in the user's local timezone, so the instant is
        // unambiguous. A bare "HH:MM" string is still accepted as a fallback (interpreted
        // on the target date in the server's local timezone).
        const parseTimeValue = (val) => {
            if (!val) return undefined;
            if (typeof val === "string" && /^\d{1,2}:\d{2}(:\d{2})?$/.test(val)) {
                const [h, m] = val.split(":").map(Number);
                const d = new Date(targetDate + "T00:00:00");
                d.setHours(h, m, 0, 0);
                return d;
            }
            const d = new Date(val);
            return isNaN(d.getTime()) ? undefined : d;
        };
        const parsedCheckIn = parseTimeValue(requestedCheckIn);
        const parsedCheckOut = parseTimeValue(requestedCheckOut);

        const correction = await CorrectionRequest.create({
            employee: req.employee._id,
            attendance: attendance ? attendance._id : undefined,
            date: targetDate,
            correctionType: correctionType || "incorrect-data",
            requestedCheckIn: parsedCheckIn || undefined,
            requestedCheckOut: parsedCheckOut || undefined,
            reason,
        });

        // Notify manager
        try {
            const manager = await Manager.findById(req.employee.manager).select("pushSubscription");
            if (manager && manager.pushSubscription) {
                await notifyIfEnabled("attendance", manager.pushSubscription, {
                    title: "Attendance Correction Request",
                    body: `${req.employee.name} submitted a correction for ${targetDate}`,
                    icon: "/android-chrome-512x512.png",
                    data: { url: "/manager/dashboard?tab=attendance&sub=corrections" },
                });
            }
        } catch (pushErr) {
            console.error("Push error:", pushErr);
        }

        res.status(201).json(correction);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// GET /api/employee/attendance/corrections
const getCorrections = async (req, res) => {
    try {
        const corrections = await CorrectionRequest.find({
            employee: req.employee._id,
        })
            .populate("attendance")
            .sort({ createdAt: -1 });
        res.json(corrections);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// GET /api/employee/leaves
const getLeaves = async (req, res) => {
    try {
        const leaves = await Leave.find({ employee: req.employee._id }).sort({ createdAt: -1 });

        // Calculate balances (simple: 12 casual, 12 sick, 15 earned per year)
        const year = new Date().getFullYear();
        const yearStart = `${year}-01-01`;
        const yearEnd = `${year + 1}-01-01`;

        const approvedLeaves = await Leave.find({
            employee: req.employee._id,
            status: "approved",
            startDate: { $gte: yearStart, $lt: yearEnd },
        });

        const used = { casual: 0, sick: 0, earned: 0, unpaid: 0 };
        approvedLeaves.forEach((l) => {
            const start = new Date(l.startDate);
            const end = new Date(l.endDate);
            const days = Math.ceil((end - start) / (1000 * 60 * 60 * 24)) + 1;
            used[l.type] = (used[l.type] || 0) + days;
        });

        const balances = {
            casual: { total: 12, used: used.casual, remaining: 12 - used.casual },
            sick: { total: 12, used: used.sick, remaining: 12 - used.sick },
            earned: { total: 15, used: used.earned, remaining: 15 - used.earned },
            unpaid: { total: Infinity, used: used.unpaid, remaining: Infinity },
        };

        res.json({ leaves, balances });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// POST /api/employee/leaves
const applyLeave = async (req, res) => {
    try {
        const { type, startDate, endDate, reason } = req.body;
        if (!type || !startDate || !endDate || !reason) {
            return res.status(400).json({ message: "type, startDate, endDate, and reason are required" });
        }

        const leave = await Leave.create({
            employee: req.employee._id,
            type,
            startDate,
            endDate,
            reason,
        });

        // Notify manager
        try {
            const manager = await Manager.findById(req.employee.manager).select("pushSubscription");
            if (manager && manager.pushSubscription) {
                await notifyIfEnabled("attendance", manager.pushSubscription, {
                    title: "Leave Request",
                    body: `${req.employee.name} applied for ${type} leave (${startDate} to ${endDate})`,
                    icon: "/android-chrome-512x512.png",
                    data: { url: "/manager/dashboard?tab=attendance&sub=leaves" },
                });
            }
        } catch (pushErr) {
            console.error("Push error:", pushErr);
        }

        // Notify all admins of the new leave request
        try {
            const admins = await Admin.find().select("pushSubscription");
            for (const admin of admins) {
                if (admin.pushSubscription) {
                    await notifyIfEnabled("attendance", admin.pushSubscription, {
                        title: "New Leave Request",
                        body: `${req.employee.name} applied for ${type} leave (${startDate} to ${endDate})`,
                        icon: "/android-chrome-512x512.png",
                        data: { url: "/admin/dashboard?tab=leaves" },
                    });
                }
            }
        } catch (adminPushErr) {
            console.error("Admin push error:", adminPushErr);
        }

        res.status(201).json(leave);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// GET /api/employee/attendance/policy
const getPolicy = async (req, res) => {
    try {
        const policy = await AttendancePolicy.findOne();
        // `workModeUsage` rides along so the check-in screen can show remaining
        // WFH / remote days and disable modes the employee cannot use, rather
        // than letting them attempt a check-in the server will refuse.
        const workModeUsage = await getWorkModeUsage({
            policy,
            Attendance,
            employeeId: req.employee._id,
            date: getTodayStr(),
        });
        // Which attendance modes this employee may use (job role / override),
        // so the check-in screen shows only those buttons.
        const access = await resolveAllowedWorkModes(req.employee);
        const base = policy ? policy.toObject() : {};
        res.json({
            ...base,
            workModeUsage,
            allowedWorkModes: access.modes,
            workModeAccessSource: access.source,
            jobRoleName: access.roleName,
            // So the check-in screen can show "use the fingerprint device" for an
            // office day instead of a Check-In button the server would refuse.
            officeCheckinRequiresBiometric: !!req.employee.officeCheckinRequiresBiometric,
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

module.exports = {
    checkIn,
    checkInUpload,
    checkOut,
    getToday,
    getCalendar,
    submitCorrection,
    getCorrections,
    getLeaves,
    applyLeave,
    getPolicy,
};
