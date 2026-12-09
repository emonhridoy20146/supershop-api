import type { AttendanceStatus, LeaveRequestStatus } from "@supershop/shared";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lte,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  attendance,
  employees,
  holidays,
  leaveRequests,
  leaveTypes,
  rosters,
} from "../../db/schema";
import { pageWindow } from "../../lib/pagination";
import { openEmployee } from "./sensitive";

export type RosterRow = typeof rosters.$inferSelect;
export type AttendanceRow = typeof attendance.$inferSelect;
export type LeaveTypeRow = typeof leaveTypes.$inferSelect;
export type LeaveRequestRow = typeof leaveRequests.$inferSelect;
export type HolidayRow = typeof holidays.$inferSelect;

// Rosters ---------------------------------------------------------------------------------------

export function rosterBetween(
  database: DbOrTx,
  filters: { branchId?: string; employeeIds?: readonly string[]; from: string; to: string },
) {
  return database
    .select({
      roster: rosters,
      employee: { id: employees.id, code: employees.code, name: employees.name },
    })
    .from(rosters)
    .innerJoin(employees, eq(employees.id, rosters.employeeId))
    .where(
      and(
        filters.branchId ? eq(rosters.branchId, filters.branchId) : undefined,
        filters.employeeIds ? inArray(rosters.employeeId, [...filters.employeeIds]) : undefined,
        gte(rosters.workDate, filters.from),
        lte(rosters.workDate, filters.to),
      ),
    )
    .orderBy(asc(rosters.workDate), asc(employees.code));
}

export async function rosterOf(database: DbOrTx, employeeId: string, workDate: string) {
  const [row] = await database
    .select()
    .from(rosters)
    .where(and(eq(rosters.employeeId, employeeId), eq(rosters.workDate, workDate)));
  return row;
}

export async function upsertRoster(tx: Tx, row: typeof rosters.$inferInsert) {
  await tx
    .insert(rosters)
    .values(row)
    .onConflictDoUpdate({
      target: [rosters.employeeId, rosters.workDate],
      set: {
        branchId: row.branchId,
        shiftStart: row.shiftStart,
        shiftEnd: row.shiftEnd,
        endsNextDay: row.endsNextDay,
        isDayOff: row.isDayOff,
        updatedAt: new Date(),
      },
    });
}

export async function clearRoster(tx: Tx, employeeId: string, workDate: string) {
  await tx
    .delete(rosters)
    .where(and(eq(rosters.employeeId, employeeId), eq(rosters.workDate, workDate)));
}

export async function employeesByIds(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return [];
  const rows = await database
    .select()
    .from(employees)
    .where(inArray(employees.id, [...new Set(ids)]));
  return rows.map(openEmployee);
}

export async function employeesByCodes(database: DbOrTx, codes: readonly string[]) {
  if (codes.length === 0) return [];
  const rows = await database
    .select()
    .from(employees)
    .where(inArray(employees.code, [...new Set(codes)]));
  return rows.map(openEmployee);
}

// Attendance ------------------------------------------------------------------------------------

export async function attendanceOf(database: DbOrTx, employeeId: string, workDate: string) {
  const [row] = await database
    .select()
    .from(attendance)
    .where(and(eq(attendance.employeeId, employeeId), eq(attendance.workDate, workDate)));
  return row;
}

export async function lockAttendance(tx: Tx, employeeId: string, workDate: string) {
  const [row] = await tx
    .select()
    .from(attendance)
    .where(and(eq(attendance.employeeId, employeeId), eq(attendance.workDate, workDate)))
    .for("update");
  return row;
}

export async function findAttendance(database: DbOrTx, id: string) {
  const [row] = await database.select().from(attendance).where(eq(attendance.id, id));
  return row;
}

export async function insertAttendance(tx: Tx, row: typeof attendance.$inferInsert) {
  await tx.insert(attendance).values(row);
}

export async function updateAttendance(
  tx: Tx,
  id: string,
  changes: Partial<typeof attendance.$inferInsert>,
) {
  await tx
    .update(attendance)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(attendance.id, id));
}

export async function listAttendance(
  database: DbOrTx,
  filters: {
    scope: ReadonlySet<string> | "all";
    branchId?: string | undefined;
    employeeId?: string | undefined;
    status?: AttendanceStatus | undefined;
    from?: string | undefined;
    to?: string | undefined;
  },
  page: { page: number; pageSize: number; sort: { direction: "asc" | "desc" } },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.scope !== "all") {
    if (filters.scope.size === 0) return { rows: [], total: 0 };
    conditions.push(inArray(attendance.branchId, [...filters.scope]));
  }
  if (filters.branchId) conditions.push(eq(attendance.branchId, filters.branchId));
  if (filters.employeeId) conditions.push(eq(attendance.employeeId, filters.employeeId));
  if (filters.status) conditions.push(eq(attendance.status, filters.status));
  if (filters.from) conditions.push(gte(attendance.workDate, filters.from));
  if (filters.to) conditions.push(lte(attendance.workDate, filters.to));
  const where = and(...conditions);
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(attendance)
      .where(where)
      .orderBy(direction(attendance.workDate), asc(attendance.id))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(attendance).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

// Leave -----------------------------------------------------------------------------------------

export function listLeaveTypes(database: DbOrTx, activeOnly: boolean) {
  return database
    .select()
    .from(leaveTypes)
    .where(activeOnly ? eq(leaveTypes.isActive, true) : undefined)
    .orderBy(asc(leaveTypes.code));
}

export async function findLeaveType(database: DbOrTx, id: string) {
  const [row] = await database.select().from(leaveTypes).where(eq(leaveTypes.id, id));
  return row;
}

export async function insertLeaveType(tx: Tx, row: typeof leaveTypes.$inferInsert) {
  await tx.insert(leaveTypes).values(row);
}

export async function updateLeaveType(
  tx: Tx,
  id: string,
  changes: Partial<typeof leaveTypes.$inferInsert>,
) {
  await tx.update(leaveTypes).set(changes).where(eq(leaveTypes.id, id));
}

/** An employee's requests that are not rejected or cancelled, overlapping a period. */
export function liveRequestsBetween(
  database: DbOrTx,
  employeeId: string,
  from: string,
  to: string,
  exceptId?: string,
) {
  return database
    .select()
    .from(leaveRequests)
    .where(
      and(
        eq(leaveRequests.employeeId, employeeId),
        inArray(leaveRequests.status, ["requested", "approved"]),
        lte(leaveRequests.fromDate, to),
        gte(leaveRequests.toDate, from),
        exceptId ? ne(leaveRequests.id, exceptId) : undefined,
      ),
    );
}

export async function findLeaveRequest(database: DbOrTx, id: string) {
  const [row] = await database.select().from(leaveRequests).where(eq(leaveRequests.id, id));
  return row;
}

export async function lockLeaveRequest(tx: Tx, id: string) {
  const [row] = await tx.select().from(leaveRequests).where(eq(leaveRequests.id, id)).for("update");
  return row;
}

export async function insertLeaveRequest(tx: Tx, row: typeof leaveRequests.$inferInsert) {
  await tx.insert(leaveRequests).values(row);
}

export async function updateLeaveRequest(
  tx: Tx,
  id: string,
  changes: Partial<typeof leaveRequests.$inferInsert>,
) {
  await tx.update(leaveRequests).set(changes).where(eq(leaveRequests.id, id));
}

export async function listLeaveRequests(
  database: DbOrTx,
  filters: {
    scope: ReadonlySet<string> | "all";
    branchId?: string | undefined;
    employeeId?: string | undefined;
    status?: LeaveRequestStatus | undefined;
  },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "fromDate" | "requestedAt"; direction: "asc" | "desc" };
  },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.scope !== "all") {
    if (filters.scope.size === 0) return { rows: [], total: 0 };
    conditions.push(inArray(employees.branchId, [...filters.scope]));
  }
  if (filters.branchId) conditions.push(eq(employees.branchId, filters.branchId));
  if (filters.employeeId) conditions.push(eq(leaveRequests.employeeId, filters.employeeId));
  if (filters.status) conditions.push(eq(leaveRequests.status, filters.status));
  const where = and(...conditions);
  const column =
    page.sort.field === "requestedAt" ? leaveRequests.requestedAt : leaveRequests.fromDate;
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select({ request: leaveRequests })
      .from(leaveRequests)
      .innerJoin(employees, eq(employees.id, leaveRequests.employeeId))
      .where(where)
      .orderBy(direction(column), asc(leaveRequests.id))
      .limit(limit)
      .offset(offset),
    database
      .select({ n: count() })
      .from(leaveRequests)
      .innerJoin(employees, eq(employees.id, leaveRequests.employeeId))
      .where(where),
  ]);
  return { rows: rows.map((row) => row.request), total: total?.n ?? 0 };
}

/** Requested and approved days per leave type of an employee in a calendar year. */
export async function daysByType(database: DbOrTx, employeeId: string, year: number) {
  const rows = await database
    .select({
      leaveTypeId: leaveRequests.leaveTypeId,
      status: leaveRequests.status,
      days: sql<string>`sum(${leaveRequests.days})::text`,
    })
    .from(leaveRequests)
    .where(
      and(
        eq(leaveRequests.employeeId, employeeId),
        inArray(leaveRequests.status, ["requested", "approved"]),
        sql`extract(year from ${leaveRequests.fromDate}) = ${year}`,
      ),
    )
    .groupBy(leaveRequests.leaveTypeId, leaveRequests.status);
  return rows.map((row) => ({ ...row, days: Number(row.days) }));
}

// Holidays --------------------------------------------------------------------------------------

export function holidaysBetween(
  database: DbOrTx,
  from: string,
  to: string,
  branchId?: string | undefined,
) {
  return database
    .select()
    .from(holidays)
    .where(
      and(
        gte(holidays.date, from),
        lte(holidays.date, to),
        branchId ? or(isNull(holidays.branchId), eq(holidays.branchId, branchId)) : undefined,
      ),
    )
    .orderBy(asc(holidays.date));
}

export async function findHoliday(database: DbOrTx, id: string) {
  const [row] = await database.select().from(holidays).where(eq(holidays.id, id));
  return row;
}

export async function insertHoliday(tx: Tx, row: typeof holidays.$inferInsert) {
  await tx.insert(holidays).values(row);
}

export async function deleteHoliday(tx: Tx, id: string) {
  await tx.delete(holidays).where(eq(holidays.id, id));
}
