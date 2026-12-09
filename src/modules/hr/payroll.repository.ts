import type { FinalSettlementStatus, PayrollRunStatus } from "@supershop/shared";
import { and, asc, count, desc, eq, gte, inArray, lte, ne, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  maternityLeaves,
  attendance,
  employeeAdvances,
  employees,
  finalSettlementLines,
  finalSettlements,
  leaveRequests,
  leaveTypes,
  payrollRuns,
  payslipLines,
  payslips,
} from "../../db/schema";
import { pageWindow } from "../../lib/pagination";
import { openEmployee } from "./sensitive";

export type PayrollRunRow = typeof payrollRuns.$inferSelect;
export type PayslipRow = typeof payslips.$inferSelect;
export type PayslipLineRow = typeof payslipLines.$inferSelect;
export type AdvanceRow = typeof employeeAdvances.$inferSelect;
export type SettlementRow = typeof finalSettlements.$inferSelect;
export type SettlementLineRow = typeof finalSettlementLines.$inferSelect;

type Scope = ReadonlySet<string> | "all";

// Runs ------------------------------------------------------------------------------------------

export async function findRun(database: DbOrTx, id: string) {
  const [row] = await database.select().from(payrollRuns).where(eq(payrollRuns.id, id));
  return row;
}

export async function lockRun(tx: Tx, id: string) {
  const [row] = await tx.select().from(payrollRuns).where(eq(payrollRuns.id, id)).for("update");
  return row;
}

export async function insertRun(tx: Tx, row: typeof payrollRuns.$inferInsert) {
  await tx.insert(payrollRuns).values(row);
}

export async function updateRun(
  tx: Tx,
  id: string,
  changes: Partial<typeof payrollRuns.$inferInsert>,
) {
  await tx.update(payrollRuns).set(changes).where(eq(payrollRuns.id, id));
}

/** Live (not cancelled) runs of a period. */
export function liveRunsOf(database: DbOrTx, period: string) {
  return database
    .select()
    .from(payrollRuns)
    .where(and(eq(payrollRuns.period, period), ne(payrollRuns.status, "cancelled")));
}

export async function listRuns(
  database: DbOrTx,
  filters: {
    scope: Scope;
    branchId?: string | undefined;
    status?: PayrollRunStatus | undefined;
    period?: string | undefined;
  },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "period" | "createdAt"; direction: "asc" | "desc" };
  },
) {
  const conditions: (SQL | undefined)[] = [];
  // A business-wide run is seen only by those who see every branch.
  if (filters.scope !== "all") {
    if (filters.scope.size === 0) return { rows: [], total: 0 };
    conditions.push(inArray(payrollRuns.branchId, [...filters.scope]));
  }
  if (filters.branchId) conditions.push(eq(payrollRuns.branchId, filters.branchId));
  if (filters.status) conditions.push(eq(payrollRuns.status, filters.status));
  if (filters.period) conditions.push(eq(payrollRuns.period, filters.period));
  const where = and(...conditions);
  const column = page.sort.field === "createdAt" ? payrollRuns.createdAt : payrollRuns.period;
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(payrollRuns)
      .where(where)
      .orderBy(direction(column), asc(payrollRuns.id))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(payrollRuns).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

// Payslips --------------------------------------------------------------------------------------

export function payslipsOfRuns(database: DbOrTx, runIds: readonly string[]) {
  if (runIds.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(payslips)
    .where(inArray(payslips.runId, [...runIds]))
    .orderBy(asc(payslips.id));
}

export function linesOfPayslips(database: DbOrTx, payslipIds: readonly string[]) {
  if (payslipIds.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(payslipLines)
    .where(inArray(payslipLines.payslipId, [...payslipIds]))
    .orderBy(asc(payslipLines.id));
}

export async function findPayslip(database: DbOrTx, id: string) {
  const [row] = await database.select().from(payslips).where(eq(payslips.id, id));
  return row;
}

export async function insertPayslips(
  tx: Tx,
  rows: (typeof payslips.$inferInsert)[],
  lines: (typeof payslipLines.$inferInsert)[],
) {
  if (rows.length > 0) await tx.insert(payslips).values(rows);
  if (lines.length > 0) await tx.insert(payslipLines).values(lines);
}

export async function updatePayslip(
  tx: Tx,
  id: string,
  changes: Partial<typeof payslips.$inferInsert>,
) {
  await tx.update(payslips).set(changes).where(eq(payslips.id, id));
}

export async function insertPayslipLine(tx: Tx, row: typeof payslipLines.$inferInsert) {
  await tx.insert(payslipLines).values(row);
}

export async function deletePayslipLine(tx: Tx, id: string) {
  await tx.delete(payslipLines).where(eq(payslipLines.id, id));
}

/** A draft run's payslips are worked out again from scratch (nothing is posted yet). */
export async function deletePayslipsOfRun(tx: Tx, runId: string) {
  const ids = (
    await tx.select({ id: payslips.id }).from(payslips).where(eq(payslips.runId, runId))
  ).map((row) => row.id);
  if (ids.length === 0) return;
  await tx.delete(payslipLines).where(inArray(payslipLines.payslipId, ids));
  await tx.delete(payslips).where(inArray(payslips.id, ids));
}

export async function markPayslipsPaid(
  tx: Tx,
  ids: readonly string[],
  paid: { paidAt: Date; paymentRef: string },
) {
  if (ids.length === 0) return;
  await tx
    .update(payslips)
    .set(paid)
    .where(inArray(payslips.id, [...ids]));
}

export async function listPayslips(
  database: DbOrTx,
  filters: {
    scope: Scope;
    employeeId?: string | undefined;
    runId?: string | undefined;
    approvedOnly: boolean;
  },
  page: { page: number; pageSize: number; sort: { direction: "asc" | "desc" } },
) {
  const conditions: (SQL | undefined)[] = [
    filters.approvedOnly
      ? inArray(payrollRuns.status, ["approved", "paid"])
      : ne(payrollRuns.status, "cancelled"),
  ];
  if (filters.scope !== "all") {
    if (filters.scope.size === 0) return { rows: [], total: 0 };
    conditions.push(inArray(employees.branchId, [...filters.scope]));
  }
  if (filters.employeeId) conditions.push(eq(payslips.employeeId, filters.employeeId));
  if (filters.runId) conditions.push(eq(payslips.runId, filters.runId));
  const where = and(...conditions);
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const base = () =>
    database
      .select({ payslip: payslips })
      .from(payslips)
      .innerJoin(payrollRuns, eq(payrollRuns.id, payslips.runId))
      .innerJoin(employees, eq(employees.id, payslips.employeeId));
  const [rows, [total]] = await Promise.all([
    base()
      .where(where)
      .orderBy(direction(payrollRuns.period), asc(employees.code))
      .limit(limit)
      .offset(offset),
    database
      .select({ n: count() })
      .from(payslips)
      .innerJoin(payrollRuns, eq(payrollRuns.id, payslips.runId))
      .innerJoin(employees, eq(employees.id, payslips.employeeId))
      .where(where),
  ]);
  return { rows: rows.map((row) => row.payslip), total: total?.n ?? 0 };
}

/** Employees with a payslip in a live run of a period, other than `exceptRunId`. */
export async function employeesInLiveRuns(
  database: DbOrTx,
  period: string,
  exceptRunId: string,
): Promise<Set<string>> {
  const rows = await database
    .select({ employeeId: payslips.employeeId })
    .from(payslips)
    .innerJoin(payrollRuns, eq(payrollRuns.id, payslips.runId))
    .where(
      and(
        eq(payrollRuns.period, period),
        ne(payrollRuns.status, "cancelled"),
        ne(payrollRuns.id, exceptRunId),
      ),
    );
  return new Set(rows.map((row) => row.employeeId));
}

/** Festival bonuses already paid to each employee in approved or paid runs of a year. */
export async function bonusesInYear(
  database: DbOrTx,
  employeeIds: readonly string[],
  year: number,
): Promise<Map<string, number>> {
  if (employeeIds.length === 0) return new Map();
  const rows = await database
    .select({ employeeId: payslips.employeeId, n: count() })
    .from(payslipLines)
    .innerJoin(payslips, eq(payslips.id, payslipLines.payslipId))
    .innerJoin(payrollRuns, eq(payrollRuns.id, payslips.runId))
    .where(
      and(
        eq(payslipLines.code, "festival_bonus"),
        inArray(payrollRuns.status, ["approved", "paid"]),
        sql`left(${payrollRuns.period}, 4) = ${String(year)}`,
        inArray(payslips.employeeId, [...employeeIds]),
      ),
    )
    .groupBy(payslips.employeeId);
  return new Map(rows.map((row) => [row.employeeId, row.n]));
}

/** The periods of an employee's payslips in live runs, latest first, with the run's status. */
export function payrollPeriodsOf(database: DbOrTx, employeeId: string) {
  return database
    .select({ period: payrollRuns.period, status: payrollRuns.status })
    .from(payslips)
    .innerJoin(payrollRuns, eq(payrollRuns.id, payslips.runId))
    .where(and(eq(payslips.employeeId, employeeId), ne(payrollRuns.status, "cancelled")))
    .orderBy(desc(payrollRuns.period));
}

// Inputs of a payslip ---------------------------------------------------------------------------

/** Staff a run covers: not separated, joined by the end of the period. */
export async function employeesForRun(
  database: DbOrTx,
  branchId: string | null,
  periodEnd: string,
) {
  const rows = await database
    .select()
    .from(employees)
    .where(
      and(
        ne(employees.status, "separated"),
        lte(employees.joinedOn, periodEnd),
        branchId ? eq(employees.branchId, branchId) : undefined,
      ),
    )
    .orderBy(asc(employees.code));
  return rows.map(openEmployee);
}

export function attendanceBetween(
  database: DbOrTx,
  employeeIds: readonly string[],
  from: string,
  to: string,
) {
  if (employeeIds.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(attendance)
    .where(
      and(
        inArray(attendance.employeeId, [...employeeIds]),
        gte(attendance.workDate, from),
        lte(attendance.workDate, to),
      ),
    );
}

/** Approved leave overlapping a period, with whether its type is paid. */
export function approvedLeaveBetween(
  database: DbOrTx,
  employeeIds: readonly string[],
  from: string,
  to: string,
) {
  if (employeeIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      employeeId: leaveRequests.employeeId,
      fromDate: leaveRequests.fromDate,
      toDate: leaveRequests.toDate,
      days: leaveRequests.days,
      isPaid: leaveTypes.isPaid,
    })
    .from(leaveRequests)
    .innerJoin(leaveTypes, eq(leaveTypes.id, leaveRequests.leaveTypeId))
    .where(
      and(
        inArray(leaveRequests.employeeId, [...employeeIds]),
        eq(leaveRequests.status, "approved"),
        lte(leaveRequests.fromDate, to),
        gte(leaveRequests.toDate, from),
      ),
    );
}

// Advances --------------------------------------------------------------------------------------

export async function findAdvance(database: DbOrTx, id: string) {
  const [row] = await database.select().from(employeeAdvances).where(eq(employeeAdvances.id, id));
  return row;
}

export async function insertAdvance(tx: Tx, row: typeof employeeAdvances.$inferInsert) {
  await tx.insert(employeeAdvances).values(row);
}

/** Advances not yet repaid, oldest first. */
export function openAdvances(database: DbOrTx, employeeIds: readonly string[]) {
  if (employeeIds.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(employeeAdvances)
    .where(
      and(
        inArray(employeeAdvances.employeeId, [...employeeIds]),
        sql`${employeeAdvances.recoveredPaisa} < ${employeeAdvances.amountPaisa}`,
      ),
    )
    .orderBy(asc(employeeAdvances.givenOn), asc(employeeAdvances.id));
}

export function lockOpenAdvances(tx: Tx, employeeId: string) {
  return tx
    .select()
    .from(employeeAdvances)
    .where(
      and(
        eq(employeeAdvances.employeeId, employeeId),
        sql`${employeeAdvances.recoveredPaisa} < ${employeeAdvances.amountPaisa}`,
      ),
    )
    .orderBy(asc(employeeAdvances.givenOn), asc(employeeAdvances.id))
    .for("update");
}

export async function setRecovered(tx: Tx, id: string, recoveredPaisa: number) {
  await tx.update(employeeAdvances).set({ recoveredPaisa }).where(eq(employeeAdvances.id, id));
}

export async function listAdvances(
  database: DbOrTx,
  filters: {
    scope: Scope;
    employeeId?: string | undefined;
    branchId?: string | undefined;
    open?: "true" | "false" | undefined;
  },
  page: { page: number; pageSize: number; sort: { direction: "asc" | "desc" } },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.scope !== "all") {
    if (filters.scope.size === 0) return { rows: [], total: 0 };
    conditions.push(inArray(employees.branchId, [...filters.scope]));
  }
  if (filters.employeeId) conditions.push(eq(employeeAdvances.employeeId, filters.employeeId));
  if (filters.branchId) conditions.push(eq(employees.branchId, filters.branchId));
  if (filters.open === "true") {
    conditions.push(sql`${employeeAdvances.recoveredPaisa} < ${employeeAdvances.amountPaisa}`);
  }
  if (filters.open === "false") {
    conditions.push(sql`${employeeAdvances.recoveredPaisa} = ${employeeAdvances.amountPaisa}`);
  }
  const where = and(...conditions);
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select({ advance: employeeAdvances })
      .from(employeeAdvances)
      .innerJoin(employees, eq(employees.id, employeeAdvances.employeeId))
      .where(where)
      .orderBy(direction(employeeAdvances.givenOn), asc(employeeAdvances.id))
      .limit(limit)
      .offset(offset),
    database
      .select({ n: count() })
      .from(employeeAdvances)
      .innerJoin(employees, eq(employees.id, employeeAdvances.employeeId))
      .where(where),
  ]);
  return { rows: rows.map((row) => row.advance), total: total?.n ?? 0 };
}

// Final settlements -----------------------------------------------------------------------------

export async function findSettlement(database: DbOrTx, id: string) {
  const [row] = await database.select().from(finalSettlements).where(eq(finalSettlements.id, id));
  return row;
}

export async function lockSettlement(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(finalSettlements)
    .where(eq(finalSettlements.id, id))
    .for("update");
  return row;
}

export async function liveSettlementOf(database: DbOrTx, employeeId: string) {
  const [row] = await database
    .select()
    .from(finalSettlements)
    .where(
      and(eq(finalSettlements.employeeId, employeeId), ne(finalSettlements.status, "cancelled")),
    );
  return row;
}

export async function insertSettlement(
  tx: Tx,
  row: typeof finalSettlements.$inferInsert,
  lines: (typeof finalSettlementLines.$inferInsert)[],
) {
  await tx.insert(finalSettlements).values(row);
  if (lines.length > 0) await tx.insert(finalSettlementLines).values(lines);
}

export async function updateSettlement(
  tx: Tx,
  id: string,
  changes: Partial<typeof finalSettlements.$inferInsert>,
) {
  await tx.update(finalSettlements).set(changes).where(eq(finalSettlements.id, id));
}

export function linesOfSettlements(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(finalSettlementLines)
    .where(inArray(finalSettlementLines.settlementId, [...ids]))
    .orderBy(asc(finalSettlementLines.id));
}

export async function listSettlements(
  database: DbOrTx,
  filters: {
    scope: Scope;
    branchId?: string | undefined;
    status?: FinalSettlementStatus | undefined;
  },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "leftOn" | "createdAt"; direction: "asc" | "desc" };
  },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.scope !== "all") {
    if (filters.scope.size === 0) return { rows: [], total: 0 };
    conditions.push(inArray(finalSettlements.branchId, [...filters.scope]));
  }
  if (filters.branchId) conditions.push(eq(finalSettlements.branchId, filters.branchId));
  if (filters.status) conditions.push(eq(finalSettlements.status, filters.status));
  const where = and(...conditions);
  const column =
    page.sort.field === "createdAt" ? finalSettlements.createdAt : finalSettlements.leftOn;
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(finalSettlements)
      .where(where)
      .orderBy(direction(column), asc(finalSettlements.id))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(finalSettlements).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

/** HRM-15: maternity leaves (not cancelled) overlapping a period. */
export function maternityBetween(
  database: DbOrTx,
  employeeIds: readonly string[],
  from: string,
  to: string,
) {
  if (employeeIds.length === 0)
    return Promise.resolve([] as (typeof maternityLeaves.$inferSelect)[]);
  return database
    .select()
    .from(maternityLeaves)
    .where(
      and(
        inArray(maternityLeaves.employeeId, [...employeeIds]),
        eq(maternityLeaves.cancelled, false),
        lte(maternityLeaves.startsOn, to),
        gte(maternityLeaves.endsOn, from),
      ),
    );
}
