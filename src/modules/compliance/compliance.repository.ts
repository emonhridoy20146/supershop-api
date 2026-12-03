import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  complianceFilings,
  complianceTasks,
  inspections,
  legalEntities,
  licences,
  scaleVerifications,
  weighingScales,
  withholdings,
} from "../../db/schema";

export type LicenceRow = typeof licences.$inferSelect;
export type ScaleRow = typeof weighingScales.$inferSelect;
export type TaskRow = typeof complianceTasks.$inferSelect;
export type InspectionRow = typeof inspections.$inferSelect;
export type FilingRow = typeof complianceFilings.$inferSelect;

type Window = { limit: number; offset: number };

async function page<T>(
  rows: Promise<T[]>,
  count: Promise<{ total: number }[]>,
): Promise<{ rows: T[]; total: number }> {
  const [list, [counted]] = await Promise.all([rows, count]);
  return { rows: list, total: counted?.total ?? 0 };
}

// Licences --------------------------------------------------------------------------------------

export async function findLicence(database: DbOrTx, id: string) {
  const [row] = await database.select().from(licences).where(eq(licences.id, id));
  return row;
}

export async function lockLicence(tx: Tx, id: string) {
  const [row] = await tx.select().from(licences).where(eq(licences.id, id)).for("update");
  return row;
}

export async function insertLicence(tx: Tx, row: typeof licences.$inferInsert) {
  await tx.insert(licences).values(row);
}

export async function updateLicence(
  tx: Tx,
  id: string,
  changes: Partial<typeof licences.$inferInsert>,
) {
  await tx
    .update(licences)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(licences.id, id));
}

/** Rows a caller may see: their branches' licences and their entities'. */
export function licenceScope(
  branchIds: "all" | readonly string[],
  entityIds: readonly string[],
): SQL | undefined {
  if (branchIds === "all") return undefined;
  return or(
    branchIds.length ? inArray(licences.branchId, [...branchIds]) : sql`false`,
    entityIds.length ? inArray(licences.legalEntityId, [...entityIds]) : sql`false`,
  );
}

export function listLicences(
  database: DbOrTx,
  where: SQL | undefined,
  order: SQL[],
  window: Window | null,
) {
  const base = database
    .select()
    .from(licences)
    .where(where)
    .orderBy(...order);
  return page(
    window ? base.limit(window.limit).offset(window.offset) : base,
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(licences)
      .where(where),
  );
}

export function activeLicencesWithExpiry(database: DbOrTx) {
  return database
    .select()
    .from(licences)
    .where(and(eq(licences.isActive, true), isNotNull(licences.expiresOn)));
}

export function entityNames(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0)
    return Promise.resolve([] as { id: string; name: string; isDefault: boolean }[]);
  return database
    .select({ id: legalEntities.id, name: legalEntities.name, isDefault: legalEntities.isDefault })
    .from(legalEntities)
    .where(inArray(legalEntities.id, [...new Set(ids)]));
}

export function activeEntities(database: DbOrTx) {
  return database
    .select()
    .from(legalEntities)
    .where(eq(legalEntities.isActive, true))
    .orderBy(asc(legalEntities.code));
}

// Scales ----------------------------------------------------------------------------------------

export async function findScale(database: DbOrTx, id: string) {
  const [row] = await database.select().from(weighingScales).where(eq(weighingScales.id, id));
  return row;
}

export async function findScaleBySerial(database: DbOrTx, serialNo: string) {
  const [row] = await database
    .select()
    .from(weighingScales)
    .where(sql`lower(${weighingScales.serialNo}) = lower(${serialNo})`);
  return row;
}

export async function lockScale(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(weighingScales)
    .where(eq(weighingScales.id, id))
    .for("update");
  return row;
}

export async function insertScale(tx: Tx, row: typeof weighingScales.$inferInsert) {
  await tx.insert(weighingScales).values(row);
}

export async function updateScale(
  tx: Tx,
  id: string,
  changes: Partial<typeof weighingScales.$inferInsert>,
) {
  await tx
    .update(weighingScales)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(weighingScales.id, id));
}

export async function insertVerification(tx: Tx, row: typeof scaleVerifications.$inferInsert) {
  await tx.insert(scaleVerifications).values(row);
}

export function verificationsOf(database: DbOrTx, scaleIds: readonly string[]) {
  if (scaleIds.length === 0)
    return Promise.resolve([] as (typeof scaleVerifications.$inferSelect)[]);
  return database
    .select()
    .from(scaleVerifications)
    .where(inArray(scaleVerifications.scaleId, [...scaleIds]))
    .orderBy(desc(scaleVerifications.verifiedOn));
}

export function listScales(
  database: DbOrTx,
  where: SQL | undefined,
  order: SQL[],
  window: Window | null,
) {
  const base = database
    .select()
    .from(weighingScales)
    .where(where)
    .orderBy(...order);
  return page(
    window ? base.limit(window.limit).offset(window.offset) : base,
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(weighingScales)
      .where(where),
  );
}

export function activeScales(database: DbOrTx) {
  return database.select().from(weighingScales).where(eq(weighingScales.isActive, true));
}

// Tasks -----------------------------------------------------------------------------------------

export async function openTaskOf(
  database: DbOrTx,
  subjectType: "licence" | "scale",
  subjectId: string,
) {
  const [row] = await database
    .select()
    .from(complianceTasks)
    .where(
      and(
        eq(complianceTasks.subjectType, subjectType),
        eq(complianceTasks.subjectId, subjectId),
        eq(complianceTasks.status, "open"),
      ),
    );
  return row;
}

export function openTasksOf(database: DbOrTx, subjectIds: readonly string[]) {
  if (subjectIds.length === 0) return Promise.resolve([] as TaskRow[]);
  return database
    .select()
    .from(complianceTasks)
    .where(
      and(inArray(complianceTasks.subjectId, [...subjectIds]), eq(complianceTasks.status, "open")),
    );
}

/** Opens a task unless one is open for the subject; true when it opened one. */
export async function openTask(
  database: DbOrTx,
  row: typeof complianceTasks.$inferInsert,
): Promise<boolean> {
  const inserted = await database
    .insert(complianceTasks)
    .values(row)
    .onConflictDoNothing()
    .returning({
      id: complianceTasks.id,
    });
  return inserted.length > 0;
}

export async function closeTasksOf(tx: Tx, subjectId: string, userId: string) {
  await tx
    .update(complianceTasks)
    .set({ status: "done", closedAt: new Date(), closedBy: userId, updatedAt: new Date() })
    .where(and(eq(complianceTasks.subjectId, subjectId), eq(complianceTasks.status, "open")));
}

export async function findTask(database: DbOrTx, id: string) {
  const [row] = await database.select().from(complianceTasks).where(eq(complianceTasks.id, id));
  return row;
}

export async function updateTask(
  tx: Tx,
  id: string,
  changes: Partial<typeof complianceTasks.$inferInsert>,
) {
  await tx
    .update(complianceTasks)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(complianceTasks.id, id));
}

export function listTasks(
  database: DbOrTx,
  where: SQL | undefined,
  direction: "asc" | "desc",
  window: Window,
) {
  const by = direction === "asc" ? asc : desc;
  return page(
    database
      .select()
      .from(complianceTasks)
      .where(where)
      .orderBy(by(complianceTasks.dueOn))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(complianceTasks)
      .where(where),
  );
}

export function taskScope(branchIds: "all" | readonly string[]): SQL | undefined {
  if (branchIds === "all") return undefined;
  return or(
    isNull(complianceTasks.branchId),
    branchIds.length ? inArray(complianceTasks.branchId, [...branchIds]) : sql`false`,
  );
}

// Inspections -----------------------------------------------------------------------------------

export async function findInspection(database: DbOrTx, id: string) {
  const [row] = await database.select().from(inspections).where(eq(inspections.id, id));
  return row;
}

export async function lockInspection(tx: Tx, id: string) {
  const [row] = await tx.select().from(inspections).where(eq(inspections.id, id)).for("update");
  return row;
}

export async function insertInspection(tx: Tx, row: typeof inspections.$inferInsert) {
  await tx.insert(inspections).values(row);
}

export async function updateInspection(
  tx: Tx,
  id: string,
  changes: Partial<typeof inspections.$inferInsert>,
) {
  await tx
    .update(inspections)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(inspections.id, id));
}

export function listInspections(
  database: DbOrTx,
  where: SQL | undefined,
  direction: "asc" | "desc",
  window: Window | null,
) {
  const by = direction === "asc" ? asc : desc;
  const base = database.select().from(inspections).where(where).orderBy(by(inspections.visitedOn));
  return page(
    window ? base.limit(window.limit).offset(window.offset) : base,
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(inspections)
      .where(where),
  );
}

// Filings and deposits --------------------------------------------------------------------------

export function filingsBetween(database: DbOrTx) {
  return database.select().from(complianceFilings);
}

export async function findFiling(database: DbOrTx, id: string) {
  const [row] = await database.select().from(complianceFilings).where(eq(complianceFilings.id, id));
  return row;
}

export async function insertFiling(tx: Tx, row: typeof complianceFilings.$inferInsert) {
  await tx.insert(complianceFilings).values(row);
}

/** Withheld and still undeposited per type and month, with the last deposit day. */
export async function withholdingMonths(database: DbOrTx, from: string, to: string) {
  const result = await database.execute<{
    type: "vds" | "tds";
    period: string;
    withheld: string;
    outstanding: string;
    last_deposit: string | null;
  }>(sql`
    select w.type::text as type, to_char(w.business_date, 'YYYY-MM') as period,
      sum(w.amount_paisa)::text as withheld,
      coalesce(sum(w.amount_paisa) filter (where w.deposited_on is null), 0)::text as outstanding,
      max(w.deposited_on)::text as last_deposit
    from ${withholdings} w
    where w.voided_at is null and w.business_date between ${from}::date and ${to}::date
    group by 1, 2`);
  return result.rows.map((row) => ({
    type: row.type,
    period: row.period,
    withheldPaisa: Number(row.withheld),
    outstandingPaisa: Number(row.outstanding),
    lastDeposit: row.last_deposit,
  }));
}
