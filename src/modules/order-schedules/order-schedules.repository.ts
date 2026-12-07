import { and, asc, desc, eq, inArray, lte, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  branches,
  customers,
  deliverySlots,
  orderScheduleLines,
  orderScheduleRuns,
  orderSchedules,
  orders,
} from "../../db/schema";

export type ScheduleRow = typeof orderSchedules.$inferSelect;
export type ScheduleLineRow = typeof orderScheduleLines.$inferSelect;
export type ScheduleRunRow = typeof orderScheduleRuns.$inferSelect;

/** Runs shown with a schedule (newest first). */
const RUNS_SHOWN = 10;

export async function insertSchedule(
  tx: Tx,
  row: typeof orderSchedules.$inferInsert,
  lines: readonly (typeof orderScheduleLines.$inferInsert)[],
) {
  await tx.insert(orderSchedules).values(row);
  if (lines.length > 0) await tx.insert(orderScheduleLines).values([...lines]);
}

export async function findSchedule(database: DbOrTx, id: string) {
  const [row] = await database.select().from(orderSchedules).where(eq(orderSchedules.id, id));
  return row ?? null;
}

export async function lockSchedule(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(orderSchedules)
    .where(eq(orderSchedules.id, id))
    .for("update");
  return row ?? null;
}

export async function updateSchedule(
  tx: Tx,
  id: string,
  values: Partial<typeof orderSchedules.$inferInsert>,
) {
  await tx
    .update(orderSchedules)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(orderSchedules.id, id));
}

/** Replaces the lines (only while the schedule has not run them — lines are not a ledger). */
export async function replaceLines(
  tx: Tx,
  scheduleId: string,
  lines: readonly (typeof orderScheduleLines.$inferInsert)[],
) {
  await tx.delete(orderScheduleLines).where(eq(orderScheduleLines.scheduleId, scheduleId));
  if (lines.length > 0) await tx.insert(orderScheduleLines).values([...lines]);
}

export async function linesOf(database: DbOrTx, scheduleIds: readonly string[]) {
  if (scheduleIds.length === 0) return [];
  return database
    .select()
    .from(orderScheduleLines)
    .where(inArray(orderScheduleLines.scheduleId, [...scheduleIds]))
    .orderBy(asc(orderScheduleLines.scheduleId), asc(orderScheduleLines.lineNo));
}

export async function runsOf(database: DbOrTx, scheduleId: string) {
  return database
    .select({ run: orderScheduleRuns, orderNumber: orders.number })
    .from(orderScheduleRuns)
    .leftJoin(orders, eq(orders.id, orderScheduleRuns.orderId))
    .where(eq(orderScheduleRuns.scheduleId, scheduleId))
    .orderBy(desc(orderScheduleRuns.runOn))
    .limit(RUNS_SHOWN);
}

export async function insertRun(tx: Tx, row: typeof orderScheduleRuns.$inferInsert) {
  await tx.insert(orderScheduleRuns).values(row);
}

/** Active and paused schedules of a customer (the per-customer limit). */
export async function liveCountOf(database: DbOrTx, customerId: string): Promise<number> {
  const [row] = await database
    .select({ count: sql<number>`count(*)::int` })
    .from(orderSchedules)
    .where(
      and(
        eq(orderSchedules.customerId, customerId),
        inArray(orderSchedules.status, ["active", "paused"]),
      ),
    );
  return row?.count ?? 0;
}

/** Active schedules due on or before the day, oldest first. */
export async function dueOn(database: DbOrTx, date: string) {
  return database
    .select({ id: orderSchedules.id })
    .from(orderSchedules)
    .where(and(eq(orderSchedules.status, "active"), lte(orderSchedules.nextRunOn, date)))
    .orderBy(asc(orderSchedules.nextRunOn), asc(orderSchedules.id));
}

export async function findSlot(database: DbOrTx, id: string) {
  const [row] = await database.select().from(deliverySlots).where(eq(deliverySlots.id, id));
  return row ?? null;
}

export async function listSchedules(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: { limit: number; offset: number },
) {
  const [rows, [count]] = await Promise.all([
    database
      .select({ id: orderSchedules.id })
      .from(orderSchedules)
      .innerJoin(customers, eq(customers.id, orderSchedules.customerId))
      .innerJoin(branches, eq(branches.id, orderSchedules.branchId))
      .where(where)
      .orderBy(...orderBy, desc(orderSchedules.id))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(orderSchedules)
      .innerJoin(customers, eq(customers.id, orderSchedules.customerId))
      .where(where),
  ]);
  return { ids: rows.map((row) => row.id), total: count?.total ?? 0 };
}
