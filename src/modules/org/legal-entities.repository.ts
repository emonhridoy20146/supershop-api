import { asc, count, eq, inArray, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { branches, journalEntries, legalEntities } from "../../db/schema";

export type LegalEntityRow = typeof legalEntities.$inferSelect;

export function listEntities(database: DbOrTx) {
  return database.select().from(legalEntities).orderBy(asc(legalEntities.code));
}

export async function findEntity(database: DbOrTx, id: string) {
  const [row] = await database.select().from(legalEntities).where(eq(legalEntities.id, id));
  return row;
}

export async function lockEntity(tx: Tx, id: string) {
  const [row] = await tx.select().from(legalEntities).where(eq(legalEntities.id, id)).for("update");
  return row;
}

export async function defaultEntity(database: DbOrTx) {
  const [row] = await database
    .select()
    .from(legalEntities)
    .where(eq(legalEntities.isDefault, true));
  return row;
}

export async function insertEntity(tx: Tx, row: typeof legalEntities.$inferInsert) {
  const [created] = await tx.insert(legalEntities).values(row).returning();
  if (!created) throw new Error("legal entity insert returned nothing");
  return created;
}

export async function updateEntity(
  tx: Tx,
  id: string,
  changes: Partial<typeof legalEntities.$inferInsert>,
) {
  const [row] = await tx
    .update(legalEntities)
    .set(changes)
    .where(eq(legalEntities.id, id))
    .returning();
  if (!row) throw new Error("legal entity update returned nothing");
  return row;
}

/** Branches (active ones, when asked) per entity. */
export async function branchCounts(
  database: DbOrTx,
  activeOnly = false,
): Promise<Map<string, number>> {
  const rows = await database
    .select({ entityId: branches.legalEntityId, n: count() })
    .from(branches)
    .where(activeOnly ? eq(branches.isActive, true) : undefined)
    .groupBy(branches.legalEntityId);
  return new Map(rows.map((row) => [row.entityId, row.n]));
}

export async function entityRefs(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return new Map<string, { id: string; code: string; name: string }>();
  const rows = await database
    .select({ id: legalEntities.id, code: legalEntities.code, name: legalEntities.name })
    .from(legalEntities)
    .where(inArray(legalEntities.id, [...new Set(ids)]));
  return new Map(rows.map((row) => [row.id, row]));
}

/** The entity of each branch. */
export async function entityOfBranches(
  database: DbOrTx,
  branchIds: readonly string[],
): Promise<Map<string, string>> {
  if (branchIds.length === 0) return new Map();
  const rows = await database
    .select({ id: branches.id, entityId: branches.legalEntityId })
    .from(branches)
    .where(inArray(branches.id, [...new Set(branchIds)]));
  return new Map(rows.map((row) => [row.id, row.entityId]));
}

/** The branches of an entity (active or not). */
export async function branchIdsOf(database: DbOrTx, legalEntityId: string): Promise<string[]> {
  const rows = await database
    .select({ id: branches.id })
    .from(branches)
    .where(eq(branches.legalEntityId, legalEntityId));
  return rows.map((row) => row.id);
}

/** Whether anything has been posted in a branch's books yet. */
export async function branchHasPostings(database: DbOrTx, branchId: string): Promise<boolean> {
  const result = await database.execute<{ found: boolean }>(
    sql`select exists (select 1 from ${journalEntries} where ${journalEntries.branchId} = ${branchId}) as found`,
  );
  return result.rows[0]?.found ?? false;
}
