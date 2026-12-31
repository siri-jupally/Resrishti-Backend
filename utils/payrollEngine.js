/*
  utils/payrollEngine.js — working out one person's pay for one month.

  Two paths, chosen by pay model:

    monthly   deduction-based. Start from the salary and take off the days that
              were not paid. Weekends, holidays and approved paid leave are paid
              by default; unpaid absence is what costs.

    daily     earnings-based. Start from nothing and add up the days that were
              paid. Which non-working days count is the person's paid-day policy.

  The arithmetic is simple. What is not simple, and where wrong pay comes from,
  is deciding what each day *was* — and attendance only records the days
  somebody turned up. Absence has no record, paid leave and unpaid leave look
  identical on an attendance row, and a day awaiting an out-of-premises decision
  counts as neither worked nor rejected. Each of those is handled explicitly
  below, and anything the engine cannot answer confidently becomes an exception
  on the line rather than a number somebody might pay.

  Nothing here reads the database. It is given everything it needs, so it can be
  tested exhaustively without fixtures.
*/
const { isCountedTowardHours } = require("./attendanceCounting");

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/*
  Employee statutory deductions (PF / ESI / Professional Tax / TDS). Each is off
  unless switched on in settings, so with none enabled this returns zero and net
  stays equal to gross — the behaviour before this existed. These are the
  deductions that come off take-home; employer contributions are a cost, not a
  deduction, and are not computed here.
*/
const computeStatutory = (gross, settings) => {
    const s = settings?.statutory || {};
    const out = { pf: 0, esi: 0, pt: 0, tds: 0, insurance: 0 };
    if (!(gross > 0)) return { ...out, total: 0 };

    // PF — a percent of a wage base (whole gross, or a "basic" taken as a
    // percent of gross), optionally capped at the statutory ceiling.
    if (s.pf?.enabled) {
        let base = s.pf.wageBasis === "gross"
            ? gross
            : round2(gross * ((Number(s.pf.basicPercent) || 0) / 100));
        if (s.pf.capToCeiling && Number(s.pf.wageCeiling) > 0) {
            base = Math.min(base, Number(s.pf.wageCeiling));
        }
        out.pf = round2(base * ((Number(s.pf.employeeRate) || 0) / 100));
    }

    // ESI — a small percent of gross, only at or below the gross ceiling.
    if (s.esi?.enabled && gross <= (Number(s.esi.grossCeiling) || 0)) {
        out.esi = round2(gross * ((Number(s.esi.employeeRate) || 0) / 100));
    }

    // Professional Tax — a flat monthly amount above a gross threshold.
    if (s.pt?.enabled && gross >= (Number(s.pt.minGross) || 0)) {
        out.pt = round2(Number(s.pt.amount) || 0);
    }

    // TDS — a flat percent of gross for now.
    if (s.tds?.enabled) {
        out.tds = round2(gross * ((Number(s.tds.flatPercent) || 0) / 100));
    }

    // Group / medical insurance — a flat premium for staff NOT covered by ESI
    // (earning above the ESI ceiling). Never charged on top of ESI, so it only
    // applies when ESI did not (out.esi === 0) and gross meets the threshold.
    if (s.insurance?.enabled && out.esi === 0 && gross >= (Number(s.insurance.minGross) || 0)) {
        out.insurance = round2(Number(s.insurance.amount) || 0);
    }

    out.total = round2(out.pf + out.esi + out.pt + out.tds + out.insurance);
    return out;
};

// Attendance statuses that mean the person worked.
const WORKED = new Set(["present", "half-day"]);

/**
 * What a single day was, for one person.
 *
 * `record`    their attendance row for that day, if any
 * `day`       the calendar entry: working / weeklyOff / holiday
 * `leaveType` the type of approved leave covering that date, if any
 *
 * Returns a classification the two pay paths both read:
 *   worked | leavePaid | leaveUnpaid | weeklyOff | holiday | absent | unapproved
 */
const classifyDay = ({ record, day, leaveType, halfDayWeight }) => {
    // A day worked is a day worked, even on a Sunday — that is what makes it
    // overtime rather than an ordinary day.
    if (record && WORKED.has(record.status)) {
        // Held back pending an out-of-premises decision: neither worked nor
        // rejected. Paying it would pre-empt the decision; not flagging it
        // would hide that somebody is about to be paid short.
        if (!isCountedTowardHours(record)) {
            return { kind: "unapproved", weight: 0, onNonWorkingDay: day.kind !== "working" };
        }
        const weight = record.status === "half-day" ? halfDayWeight : 1;
        return { kind: "worked", weight, onNonWorkingDay: day.kind !== "working" };
    }

    // Leave is recorded on the attendance row as simply "leave"; whether it is
    // paid depends on its type, which lives on the leave request itself.
    if (record && record.status === "leave") {
        return {
            kind: leaveType === "unpaid" ? "leaveUnpaid" : "leavePaid",
            weight: 1,
            leaveType: leaveType || "unknown",
        };
    }

    if (day.kind === "holiday") return { kind: "holiday", weight: 1 };
    if (day.kind === "weeklyOff") return { kind: "weeklyOff", weight: 1 };

    // A working day with nothing recorded. Nobody wrote "absent" — absence is
    // the absence of a record.
    return { kind: "absent", weight: 1 };
};

/**
 * Work out one person's month.
 *
 * @param {Object} input
 *   profile        their payroll profile (plain object)
 *   rate           the rate in force for this month (amount + effectiveFrom)
 *   policy         their paid-day policy
 *   settings       organisation payroll settings
 *   calendar       the month laid out (utils/payrollCalendar.js)
 *   calendarSummary counts of working days, weekly-offs and holidays
 *   records        their attendance rows for the month
 *   leaveDates     Map of date -> leave type, for approved leave
 * @returns {Object} the computed line, including its own exceptions
 */
const computeLine = ({
    profile,
    rate,
    policy,
    settings,
    calendar,
    calendarSummary,
    records = [],
    leaveDates = new Map(),
}) => {
    const exceptions = [];
    const halfDayWeight = settings?.halfDayWeight ?? 0.5;
    const recordByDate = new Map(records.map((r) => [r.date, r]));

    // Days the person was actually on payroll — a mid-month joiner was not
    // absent before they joined.
    const days = calendar.filter((day) => {
        if (profile.payrollStartDate && day.date < profile.payrollStartDate) return false;
        if (profile.payrollEndDate && day.date > profile.payrollEndDate) return false;
        return true;
    });
    const isPartialMonth = days.length !== calendar.length;

    const tally = {
        worked: 0,
        halfDays: 0,
        leavePaid: 0,
        leaveUnpaid: 0,
        weeklyOffs: 0,
        holidays: 0,
        absent: 0,
        unapproved: 0,
        overtimeDays: 0,
    };

    // The actual dates behind each count, so a payslip can answer "which days?"
    // (traceability for LOP / OT / leave). Dates are collected in calendar order.
    const dates = { leavePaid: [], leaveUnpaid: [], absent: [], unapproved: [], overtime: [] };

    for (const day of days) {
        const record = recordByDate.get(day.date);
        const result = classifyDay({
            record,
            day,
            leaveType: leaveDates.get(day.date),
            halfDayWeight,
        });

        switch (result.kind) {
            case "worked":
                tally.worked += result.weight;
                if (result.weight < 1) tally.halfDays += 1;
                // Overtime is a day worked when the person was not due in.
                // An admin can take a single day out of extra pay in the
                // month review; the day still counts as worked, it just
                // stops earning the overtime premium.
                if (
                    profile.overtimeEligible &&
                    !record.extraPayExcluded &&
                    settings?.overtime?.enabled &&
                    ((day.kind === "weeklyOff" && settings.overtime.countWeeklyOff) ||
                        (day.kind === "holiday" && settings.overtime.countHoliday))
                ) {
                    tally.overtimeDays += result.weight;
                    dates.overtime.push(day.date);
                }
                break;
            case "leavePaid":
                tally.leavePaid += 1;
                dates.leavePaid.push(day.date);
                break;
            case "leaveUnpaid":
                tally.leaveUnpaid += 1;
                dates.leaveUnpaid.push(day.date);
                break;
            case "weeklyOff":
                tally.weeklyOffs += 1;
                break;
            case "holiday":
                tally.holidays += 1;
                break;
            case "unapproved":
                tally.unapproved += 1;
                dates.unapproved.push(day.date);
                break;
            default:
                tally.absent += 1;
                dates.absent.push(day.date);
        }
    }

    if (tally.unapproved > 0) {
        exceptions.push({
            code: "unapprovedDays",
            message: `${tally.unapproved} day(s) worked away from the office were never approved or rejected, so they are unpaid here.`,
        });
    }
    if (isPartialMonth) {
        exceptions.push({
            code: "partialMonth",
            message: `On payroll for ${days.length} of the month's ${calendar.length} days.`,
        });
    }
    if (leaveDates.size > 0) {
        const unknown = [...leaveDates.values()].filter((t) => !t).length;
        if (unknown > 0) {
            exceptions.push({
                code: "unknownLeaveType",
                message: `${unknown} leave day(s) could not be matched to a leave request, so they are treated as paid.`,
            });
        }
    }

    // ---- overtime ---------------------------------------------------------
    // A day worked on a weekly-off. Its value depends on what a normal day is
    // worth, which differs between the two paths, so it is computed after the
    // day rate is known.
    const overtimeTerms = profile.overtimeOverride?.mode
        ? profile.overtimeOverride
        : settings?.overtime;

    let gross = 0;
    let lopDays = 0;
    let payableDays = 0;
    let perDayRate = 0;
    let overtimePay = 0;
    let basePay = 0;

    if (profile.payModel === "monthly") {
        // Start from the salary; take off what was not paid.
        const divisor =
            settings?.perDayRateBasis === "calendarDays"
                ? calendarSummary.calendarDays || 30
                : settings?.perDayRateBasis === "workingDays"
                ? calendarSummary.workingDays || calendarSummary.calendarDays || 30
                : 30;
        perDayRate = round2(rate.amount / divisor);

        // Absence, unpaid leave, and days held back for approval all cost.
        lopDays = tally.absent + tally.leaveUnpaid + tally.unapproved;

        // A half-day worked is a half-day not worked.
        const halfDayShortfall = tally.halfDays * (1 - halfDayWeight);
        lopDays = round2(lopDays + halfDayShortfall);

        // Days outside their payroll dates are not absence, but they are not
        // paid either — the salary covers a whole month.
        const notOnPayroll = calendar.length - days.length;
        if (notOnPayroll > 0) lopDays = round2(lopDays + notOnPayroll);

        // A misconfigured calendar (e.g. fixed30 basis against a 31-working-day
        // month, or an empty weekly-off list) could drive lopDays past the
        // divisor and the salary negative. Clamp so base pay can never go below 0.
        lopDays = Math.min(lopDays, divisor);

        basePay = round2(rate.amount - perDayRate * lopDays);
        // Paid day-equivalents = the full-month basis minus the days lost. This
        // reconciles with the money (basePay ≈ perDayRate × payableDays). The
        // old `days.length - lopDays` double-subtracted the not-on-payroll days
        // (they are already excluded from days.length AND added into lopDays),
        // so a mid-month joiner reported 1 paid day while being paid ~15.
        payableDays = round2(divisor - lopDays);
    } else {
        // Start from nothing; add up what was paid.
        perDayRate = round2(rate.amount);
        payableDays = tally.worked;
        if (policy?.payWeeklyOff) payableDays += tally.weeklyOffs;
        if (policy?.payHoliday) payableDays += tally.holidays;
        if (policy?.payApprovedLeave) payableDays += tally.leavePaid;
        payableDays = round2(payableDays);

        basePay = round2(perDayRate * payableDays);
        // What they did not earn, for the payslip to show alongside.
        lopDays = round2(tally.absent + tally.leaveUnpaid + tally.unapproved);
    }

    if (tally.overtimeDays > 0 && overtimeTerms) {
        overtimePay =
            overtimeTerms.mode === "flat"
                ? round2(overtimeTerms.value * tally.overtimeDays)
                : round2(perDayRate * overtimeTerms.value * tally.overtimeDays);

        // On the monthly path a weekly-off is already paid inside the salary,
        // so overtime is the extra on top rather than the whole day again.
        if (profile.payModel === "monthly" && overtimeTerms.mode === "multiplier") {
            overtimePay = round2(
                perDayRate * Math.max(0, overtimeTerms.value - 1) * tally.overtimeDays
            );
        }
    }

    gross = round2(basePay + overtimePay);
    const statutory = computeStatutory(gross, settings);

    return {
        payModel: profile.payModel,
        rateAmount: rate.amount,
        rateEffectiveFrom: rate.effectiveFrom,
        perDayRate,
        daysOnPayroll: days.length,
        days: tally,
        dayDates: dates,
        lopDays,
        payableDays,
        basePay,
        overtimeDays: round2(tally.overtimeDays),
        overtimePay,
        gross,
        statutory,
        // Statutory comes off take-home, so it can never exceed gross and
        // net can never be negative, even if a misconfiguration sums the
        // components past gross. net = gross - deductions stays consistent.
        deductions: Math.min(statutory.total, gross),
        adjustments: 0,
        net: round2(Math.max(0, gross - statutory.total)),
        exceptions,
    };
};

module.exports = { classifyDay, computeLine, computeStatutory, round2, WORKED };
