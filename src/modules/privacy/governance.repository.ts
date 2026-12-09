import { and, asc, desc, eq, inArray, isNull, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { breachIncidentEvents, breachIncidents, processingActivities } from "../../db/schema";

export type ActivityRow = typeof processingActivities.$inferSelect;
export type BreachRow = typeof breachIncidents.$inferSelect;
export type BreachEventRow = typeof breachIncidentEvents.$inferSelect;

interface Page<F extends string> {
  readonly limit: number;
  readonly offset: number;
  readonly sort: { readonly field: F; readonly direction: "asc" | "desc" };
}

/** The latest version of every activity, as a subquery-friendly condition. */
const isLatest = sql`${processingActivities.version} = (
  select max(v.version) from processing_activities v where v.activity_id = ${processingActivities.activityId})`;

export async function latestVersion(
  database: DbOrTx,
  activityId: string,
): Promise<ActivityRow | undefined> {
  const [row] = await database
    .select()
    .from(processingActivities)
    .where(eq(processingActivities.activityId, activityId))
    .orderBy(desc(processingActivities.version))
    .limit(1);
  return row;
}

/** Locks the activity's versions so two editors cannot both add version n + 1. */
export async function lockActivity(database: DbOrTx, activityId: string): Promise<void> {
  await database.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`processing:${activityId}`}, 0))`,
  );
}

export async function versionsOf(database: DbOrTx, activityId: string): Promise<ActivityRow[]> {
  return database
    .select()
    .from(processingActivities)
    .where(eq(processingActivities.activityId, activityId))
    .orderBy(desc(processingActivities.version));
}

export async function insertVersion(
  database: DbOrTx,
  row: typeof processingActivities.$inferInsert,
): Promise<void> {
  await database.insert(processingActivities).values(row);
}

export interface ActivityFilters {
  readonly status: "current" | "retired" | "all";
  readonly subject?: string | undefined;
  readonly dataClass?: string | undefined;
}

function activityWhere(filters: ActivityFilters): SQL | undefined {
  const status = {
    current: isNull(processingActivities.retiredReason),
    retired: sql`${processingActivities.retiredReason} is not null`,
    all: undefined,
  }[filters.status];
  return and(
    isLatest,
    status,
    filters.subject ? sql`${filters.subject} = any(${processingActivities.subjects})` : undefined,
    filters.dataClass
      ? sql`${filters.dataClass} = any(${processingActivities.dataClasses})`
      : undefined,
  );
}

export async function listActivities(
  database: DbOrTx,
  filters: ActivityFilters,
  page: Page<"name" | "recordedAt">,
): Promise<{ rows: ActivityRow[]; total: number }> {
  const where = activityWhere(filters);
  const column =
    page.sort.field === "recordedAt" ? processingActivities.recordedAt : processingActivities.name;
  const order = page.sort.direction === "asc" ? asc(column) : desc(column);
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(processingActivities)
      .where(where)
      .orderBy(order, asc(processingActivities.activityId))
      .limit(page.limit)
      .offset(page.offset),
    database.$count(processingActivities, where),
  ]);
  return { rows, total };
}

export async function findBreach(database: DbOrTx, id: string): Promise<BreachRow | undefined> {
  const [row] = await database.select().from(breachIncidents).where(eq(breachIncidents.id, id));
  return row;
}

export async function lockBreach(database: DbOrTx, id: string): Promise<BreachRow | undefined> {
  const [row] = await database
    .select()
    .from(breachIncidents)
    .where(eq(breachIncidents.id, id))
    .for("update");
  return row;
}

export async function insertBreach(
  database: DbOrTx,
  row: typeof breachIncidents.$inferInsert,
): Promise<void> {
  await database.insert(breachIncidents).values(row);
}

export async function updateBreach(
  database: DbOrTx,
  id: string,
  set: Partial<typeof breachIncidents.$inferInsert>,
): Promise<void> {
  await database
    .update(breachIncidents)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(breachIncidents.id, id));
}

export async function insertEvent(
  database: DbOrTx,
  row: typeof breachIncidentEvents.$inferInsert,
): Promise<void> {
  await database.insert(breachIncidentEvents).values(row);
}

export async function eventsOf(
  database: DbOrTx,
  incidentIds: readonly string[],
): Promise<BreachEventRow[]> {
  if (incidentIds.length === 0) return [];
  return database
    .select()
    .from(breachIncidentEvents)
    .where(inArray(breachIncidentEvents.incidentId, [...incidentIds]))
    .orderBy(asc(breachIncidentEvents.at), asc(breachIncidentEvents.id));
}

export interface BreachFilters {
  readonly status?: string | undefined;
  readonly risk?: string | undefined;
  /** Null for every branch; otherwise the branches seen, plus business-wide breaches. */
  readonly branchIds: readonly string[] | null;
}

function statusWhere(status: string | undefined): SQL | undefined {
  if (status === "active") return notInArray(breachIncidents.status, ["closed"]);
  return status ? sql`${breachIncidents.status} = ${status}` : undefined;
}

function branchWhere(branchIds: readonly string[] | null): SQL | undefined {
  if (branchIds === null) return undefined;
  if (branchIds.length === 0) return isNull(breachIncidents.branchId);
  return or(isNull(breachIncidents.branchId), inArray(breachIncidents.branchId, [...branchIds]));
}

function breachWhere(filters: BreachFilters): SQL | undefined {
  return and(
    statusWhere(filters.status),
    filters.risk ? sql`${breachIncidents.risk} = ${filters.risk}` : undefined,
    branchWhere(filters.branchIds),
  );
}

export async function listBreaches(
  database: DbOrTx,
  filters: BreachFilters,
  page: Page<"detectedAt" | "authorityDueAt">,
): Promise<{ rows: BreachRow[]; total: number }> {
  const where = breachWhere(filters);
  const column =
    page.sort.field === "authorityDueAt"
      ? breachIncidents.authorityDueAt
      : breachIncidents.detectedAt;
  const order = page.sort.direction === "asc" ? asc(column) : desc(column);
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(breachIncidents)
      .where(where)
      .orderBy(order, asc(breachIncidents.id))
      .limit(page.limit)
      .offset(page.offset),
    database.$count(breachIncidents, where),
  ]);
  return { rows, total };
}

/** Breaches whose authority notice is still owed and due before `before` (deadline alerts). */
export async function breachesDueBefore(database: DbOrTx, before: Date): Promise<BreachRow[]> {
  return database
    .select()
    .from(breachIncidents)
    .where(
      and(
        notInArray(breachIncidents.status, ["closed"]),
        isNull(breachIncidents.authorityNotifiedAt),
        or(isNull(breachIncidents.risk), inArray(breachIncidents.risk, ["medium", "high"])),
        sql`${breachIncidents.authorityDueAt} <= ${before}`,
      ),
    );
}
