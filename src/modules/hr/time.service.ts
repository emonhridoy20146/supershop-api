/**
 * Rosters (HRM-03, HRM-13), attendance (HRM-04, INT-07), leave and holidays (HRM-05), D-144.
 * Times of day are Asia/Dhaka (UTC+6, no daylight saving); a shift ending at or before its start
 * runs past midnight.
 */
import {
  BUSINESS_RULES,
  addBusinessDays,
  businessDateOf,
  distanceMeters,
  leaveDays,
  minutesOf,
  parseStatementDate,
  punchesToDays,
  rosterWeekProblems,
  shiftMinutes,
  shiftTouchesNight,
  consentCovers,
  type AttendanceDto,
  type AttendanceImportResultDto,
  type HolidayDto,
  type LeaveBalanceDto,
  type LeaveRequestDto,
  type LeaveTypeDto,
  type RosterEntryDto,
  type attendanceQuerySchema,
  type clockBodySchema,
  type createHolidayBodySchema,
  type createLeaveRequestBodySchema,
  type createLeaveTypeBodySchema,
  type decideLeaveBodySchema,
  type leaveRequestListQuerySchema,
  type manualAttendanceBodySchema,
  type rosterQuerySchema,
  type setRosterBodySchema,
  type updateLeaveTypeBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { AppError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as complianceRepository from "./compliance.repository";
import { detectFormat, readTable } from "../imports/tabular";
import { assertBranchInScope, branchRefs, isBranchVisible } from "../inventory/scope";
import { getSetting } from "../org/settings.service";
import { userRefs } from "../purchasing/common";
import * as hrRepository from "./hr.repository";
import type { EmployeeRow } from "./hr.repository";
import * as repository from "./time.repository";
import type { AttendanceRow, LeaveRequestRow, LeaveTypeRow, RosterRow } from "./time.repository";

const DHAKA_OFFSET = "+06:00";

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

/** The instant of a Dhaka wall-clock time on a day. */
function instantOf(day: string, time: string): Date {
  return new Date(`${day}T${time.slice(0, 5)}:00${DHAKA_OFFSET}`);
}

/** The Saturday that starts the week of a day (the Bangladeshi week runs Saturday–Friday). */
function weekStartOf(day: string): string {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay(); // 0 Sunday … 6 Saturday
  return addBusinessDays(day, -((weekday + 1) % 7));
}

/** The employee record of the signed-in staff member. */
async function ownEmployee(context: AuthedContext): Promise<EmployeeRow> {
  const own = await hrRepository.employeeOfUser(db, context.actor.id);
  const row = own ? await hrRepository.findEmployee(db, own.id) : undefined;
  if (!row || row.status === "separated") {
    throw forbidden("Your account is not linked to an employee record");
  }
  return row;
}

async function visibleEmployee(context: AuthedContext, id: string): Promise<EmployeeRow> {
  const row = await hrRepository.findEmployee(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Employee");
  return row;
}

const employeeRef = (row: { id: string; code: string; name: string }) => ({
  id: row.id,
  code: row.code,
  name: row.name,
});

// Rosters ---------------------------------------------------------------------------------------

function rosterMinutes(row: Pick<RosterRow, "isDayOff" | "shiftStart" | "shiftEnd">): number {
  return row.isDayOff ? 0 : shiftMinutes(row.shiftStart, row.shiftEnd);
}

export async function roster(
  context: AuthedContext,
  query: z.output<typeof rosterQuerySchema>,
): Promise<RosterEntryDto[]> {
  assertBranchInScope(context, query.branchId);
  const rows = await repository.rosterBetween(db, {
    branchId: query.branchId,
    ...(query.employeeId ? { employeeIds: [query.employeeId] } : {}),
    from: query.from,
    to: query.to,
  });
  return rows.map(({ roster: row, employee }) => ({
    id: row.id,
    employee,
    workDate: row.workDate,
    isDayOff: row.isDayOff,
    shiftStart: row.isDayOff ? null : row.shiftStart.slice(0, 5),
    shiftEnd: row.isDayOff ? null : row.shiftEnd.slice(0, 5),
    endsNextDay: row.endsNextDay,
    minutes: rosterMinutes(row),
  }));
}

/**
 * Plans shifts and days off; every week touched must keep HRM-13 (10 h a day, 60 h a week, a
 * day off) or nothing is saved.
 */
export async function setRoster(
  context: AuthedContext,
  body: z.output<typeof setRosterBodySchema>,
): Promise<RosterEntryDto[]> {
  assertBranchInScope(context, body.branchId);
  const people = new Map(
    (
      await repository.employeesByIds(
        db,
        body.entries.map((entry) => entry.employeeId),
      )
    ).map((row) => [row.id, row]),
  );
  body.entries.forEach((entry, index) => {
    const employee = people.get(entry.employeeId);
    if (!employee || employee.branchId !== body.branchId || employee.status === "separated") {
      throw invalid(`entries.${index}.employeeId`, "Not a current employee of this branch");
    }
  });
  // HRM-14: a woman works between 10 pm and 6 am only with her written consent for the day.
  const night = body.entries.filter(
    (entry) =>
      entry.kind === "shift" &&
      people.get(entry.employeeId)?.gender === "female" &&
      shiftTouchesNight(entry.shiftStart, entry.shiftEnd),
  );
  if (night.length > 0) {
    const consents = await complianceRepository.consentsOf(
      db,
      night.map((entry) => entry.employeeId),
    );
    const missing = night.filter(
      (entry) =>
        !consentCovers(
          consents.filter((row) => row.employeeId === entry.employeeId),
          "night_work",
          entry.workDate,
        ),
    );
    const first = missing[0];
    if (first) {
      throw ruleError(
        BUSINESS_RULES.NIGHT_WORK_CONSENT,
        `${people.get(first.employeeId)?.name ?? "This employee"} has no written consent to work between 10 pm and 6 am`,
        {
          shifts: missing.map((entry) => ({
            employeeId: entry.employeeId,
            workDate: entry.workDate,
          })),
        },
      );
    }
  }
  await db.transaction(async (tx) => {
    for (const entry of body.entries) {
      if (entry.kind === "clear") {
        await repository.clearRoster(tx, entry.employeeId, entry.workDate);
        continue;
      }
      const shift = entry.kind === "shift";
      const start = shift ? entry.shiftStart : "00:00";
      const end = shift ? entry.shiftEnd : "00:00";
      await repository.upsertRoster(tx, {
        id: newId(),
        branchId: body.branchId,
        employeeId: entry.employeeId,
        workDate: entry.workDate,
        shiftStart: start,
        shiftEnd: end,
        endsNextDay: shift ? minutesOf(end) <= minutesOf(start) : true,
        isDayOff: !shift,
        createdBy: context.actor.id,
      });
    }
    // HRM-13 over every week touched, per employee.
    const weeks = new Map<string, Set<string>>();
    for (const entry of body.entries) {
      const set = weeks.get(entry.employeeId) ?? new Set<string>();
      set.add(weekStartOf(entry.workDate));
      weeks.set(entry.employeeId, set);
    }
    for (const [employeeId, starts] of weeks) {
      for (const weekStart of starts) {
        const rows = await repository.rosterBetween(tx, {
          employeeIds: [employeeId],
          from: weekStart,
          to: addBusinessDays(weekStart, 6),
        });
        const problems = rosterWeekProblems(
          weekStart,
          rows.map(({ roster: row }) => ({
            workDate: row.workDate,
            isDayOff: row.isDayOff,
            minutes: rosterMinutes(row),
          })),
        );
        // A week planned only in part is checked for its hours; the day off once it is full.
        const planned = new Set(rows.map(({ roster: row }) => row.workDate)).size;
        const relevant = problems.filter((problem) => problem !== "no_day_off" || planned === 7);
        if (relevant.length > 0) {
          const employee = people.get(employeeId);
          throw ruleError(
            BUSINESS_RULES.ROSTER_LIMIT,
            `${employee?.name ?? "This employee"}: the week from ${weekStart} breaks the working-hours limits`,
            { employeeId, weekStart, problems: relevant },
          );
        }
      }
    }
    await audit.record(tx, context, {
      action: "roster.set",
      entityType: "roster",
      entityId: null,
      branchId: body.branchId,
      after: { entries: body.entries.length },
    });
  });
  const dates = body.entries.map((entry) => entry.workDate).sort();
  return roster(context, {
    branchId: body.branchId,
    from: dates[0] ?? businessDateOf(new Date()),
    to: dates.at(-1) ?? businessDateOf(new Date()),
  });
}

// Attendance ------------------------------------------------------------------------------------

/** Minutes late against the roster's start (0 without a shift or when on time). */
function lateMinutesOf(
  row: Pick<AttendanceRow, "clockIn" | "workDate">,
  shift: RosterRow | undefined,
) {
  if (!row.clockIn || !shift || shift.isDayOff) return 0;
  const start = instantOf(row.workDate, shift.shiftStart).getTime();
  return Math.max(0, Math.floor((row.clockIn.getTime() - start) / 60_000));
}

/** Minutes worked beyond the rostered shift. */
function overtimeOf(clockIn: Date, clockOut: Date, shift: RosterRow | undefined): number {
  if (!shift || shift.isDayOff) return 0;
  const worked = Math.floor((clockOut.getTime() - clockIn.getTime()) / 60_000);
  return Math.max(0, worked - rosterMinutes(shift));
}

async function attendanceDtos(
  database: DbOrTx,
  rows: readonly AttendanceRow[],
): Promise<AttendanceDto[]> {
  const [people, branches, user] = await Promise.all([
    repository.employeesByIds(
      database,
      rows.map((row) => row.employeeId),
    ),
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    userRefs(
      database,
      rows.map((row) => row.approvedBy),
    ),
  ]);
  const result: AttendanceDto[] = [];
  for (const row of rows) {
    const employee = people.find((candidate) => candidate.id === row.employeeId);
    const branch = branches.get(row.branchId);
    if (!employee || !branch) throw notFound("Attendance");
    const shift = await repository.rosterOf(database, row.employeeId, row.workDate);
    result.push({
      id: row.id,
      employee: employeeRef(employee),
      branch,
      workDate: row.workDate,
      clockIn: row.clockIn?.toISOString() ?? null,
      clockOut: row.clockOut?.toISOString() ?? null,
      source: row.source,
      status: row.status,
      lateMinutes: lateMinutesOf(row, shift),
      overtimeMinutes: row.overtimeMinutes,
      note: row.note,
      approvedAt: row.approvedAt?.toISOString() ?? null,
      approvedBy: user(row.approvedBy),
    });
  }
  return result;
}

async function attendanceDto(id: string): Promise<AttendanceDto> {
  const row = await repository.findAttendance(db, id);
  if (!row) throw notFound("Attendance");
  const [dto] = await attendanceDtos(db, [row]);
  if (!dto) throw notFound("Attendance");
  return dto;
}

/**
 * The work day a clock action belongs to: yesterday's overnight shift while it is still running
 * (clocking in before its end, or clocking out of its open record), otherwise today.
 */
async function clockDay(tx: Tx, employeeId: string, action: "in" | "out", now: Date) {
  const today = businessDateOf(now);
  const yesterday = addBusinessDays(today, -1);
  const overnight = await repository.rosterOf(tx, employeeId, yesterday);
  if (overnight && !overnight.isDayOff && overnight.endsNextDay && overnight.shiftEnd !== null) {
    const previous = await repository.lockAttendance(tx, employeeId, yesterday);
    const running = now < instantOf(today, overnight.shiftEnd);
    const open = previous?.clockIn !== null && previous?.clockIn !== undefined && !previous.clockOut;
    const belongs = action === "in" ? running && !previous?.clockOut : open;
    if (belongs) return { workDate: yesterday, shift: overnight, current: previous };
  }
  return {
    workDate: today,
    shift: await repository.rosterOf(tx, employeeId, today),
    current: await repository.lockAttendance(tx, employeeId, today),
  };
}

/** HRM-04: the signed-in staff member clocks in or out, from the POS or a phone. */
export async function clock(
  context: AuthedContext,
  body: z.output<typeof clockBodySchema>,
): Promise<AttendanceDto> {
  const employee = await ownEmployee(context);
  const now = new Date();
  let pending = false;
  if (body.source === "phone") {
    const area = await getSetting("hr.clockInGeofence", employee.branchId);
    if (body.lat === undefined || body.lng === undefined) {
      throw invalid("lat", "A phone clock-in sends where you are");
    }
    if (area === null) pending = true;
    else {
      const distance = distanceMeters(area, { lat: body.lat, lng: body.lng });
      if (distance > area.radiusMeters) {
        throw ruleError(
          BUSINESS_RULES.OUTSIDE_GEOFENCE,
          `You are ${distance} m from the branch; clock in within ${area.radiusMeters} m`,
          { distanceMeters: distance, radiusMeters: area.radiusMeters },
        );
      }
    }
  }
  const id = await db.transaction(async (tx) => {
    const { workDate, shift, current } = await clockDay(tx, employee.id, body.action, now);
    const position =
      body.lat !== undefined && body.lng !== undefined
        ? { lat: body.lat.toFixed(6), lng: body.lng.toFixed(6) }
        : {};
    let rowId: string;
    if (body.action === "in") {
      if (current?.clockIn) {
        throw ruleError(BUSINESS_RULES.CLOCK_STATE, "You have clocked in today already");
      }
      const grace = await getSetting("hr.lateGraceMinutes", employee.branchId, tx);
      const late = lateMinutesOf({ clockIn: now, workDate }, shift) > grace;
      const status = pending ? "pending" : late ? "late" : "present";
      rowId = current?.id ?? newId();
      if (current) {
        await repository.updateAttendance(tx, current.id, {
          clockIn: now,
          source: body.source,
          status,
          ...position,
        });
      } else {
        await repository.insertAttendance(tx, {
          id: rowId,
          employeeId: employee.id,
          branchId: employee.branchId,
          workDate,
          clockIn: now,
          source: body.source,
          status,
          ...position,
        });
      }
    } else {
      if (!current?.clockIn || current.clockOut) {
        throw ruleError(
          BUSINESS_RULES.CLOCK_STATE,
          current?.clockOut ? "You have clocked out already" : "Clock in first",
        );
      }
      rowId = current.id;
      await repository.updateAttendance(tx, current.id, {
        clockOut: now,
        overtimeMinutes: overtimeOf(current.clockIn, now, shift),
      });
    }
    await audit.record(tx, context, {
      action: "attendance.clocked",
      entityType: "attendance",
      entityId: rowId,
      branchId: employee.branchId,
      after: { action: body.action, source: body.source, at: now.toISOString(), pending },
    });
    return rowId;
  });
  return attendanceDto(id);
}

/**
 * A correction: applied at once by someone with `attendance.approve` for another person,
 * otherwise (one's own record, or without the permission) it waits for approval.
 */
export async function manual(
  context: AuthedContext,
  body: z.output<typeof manualAttendanceBodySchema>,
): Promise<AttendanceDto> {
  const own = await hrRepository.employeeOfUser(db, context.actor.id);
  const isSelf = own?.id === body.employeeId;
  const employee = isSelf
    ? await ownEmployee(context)
    : await visibleEmployee(context, body.employeeId);
  const canApprove = context.actor.permissions.has("attendance.approve");
  if (!isSelf && !canApprove) throw forbidden();
  if (body.workDate > businessDateOf(new Date())) {
    throw invalid("workDate", "Attendance is not recorded ahead");
  }
  const apply = canApprove && !isSelf;
  const id = await db.transaction(async (tx) => {
    const shift = await repository.rosterOf(tx, employee.id, body.workDate);
    const current = await repository.lockAttendance(tx, employee.id, body.workDate);
    const clockIn = body.clockIn ? new Date(body.clockIn) : null;
    const clockOut = body.clockOut ? new Date(body.clockOut) : null;
    const grace = await getSetting("hr.lateGraceMinutes", employee.branchId, tx);
    const computed =
      clockIn === null
        ? "absent"
        : lateMinutesOf({ clockIn, workDate: body.workDate }, shift) > grace
          ? "late"
          : "present";
    const values = {
      clockIn,
      clockOut,
      source: "manual" as const,
      status: apply ? (body.status ?? computed) : ("pending" as const),
      overtimeMinutes: clockIn && clockOut ? overtimeOf(clockIn, clockOut, shift) : 0,
      note: body.note,
      approvedAt: apply ? new Date() : null,
      approvedBy: apply ? context.actor.id : null,
    };
    const rowId = current?.id ?? newId();
    if (current) await repository.updateAttendance(tx, current.id, values);
    else {
      await repository.insertAttendance(tx, {
        id: rowId,
        employeeId: employee.id,
        branchId: employee.branchId,
        workDate: body.workDate,
        ...values,
      });
    }
    await audit.record(tx, context, {
      action: "attendance.corrected",
      entityType: "attendance",
      entityId: rowId,
      branchId: employee.branchId,
      before: current
        ? {
            clockIn: current.clockIn?.toISOString() ?? null,
            clockOut: current.clockOut?.toISOString() ?? null,
            status: current.status,
          }
        : null,
      after: { ...body, applied: apply },
      reason: body.note,
    });
    return rowId;
  });
  return attendanceDto(id);
}

/** Approves a pending record (a phone clock-in outside any set area, or a correction). */
export async function approve(context: AuthedContext, id: string): Promise<AttendanceDto> {
  const row = await repository.findAttendance(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Attendance");
  const own = await hrRepository.employeeOfUser(db, context.actor.id);
  if (own?.id === row.employeeId) {
    throw ruleError(BUSINESS_RULES.SELF_APPROVAL, "Someone else approves your attendance");
  }
  if (row.status !== "pending") throw invalid("id", "Only pending attendance is approved");
  await db.transaction(async (tx) => {
    const shift = await repository.rosterOf(tx, row.employeeId, row.workDate);
    const grace = await getSetting("hr.lateGraceMinutes", row.branchId, tx);
    const status =
      row.clockIn === null ? "absent" : lateMinutesOf(row, shift) > grace ? "late" : "present";
    await repository.updateAttendance(tx, id, {
      status,
      approvedAt: new Date(),
      approvedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "attendance.approved",
      entityType: "attendance",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: { status },
    });
  });
  return attendanceDto(id);
}

export async function listAttendance(
  context: AuthedContext,
  query: z.output<typeof attendanceQuerySchema>,
): Promise<{ rows: AttendanceDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listAttendance(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: await attendanceDtos(db, result.rows), total: result.total };
}

/** HRM-11: the caller's own attendance (self-service). */
export async function ownAttendance(
  context: AuthedContext,
  query: z.output<typeof attendanceQuerySchema>,
): Promise<{ rows: AttendanceDto[]; total: number }> {
  const employee = await ownEmployee(context);
  const { page, pageSize, sort, status, from, to } = query;
  const result = await repository.listAttendance(
    db,
    { scope: "all", employeeId: employee.id, status, from, to },
    { page, pageSize, sort },
  );
  return { rows: await attendanceDtos(db, result.rows), total: result.total };
}

const DEVICE_CODE = [
  "no",
  "ac-no",
  "ac no",
  "employee code",
  "code",
  "user id",
  "emp code",
  "badge",
];
const DEVICE_TIME = ["time", "date time", "datetime", "check time", "punch time", "log time"];
const DEVICE_DATE = ["date"];

/**
 * INT-07: a biometric device export (ZKTeco-style CSV/XLSX: person code and punch time, or date
 * and time columns). Each person's first punch of the day is the clock-in, the last the
 * clock-out. Corrections already approved are left as they are.
 */
export async function importDevice(
  context: AuthedContext,
  branchId: string,
  bytes: Buffer,
): Promise<AttendanceImportResultDto> {
  assertBranchInScope(context, branchId);
  const table = await readTable(bytes, detectFormat(bytes), 50_000);
  const header = table.header.map((cell) =>
    cell.toLowerCase().replace(/[.:]/g, "").replace(/\s+/g, " ").trim(),
  );
  const find = (names: readonly string[]) => header.findIndex((cell) => names.includes(cell));
  const codeAt = find(DEVICE_CODE);
  const timeAt = find(DEVICE_TIME);
  const dateAt = find(DEVICE_DATE);
  if (codeAt < 0 || (timeAt < 0 && dateAt < 0)) {
    throw invalid("file", "The file needs a person code column and a punch time column");
  }
  const skipped: { row: number; reason: string }[] = [];
  const punches: { code: string; day: string; time: string }[] = [];
  for (const row of table.rows) {
    const code = (row.cells[codeAt] ?? "").trim().toUpperCase();
    let text = timeAt >= 0 ? (row.cells[timeAt] ?? "").trim() : "";
    if (
      dateAt >= 0 &&
      timeAt >= 0 &&
      dateAt !== timeAt &&
      !/\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{4}-/.test(text)
    ) {
      text = `${(row.cells[dateAt] ?? "").trim()} ${text}`;
    }
    const match = /^(.+?)[ T](\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/i.exec(text);
    const day = match ? parseStatementDate(match[1] ?? "") : null;
    if (!code || !match || !day) {
      skipped.push({ row: row.rowNo, reason: "No person code or readable time" });
      continue;
    }
    let hours = Number(match[2]);
    const meridiem = match[4]?.toUpperCase();
    if (meridiem === "PM" && hours < 12) hours += 12;
    if (meridiem === "AM" && hours === 12) hours = 0;
    if (hours > 23) {
      skipped.push({ row: row.rowNo, reason: "The time is not a time of day" });
      continue;
    }
    punches.push({ code, day, time: `${String(hours).padStart(2, "0")}:${match[3]}` });
  }
  const days = punchesToDays(punches);
  const people = new Map(
    (
      await repository.employeesByCodes(
        db,
        [...days.values()].map((entry) => entry.code),
      )
    ).map((row) => [row.code, row]),
  );
  let created = 0;
  let updated = 0;
  await db.transaction(async (tx) => {
    const grace = await getSetting("hr.lateGraceMinutes", branchId, tx);
    for (const entry of days.values()) {
      const employee = people.get(entry.code);
      if (!employee || employee.branchId !== branchId) {
        skipped.push({ row: 0, reason: `${entry.code}: not an employee of this branch` });
        continue;
      }
      const shift = await repository.rosterOf(tx, employee.id, entry.day);
      const clockIn = instantOf(entry.day, entry.first);
      const clockOut = entry.last > entry.first ? instantOf(entry.day, entry.last) : null;
      const current = await repository.lockAttendance(tx, employee.id, entry.day);
      if (current?.source === "manual" && current.approvedAt) continue;
      const values = {
        clockIn,
        clockOut,
        source: "device" as const,
        status:
          lateMinutesOf({ clockIn, workDate: entry.day }, shift) > grace
            ? ("late" as const)
            : ("present" as const),
        overtimeMinutes: clockOut ? overtimeOf(clockIn, clockOut, shift) : 0,
      };
      if (current) {
        await repository.updateAttendance(tx, current.id, values);
        updated += 1;
      } else {
        await repository.insertAttendance(tx, {
          id: newId(),
          employeeId: employee.id,
          branchId,
          workDate: entry.day,
          ...values,
        });
        created += 1;
      }
    }
    await audit.record(tx, context, {
      action: "attendance.imported",
      entityType: "attendance",
      entityId: null,
      branchId,
      after: { days: days.size, created, updated, skipped: skipped.length },
    });
  });
  return { days: days.size, created, updated, skipped };
}

// Leave -----------------------------------------------------------------------------------------

function leaveTypeDto(row: LeaveTypeRow): LeaveTypeDto {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    daysPerYear: row.daysPerYear,
    isPaid: row.isPaid,
    isStatutory: row.isStatutory,
    carryForward: row.carryForward,
    isActive: row.isActive,
  };
}

export async function leaveTypes(activeOnly: boolean): Promise<LeaveTypeDto[]> {
  return (await repository.listLeaveTypes(db, activeOnly)).map(leaveTypeDto);
}

export async function createLeaveType(
  context: AuthedContext,
  body: z.output<typeof createLeaveTypeBodySchema>,
): Promise<{ leaveType: LeaveTypeDto; created: boolean }> {
  const existing = await repository.findLeaveType(db, body.id);
  if (existing) return { leaveType: leaveTypeDto(existing), created: false };
  try {
    await db.transaction(async (tx) => {
      await repository.insertLeaveType(tx, body);
      await audit.record(tx, context, {
        action: "leave_type.created",
        entityType: "leave_type",
        entityId: body.id,
        branchId: null,
        after: body,
      });
    });
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION)) throw invalid("code", "This code is taken");
    throw error;
  }
  const row = await repository.findLeaveType(db, body.id);
  if (!row) throw notFound("Leave type");
  return { leaveType: leaveTypeDto(row), created: true };
}

export async function updateLeaveType(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateLeaveTypeBodySchema>,
): Promise<LeaveTypeDto> {
  const current = await repository.findLeaveType(db, id);
  if (!current) throw notFound("Leave type");
  if (current.isStatutory && (body.daysPerYear !== undefined || body.isPaid !== undefined)) {
    throw invalid("daysPerYear", "The law fixes this leave");
  }
  await db.transaction(async (tx) => {
    await repository.updateLeaveType(tx, id, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.daysPerYear !== undefined ? { daysPerYear: body.daysPerYear } : {}),
      ...(body.isPaid !== undefined ? { isPaid: body.isPaid } : {}),
      ...(body.carryForward !== undefined ? { carryForward: body.carryForward } : {}),
      ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
    });
    await audit.record(tx, context, {
      action: "leave_type.updated",
      entityType: "leave_type",
      entityId: id,
      branchId: null,
      before: leaveTypeDto(current),
      after: body,
    });
  });
  const row = await repository.findLeaveType(db, id);
  if (!row) throw notFound("Leave type");
  return leaveTypeDto(row);
}

/**
 * HRM-05 balances for a calendar year: the year's entitlement plus, for a carry-forward type,
 * what was left of the year before; less approved days; pending days shown apart.
 */
export async function balances(
  database: DbOrTx,
  employeeId: string,
  year: number,
): Promise<LeaveBalanceDto[]> {
  const [types, used, before] = await Promise.all([
    repository.listLeaveTypes(database, true),
    repository.daysByType(database, employeeId, year),
    repository.daysByType(database, employeeId, year - 1),
  ]);
  const sum = (rows: typeof used, typeId: string, status: string) =>
    rows
      .filter((row) => row.leaveTypeId === typeId && row.status === status)
      .reduce((total, row) => total + row.days, 0);
  return types.map((type) => {
    const carried = type.carryForward
      ? Math.max(0, type.daysPerYear - sum(before, type.id, "approved"))
      : 0;
    const entitled = type.daysPerYear + carried;
    const taken = sum(used, type.id, "approved");
    const pending = sum(used, type.id, "requested");
    return {
      leaveType: { id: type.id, code: type.code, name: type.name },
      year,
      entitledDays: entitled,
      takenDays: taken,
      pendingDays: pending,
      availableDays: Math.max(0, entitled - taken - pending),
    };
  });
}

export async function employeeBalances(
  context: AuthedContext,
  employeeId: string | "me",
  year: number,
): Promise<LeaveBalanceDto[]> {
  const employee =
    employeeId === "me" ? await ownEmployee(context) : await visibleEmployee(context, employeeId);
  return balances(db, employee.id, year);
}

async function leaveDtos(
  database: DbOrTx,
  rows: readonly LeaveRequestRow[],
): Promise<LeaveRequestDto[]> {
  const [people, types, user] = await Promise.all([
    repository.employeesByIds(
      database,
      rows.map((row) => row.employeeId),
    ),
    repository.listLeaveTypes(database, false),
    userRefs(
      database,
      rows.flatMap((row) => [row.requestedBy, row.decidedBy]),
    ),
  ]);
  return rows.map((row) => {
    const employee = people.find((candidate) => candidate.id === row.employeeId);
    const type = types.find((candidate) => candidate.id === row.leaveTypeId);
    if (!employee || !type) throw notFound("Leave request");
    return {
      id: row.id,
      employee: employeeRef(employee),
      leaveType: { id: type.id, code: type.code, name: type.name, isPaid: type.isPaid },
      fromDate: row.fromDate,
      toDate: row.toDate,
      days: Number(row.days),
      reason: row.reason,
      status: row.status,
      requestedAt: row.requestedAt.toISOString(),
      requestedBy: user(row.requestedBy),
      decidedAt: row.decidedAt?.toISOString() ?? null,
      decidedBy: user(row.decidedBy),
      decisionNote: row.decisionNote,
    };
  });
}

async function leaveDto(id: string): Promise<LeaveRequestDto> {
  const row = await repository.findLeaveRequest(db, id);
  if (!row) throw notFound("Leave request");
  const [dto] = await leaveDtos(db, [row]);
  if (!dto) throw notFound("Leave request");
  return dto;
}

/** Requests leave for oneself, or — with `leave.approve` — for an employee. */
export async function requestLeave(
  context: AuthedContext,
  body: z.output<typeof createLeaveRequestBodySchema>,
): Promise<{ request: LeaveRequestDto; created: boolean }> {
  const existing = await repository.findLeaveRequest(db, body.id);
  if (existing) return { request: await leaveDto(existing.id), created: false };
  const own = await hrRepository.employeeOfUser(db, context.actor.id);
  const forSelf = body.employeeId === undefined || body.employeeId === own?.id;
  if (!forSelf && !context.actor.permissions.has("leave.approve")) throw forbidden();
  const employee = forSelf
    ? await ownEmployee(context)
    : await visibleEmployee(context, body.employeeId ?? "");
  if (body.fromDate.slice(0, 4) !== body.toDate.slice(0, 4)) {
    throw invalid("toDate", "Request leave in each calendar year separately");
  }
  const type = await repository.findLeaveType(db, body.leaveTypeId);
  if (!type?.isActive) throw invalid("leaveTypeId", "Choose a leave type in use");
  await db.transaction(async (tx) => {
    await hrRepository.lockEmployee(tx, employee.id);
    const overlapping = await repository.liveRequestsBetween(
      tx,
      employee.id,
      body.fromDate,
      body.toDate,
    );
    if (overlapping.length > 0) {
      throw ruleError(
        BUSINESS_RULES.LEAVE_OVERLAP,
        "There is leave on some of these days already",
        { leaveRequestId: overlapping[0]?.id },
      );
    }
    const holidays = await repository.holidaysBetween(
      tx,
      body.fromDate,
      body.toDate,
      employee.branchId,
    );
    // D-159 (Q-HR1): the employee's rostered days off are not charged as leave either.
    const daysOff = (await getSetting("hr.leaveSkipsDayOff", employee.branchId, tx))
      ? (
          await repository.rosterBetween(tx, {
            employeeIds: [employee.id],
            from: body.fromDate,
            to: body.toDate,
          })
        )
          .filter((row) => row.roster.isDayOff)
          .map((row) => row.roster.workDate)
      : [];
    const days = leaveDays(
      body.fromDate,
      body.toDate,
      new Set([...holidays.map((row) => row.date), ...daysOff]),
      body.halfDay,
    );
    if (days === 0) throw invalid("fromDate", "These days are all holidays or days off");
    if (type.isPaid) {
      const balance = (await balances(tx, employee.id, Number(body.fromDate.slice(0, 4)))).find(
        (row) => row.leaveType.id === type.id,
      );
      if (!balance || balance.availableDays < days) {
        throw ruleError(
          BUSINESS_RULES.LEAVE_BALANCE,
          `Only ${balance?.availableDays ?? 0} day(s) of ${type.name} are left`,
          { availableDays: balance?.availableDays ?? 0, requestedDays: days },
        );
      }
    }
    await repository.insertLeaveRequest(tx, {
      id: body.id,
      employeeId: employee.id,
      leaveTypeId: type.id,
      fromDate: body.fromDate,
      toDate: body.toDate,
      days: days.toFixed(1),
      reason: body.reason,
      requestedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "leave.requested",
      entityType: "leave_request",
      entityId: body.id,
      branchId: employee.branchId,
      after: {
        employeeId: employee.id,
        leaveTypeId: type.id,
        fromDate: body.fromDate,
        toDate: body.toDate,
        days,
      },
    });
  });
  return { request: await leaveDto(body.id), created: true };
}

export async function listLeave(
  context: AuthedContext,
  query: z.output<typeof leaveRequestListQuerySchema>,
): Promise<{ rows: LeaveRequestDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { page, pageSize, sort, mine, ...filters } = query;
  let scope = context.actor.branchIds;
  let employeeId = filters.employeeId;
  if (mine === "true") {
    employeeId = (await ownEmployee(context)).id;
    scope = "all";
  } else if (!context.actor.permissions.has("leave.view")) {
    throw forbidden();
  }
  const result = await repository.listLeaveRequests(
    db,
    { ...filters, employeeId, scope },
    { page, pageSize, sort },
  );
  return { rows: await leaveDtos(db, result.rows), total: result.total };
}

export async function decideLeave(
  context: AuthedContext,
  id: string,
  body: z.output<typeof decideLeaveBodySchema>,
): Promise<LeaveRequestDto> {
  const request = await repository.findLeaveRequest(db, id);
  if (!request) throw notFound("Leave request");
  const employee = await visibleEmployee(context, request.employeeId);
  if (employee.userId === context.actor.id) {
    throw ruleError(BUSINESS_RULES.SELF_APPROVAL, "Someone else decides your leave");
  }
  await db.transaction(async (tx) => {
    const locked = await repository.lockLeaveRequest(tx, id);
    if (!locked || locked.status !== "requested") {
      throw invalid("decision", "Only requested leave is approved or rejected");
    }
    await repository.updateLeaveRequest(tx, id, {
      status: body.decision === "approve" ? "approved" : "rejected",
      decidedAt: new Date(),
      decidedBy: context.actor.id,
      decisionNote: body.note,
    });
    await audit.record(tx, context, {
      action: "leave.decided",
      entityType: "leave_request",
      entityId: id,
      branchId: employee.branchId,
      before: { status: locked.status },
      after: { status: body.decision === "approve" ? "approved" : "rejected" },
      reason: body.note,
    });
  });
  return leaveDto(id);
}

/** The requester withdraws a request; an approver cancels approved leave not yet begun. */
export async function cancelLeave(context: AuthedContext, id: string): Promise<LeaveRequestDto> {
  const request = await repository.findLeaveRequest(db, id);
  if (!request) throw notFound("Leave request");
  const employee = await hrRepository.findEmployee(db, request.employeeId);
  if (!employee) throw notFound("Leave request");
  const own = employee.userId === context.actor.id;
  const approver =
    context.actor.permissions.has("leave.approve") && isBranchVisible(context, employee.branchId);
  if (!own && !approver) throw notFound("Leave request");
  const today = businessDateOf(new Date());
  await db.transaction(async (tx) => {
    const locked = await repository.lockLeaveRequest(tx, id);
    if (!locked) throw notFound("Leave request");
    const allowed =
      (locked.status === "requested" && (own || approver)) ||
      (locked.status === "approved" && approver && locked.fromDate > today);
    if (!allowed) throw invalid("id", "This leave can no longer be cancelled");
    await repository.updateLeaveRequest(tx, id, { status: "cancelled" });
    await audit.record(tx, context, {
      action: "leave.cancelled",
      entityType: "leave_request",
      entityId: id,
      branchId: employee.branchId,
      before: { status: locked.status },
      after: { status: "cancelled" },
    });
  });
  return leaveDto(id);
}

// Holidays --------------------------------------------------------------------------------------

export async function holidays(
  context: AuthedContext,
  year: number,
  branchId: string | undefined,
): Promise<HolidayDto[]> {
  if (branchId) assertBranchInScope(context, branchId);
  const rows = await repository.holidaysBetween(db, `${year}-01-01`, `${year}-12-31`, branchId);
  const branches = await branchRefs(
    db,
    rows.flatMap((row) => (row.branchId ? [row.branchId] : [])),
  );
  return rows
    .filter((row) => row.branchId === null || isBranchVisible(context, row.branchId))
    .map((row) => ({
      id: row.id,
      date: row.date,
      name: row.name,
      branch: row.branchId ? (branches.get(row.branchId) ?? null) : null,
    }));
}

export async function addHoliday(
  context: AuthedContext,
  body: z.output<typeof createHolidayBodySchema>,
): Promise<HolidayDto[]> {
  if (body.branchId) assertBranchInScope(context, body.branchId);
  else if (context.actor.branchIds !== "all") {
    throw forbidden("A holiday for every branch needs access to every branch");
  }
  const existing = await repository.findHoliday(db, body.id);
  if (!existing) {
    try {
      await db.transaction(async (tx) => {
        await repository.insertHoliday(tx, body);
        await audit.record(tx, context, {
          action: "holiday.created",
          entityType: "holiday",
          entityId: body.id,
          branchId: body.branchId,
          after: body,
        });
      });
    } catch (error) {
      if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION)) {
        throw invalid("date", "There is a holiday on this day already");
      }
      throw error;
    }
  }
  return holidays(context, Number(body.date.slice(0, 4)), body.branchId ?? undefined);
}

export async function removeHoliday(context: AuthedContext, id: string): Promise<void> {
  const row = await repository.findHoliday(db, id);
  if (!row) throw notFound("Holiday");
  if (row.branchId) assertBranchInScope(context, row.branchId);
  else if (context.actor.branchIds !== "all") throw forbidden();
  await db.transaction(async (tx) => {
    await repository.deleteHoliday(tx, id);
    await audit.record(tx, context, {
      action: "holiday.removed",
      entityType: "holiday",
      entityId: id,
      branchId: row.branchId,
      before: { date: row.date, name: row.name },
    });
  });
}
