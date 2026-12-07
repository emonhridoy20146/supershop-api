/** Scheduled analytics emails (BIZ-02, D-174): schedules, their runs and the owner who runs them. */
import { and, asc, desc, eq, ilike, inArray, lte, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { analyticsScheduleRuns, analyticsSchedules, users } from "../../db/schema";

export type ScheduleRow = typeof analyticsSchedules.$inferSelect;
export type ScheduleRunRow = typeof analyticsScheduleRuns.$inferSelect;

const RUN_HISTORY = 50;

/** The latest run of each schedule in the list. */
async function lastRuns(
  database: DbOrTx,
  scheduleIds: readonly string[],
): Promise<Map<string, ScheduleRunRow>> {
  if (scheduleIds.length === 0) return new Map();
  const rows = await database
    .selectDistinctOn([analyticsScheduleRuns.scheduleId])
    .from(analyticsScheduleRuns)
    .where(inArray(analyticsScheduleRuns.scheduleId, [...scheduleIds]))
    .orderBy(
      analyticsScheduleRuns.scheduleId,
      desc(analyticsScheduleRuns.runOn),
      desc(analyticsScheduleRuns.createdAt),
    );
  return new Map(rows.map((row) => [row.scheduleId, row]));
}

export interface ScheduleWithOwner {
  readonly schedule: ScheduleRow;
  readonly ownerName: string;
  readonly lastRun: ScheduleRunRow | null;
}

export async function listSchedules(
  database: DbOrTx,
  filter: {
    readonly ownerId: string | null;
    readonly active: boolean | undefined;
    readonly q: string | undefined;
    readonly order: SQL;
    readonly limit: number;
    readonly offset: number;
  },
): Promise<{ rows: ScheduleWithOwner[]; total: number }> {
  const where = and(
    filter.ownerId ? eq(analyticsSchedules.ownerId, filter.ownerId) : undefined,
    filter.active === undefined ? undefined : eq(analyticsSchedules.isActive, filter.active),
    filter.q ? ilike(analyticsSchedules.name, filter.q) : undefined,
  );
  const rows = await database
    .select({ schedule: analyticsSchedules, ownerName: users.name })
    .from(analyticsSchedules)
    .innerJoin(users, eq(users.id, analyticsSchedules.ownerId))
    .where(where)
    .orderBy(filter.order, asc(analyticsSchedules.id))
    .limit(filter.limit)
    .offset(filter.offset);
  const total = await database.$count(analyticsSchedules, where);
  const runs = await lastRuns(
    database,
    rows.map((row) => row.schedule.id),
  );
  return {
    rows: rows.map((row) => ({ ...row, lastRun: runs.get(row.schedule.id) ?? null })),
    total,
  };
}

export async function findSchedule(
  database: DbOrTx,
  id: string,
): Promise<ScheduleWithOwner | null> {
  const [row] = await database
    .select({ schedule: analyticsSchedules, ownerName: users.name })
    .from(analyticsSchedules)
    .innerJoin(users, eq(users.id, analyticsSchedules.ownerId))
    .where(eq(analyticsSchedules.id, id));
  if (!row) return null;
  const runs = await lastRuns(database, [id]);
  return { ...row, lastRun: runs.get(id) ?? null };
}

export async function insertSchedule(
  database: DbOrTx,
  row: typeof analyticsSchedules.$inferInsert,
): Promise<void> {
  await database.insert(analyticsSchedules).values(row);
}

export async function updateSchedule(
  database: DbOrTx,
  id: string,
  values: Partial<typeof analyticsSchedules.$inferInsert>,
): Promise<void> {
  await database
    .update(analyticsSchedules)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(analyticsSchedules.id, id));
}

export async function deleteSchedule(database: DbOrTx, id: string): Promise<void> {
  await database.delete(analyticsSchedules).where(eq(analyticsSchedules.id, id));
}

export function runsOf(database: DbOrTx, scheduleId: string): Promise<ScheduleRunRow[]> {
  return database
    .select()
    .from(analyticsScheduleRuns)
    .where(eq(analyticsScheduleRuns.scheduleId, scheduleId))
    .orderBy(desc(analyticsScheduleRuns.runOn), desc(analyticsScheduleRuns.createdAt))
    .limit(RUN_HISTORY);
}

/** Active schedules whose day has come (or was missed). */
export function dueSchedules(database: DbOrTx, today: string): Promise<ScheduleRow[]> {
  return database
    .select()
    .from(analyticsSchedules)
    .where(and(eq(analyticsSchedules.isActive, true), lte(analyticsSchedules.nextRunOn, today)))
    .orderBy(asc(analyticsSchedules.nextRunOn), asc(analyticsSchedules.id));
}

/** Claims the day's run; false when another worker already has it (one send per day). */
export async function claimRun(
  database: DbOrTx,
  row: typeof analyticsScheduleRuns.$inferInsert,
): Promise<boolean> {
  const inserted = await database
    .insert(analyticsScheduleRuns)
    .values(row)
    .onConflictDoNothing({
      target: [analyticsScheduleRuns.scheduleId, analyticsScheduleRuns.runOn],
    })
    .returning({ id: analyticsScheduleRuns.id });
  return inserted.length > 0;
}

export async function finishRun(
  database: DbOrTx,
  id: string,
  values: Pick<
    typeof analyticsScheduleRuns.$inferInsert,
    "status" | "rows" | "error" | "messageIds"
  >,
): Promise<void> {
  await database.update(analyticsScheduleRuns).set(values).where(eq(analyticsScheduleRuns.id, id));
}

export async function userForRun(database: DbOrTx, id: string) {
  const [row] = await database
    .select({
      id: users.id,
      type: users.type,
      name: users.name,
      isActive: users.isActive,
      syncVersion: users.syncVersion,
    })
    .from(users)
    .where(eq(users.id, id));
  return row ?? null;
}

/** Orders schedules by a list sort field. */
export const SCHEDULE_SORT: Readonly<Record<"name" | "nextRunOn", SQL>> = {
  name: sql`lower(${analyticsSchedules.name})`,
  nextRunOn: sql`${analyticsSchedules.nextRunOn}`,
};
