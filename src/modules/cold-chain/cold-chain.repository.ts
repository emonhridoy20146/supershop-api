import { and, desc, eq, inArray, isNull, lt, ne, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  adjustments,
  coldDeviations,
  coldDispatchChecks,
  coldUnits,
  destructions,
  orderItems,
  orders,
  products,
  temperatureLogs,
  variants,
} from "../../db/schema";

export type ColdUnitRow = typeof coldUnits.$inferSelect;
export type TemperatureLogRow = typeof temperatureLogs.$inferSelect;
export type DeviationRow = typeof coldDeviations.$inferSelect;
export type DispatchCheckRow = typeof coldDispatchChecks.$inferSelect;

type Window = { limit: number; offset: number };

async function page<T>(
  rows: Promise<T[]>,
  count: Promise<{ total: number }[]>,
): Promise<{ rows: T[]; total: number }> {
  const [list, [counted]] = await Promise.all([rows, count]);
  return { rows: list, total: counted?.total ?? 0 };
}

export function branchScope(column: SQL, scope: "all" | readonly string[]): SQL | undefined {
  if (scope === "all") return undefined;
  return scope.length ? inArray(column, [...scope]) : sql`false`;
}

// Units ------------------------------------------------------------------------------------------

export async function findUnit(database: DbOrTx, id: string) {
  const [row] = await database.select().from(coldUnits).where(eq(coldUnits.id, id));
  return row;
}

export async function lockUnit(tx: Tx, id: string) {
  const [row] = await tx.select().from(coldUnits).where(eq(coldUnits.id, id)).for("update");
  return row;
}

export async function findUnitByCode(database: DbOrTx, branchId: string, code: string) {
  const [row] = await database
    .select()
    .from(coldUnits)
    .where(and(eq(coldUnits.branchId, branchId), sql`lower(${coldUnits.code}) = lower(${code})`));
  return row;
}

export async function findUnitBySensor(database: DbOrTx, sensorId: string) {
  const [row] = await database.select().from(coldUnits).where(eq(coldUnits.sensorId, sensorId));
  return row;
}

export function unitsBySensors(tx: Tx, sensorIds: readonly string[]) {
  return tx
    .select()
    .from(coldUnits)
    .where(and(inArray(coldUnits.sensorId, [...sensorIds]), eq(coldUnits.isActive, true)))
    .orderBy(coldUnits.id)
    .for("update");
}

export async function insertUnit(tx: Tx, row: typeof coldUnits.$inferInsert) {
  await tx.insert(coldUnits).values(row);
}

export async function updateUnit(
  tx: Tx,
  id: string,
  changes: Partial<typeof coldUnits.$inferInsert>,
) {
  await tx
    .update(coldUnits)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(coldUnits.id, id));
}

export function listUnits(
  database: DbOrTx,
  where: SQL | undefined,
  order: SQL[],
  window: Window | null,
) {
  const base = database
    .select()
    .from(coldUnits)
    .where(where)
    .orderBy(...order);
  return page(
    window ? base.limit(window.limit).offset(window.offset) : base,
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(coldUnits)
      .where(where),
  );
}

/** The latest reading of each unit. */
export async function lastReadings(database: DbOrTx, unitIds: readonly string[]) {
  if (unitIds.length === 0) return [];
  return database
    .selectDistinctOn([temperatureLogs.unitId], {
      unitId: temperatureLogs.unitId,
      temperatureDeci: temperatureLogs.temperatureDeci,
      readAt: temperatureLogs.readAt,
      source: temperatureLogs.source,
      minTempDeci: temperatureLogs.minTempDeci,
      maxTempDeci: temperatureLogs.maxTempDeci,
    })
    .from(temperatureLogs)
    .where(inArray(temperatureLogs.unitId, [...unitIds]))
    .orderBy(temperatureLogs.unitId, desc(temperatureLogs.readAt));
}

export async function openDeviationCounts(database: DbOrTx, unitIds: readonly string[]) {
  if (unitIds.length === 0) return new Map<string, number>();
  const rows = await database
    .select({ unitId: coldDeviations.unitId, count: sql<number>`count(*)::int` })
    .from(coldDeviations)
    .where(and(inArray(coldDeviations.unitId, [...unitIds]), ne(coldDeviations.status, "resolved")))
    .groupBy(coldDeviations.unitId);
  return new Map(rows.map((row) => [row.unitId, row.count]));
}

// Readings ---------------------------------------------------------------------------------------

export async function findLog(database: DbOrTx, id: string) {
  const [row] = await database.select().from(temperatureLogs).where(eq(temperatureLogs.id, id));
  return row;
}

/** Inserts readings; sensor replays (same unit and time) are skipped. Returns the inserted ids. */
export async function insertLogs(tx: Tx, rows: (typeof temperatureLogs.$inferInsert)[]) {
  if (rows.length === 0) return [];
  return tx
    .insert(temperatureLogs)
    .values(rows)
    .onConflictDoNothing({
      target: [temperatureLogs.unitId, temperatureLogs.readAt],
      where: sql`${temperatureLogs.source} = 'sensor'`,
    })
    .returning({ id: temperatureLogs.id, readAt: temperatureLogs.readAt });
}

/** The latest in-range reading of a unit before a time, if any. */
export async function lastInRangeBefore(tx: Tx, unit: ColdUnitRow, before: Date) {
  const [row] = await tx
    .select({ readAt: temperatureLogs.readAt })
    .from(temperatureLogs)
    .where(
      and(
        eq(temperatureLogs.unitId, unit.id),
        lt(temperatureLogs.readAt, before),
        sql`${temperatureLogs.temperatureDeci} between ${unit.minTempDeci} and ${unit.maxTempDeci}`,
      ),
    )
    .orderBy(desc(temperatureLogs.readAt))
    .limit(1);
  return row;
}

/** The first out-of-range reading of a unit after a time (the start of the current excursion). */
export async function firstOutOfRangeSince(
  tx: Tx,
  unit: ColdUnitRow,
  since: Date | null,
  side: "too_warm" | "too_cold",
) {
  const [row] = await tx
    .select({ readAt: temperatureLogs.readAt, temperatureDeci: temperatureLogs.temperatureDeci })
    .from(temperatureLogs)
    .where(
      and(
        eq(temperatureLogs.unitId, unit.id),
        since ? sql`${temperatureLogs.readAt} > ${since.toISOString()}::timestamptz` : undefined,
        side === "too_warm"
          ? sql`${temperatureLogs.temperatureDeci} > ${unit.maxTempDeci}`
          : sql`${temperatureLogs.temperatureDeci} < ${unit.minTempDeci}`,
      ),
    )
    .orderBy(temperatureLogs.readAt)
    .limit(1);
  return row;
}

export function listLogs(
  database: DbOrTx,
  where: SQL | undefined,
  asc: boolean,
  window: Window | null,
) {
  const base = database
    .select()
    .from(temperatureLogs)
    .where(where)
    .orderBy(asc ? temperatureLogs.readAt : desc(temperatureLogs.readAt), temperatureLogs.id);
  return page(
    window ? base.limit(window.limit).offset(window.offset) : base,
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(temperatureLogs)
      .where(where),
  );
}

export async function readingStats(database: DbOrTx, where: SQL | undefined) {
  const [row] = await database
    .select({
      readings: sql<number>`count(*)::int`,
      outOfRange: sql<number>`count(*) filter (where ${temperatureLogs.temperatureDeci} not between ${temperatureLogs.minTempDeci} and ${temperatureLogs.maxTempDeci})::int`,
    })
    .from(temperatureLogs)
    .where(where);
  return row ?? { readings: 0, outOfRange: 0 };
}

// Deviations -------------------------------------------------------------------------------------

export async function findDeviation(database: DbOrTx, id: string) {
  const [row] = await database.select().from(coldDeviations).where(eq(coldDeviations.id, id));
  return row;
}

export async function lockDeviation(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(coldDeviations)
    .where(eq(coldDeviations.id, id))
    .for("update");
  return row;
}

/** The unresolved deviations of a unit, locked. */
export function lockOpenDeviations(tx: Tx, unitId: string) {
  return tx
    .select()
    .from(coldDeviations)
    .where(and(eq(coldDeviations.unitId, unitId), ne(coldDeviations.status, "resolved")))
    .for("update");
}

export async function nextDeviationNumber(tx: Tx): Promise<string> {
  const result = await tx.execute<{ next: string }>(
    sql`select nextval('cold_deviation_number_seq')::text as next`,
  );
  return `CD-${(result.rows[0]?.next ?? "0").padStart(6, "0")}`;
}

export async function insertDeviation(tx: Tx, row: typeof coldDeviations.$inferInsert) {
  await tx.insert(coldDeviations).values(row);
}

export async function updateDeviation(
  tx: Tx,
  id: string,
  changes: Partial<typeof coldDeviations.$inferInsert>,
) {
  await tx
    .update(coldDeviations)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(coldDeviations.id, id));
}

export function listDeviations(
  database: DbOrTx,
  where: SQL | undefined,
  asc: boolean,
  window: Window | null,
) {
  const base = database
    .select()
    .from(coldDeviations)
    .where(where)
    .orderBy(asc ? coldDeviations.openedAt : desc(coldDeviations.openedAt), coldDeviations.id);
  return page(
    window ? base.limit(window.limit).offset(window.offset) : base,
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(coldDeviations)
      .where(where),
  );
}

/** Unacknowledged open deviations opened before a time and not escalated yet. */
export function deviationsToEscalate(database: DbOrTx) {
  return database
    .select()
    .from(coldDeviations)
    .where(and(eq(coldDeviations.status, "open"), isNull(coldDeviations.escalatedAt)));
}

/** Active units with their last reading time (null without readings), for missed-log checks. */
export function activeUnitsWithLastRead(database: DbOrTx) {
  return database
    .select({
      unit: coldUnits,
      lastReadAt:
        sql<Date | null>`(select max(t.read_at) from temperature_logs t where t.unit_id = "cold_units"."id")`.mapWith(
          temperatureLogs.readAt,
        ),
    })
    .from(coldUnits)
    .where(eq(coldUnits.isActive, true));
}

export async function stockDocument(
  database: DbOrTx,
  type: "adjustment" | "destruction",
  id: string,
): Promise<{ id: string; branchId: string; number: string | null } | undefined> {
  const table = type === "adjustment" ? adjustments : destructions;
  const [row] = await database
    .select({ id: table.id, branchId: table.branchId, number: table.number })
    .from(table)
    .where(eq(table.id, id));
  return row;
}

// Dispatch checks --------------------------------------------------------------------------------

export async function findOrder(database: DbOrTx, id: string) {
  const [row] = await database
    .select({
      id: orders.id,
      number: orders.number,
      branchId: orders.branchId,
      status: orders.status,
      fulfilment: orders.fulfilment,
    })
    .from(orders)
    .where(eq(orders.id, id));
  return row;
}

/** The chilled or frozen goods an order carries (the substitute where one was given). */
export function coldItemsOf(database: DbOrTx, orderId: string) {
  return database
    .select({
      variantId: variants.id,
      name: variants.name,
      condition: products.storageCondition,
    })
    .from(orderItems)
    .innerJoin(
      variants,
      sql`${variants.id} = coalesce(${orderItems.substituteVariantId}, ${orderItems.variantId})`,
    )
    .innerJoin(products, eq(products.id, variants.productId))
    .where(
      and(
        eq(orderItems.orderId, orderId),
        ne(orderItems.status, "removed"),
        inArray(products.storageCondition, ["chilled", "frozen"]),
      ),
    )
    .orderBy(orderItems.lineNo);
}

export async function findCheck(database: DbOrTx, id: string) {
  const [row] = await database
    .select()
    .from(coldDispatchChecks)
    .where(eq(coldDispatchChecks.id, id));
  return row;
}

export async function insertCheck(tx: Tx, row: typeof coldDispatchChecks.$inferInsert) {
  await tx.insert(coldDispatchChecks).values(row);
}

export function checksOfOrder(database: DbOrTx, orderId: string) {
  return database
    .select()
    .from(coldDispatchChecks)
    .where(eq(coldDispatchChecks.orderId, orderId))
    .orderBy(desc(coldDispatchChecks.checkedAt), desc(coldDispatchChecks.id));
}

export function listChecks(database: DbOrTx, where: SQL | undefined, window: Window | null) {
  const base = database
    .select()
    .from(coldDispatchChecks)
    .where(where)
    .orderBy(desc(coldDispatchChecks.checkedAt), desc(coldDispatchChecks.id));
  return page(
    window ? base.limit(window.limit).offset(window.offset) : base,
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(coldDispatchChecks)
      .where(where),
  );
}

export async function checkStats(database: DbOrTx, where: SQL | undefined) {
  const [row] = await database
    .select({
      total: sql<number>`count(*)::int`,
      failed: sql<number>`count(*) filter (where not ${coldDispatchChecks.passed})::int`,
    })
    .from(coldDispatchChecks)
    .where(where);
  return row ?? { total: 0, failed: 0 };
}

export function orderNumbers(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return Promise.resolve([] as { id: string; number: string }[]);
  return database
    .select({ id: orders.id, number: orders.number })
    .from(orders)
    .where(inArray(orders.id, [...new Set(ids)]));
}

export function unitsByIds(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return Promise.resolve([] as ColdUnitRow[]);
  return database
    .select()
    .from(coldUnits)
    .where(inArray(coldUnits.id, [...new Set(ids)]));
}
