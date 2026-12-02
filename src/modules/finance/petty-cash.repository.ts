import { and, asc, desc, count, eq, gte, inArray, lte, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { pettyCashEntries, pettyCashFloats } from "../../db/schema";
import { pageWindow } from "../../lib/pagination";

export type PettyCashFloatRow = typeof pettyCashFloats.$inferSelect;
export type PettyCashEntryRow = typeof pettyCashEntries.$inferSelect;

export async function findFloat(database: DbOrTx, id: string) {
  const [row] = await database.select().from(pettyCashFloats).where(eq(pettyCashFloats.id, id));
  return row;
}

export async function lockFloat(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(pettyCashFloats)
    .where(eq(pettyCashFloats.id, id))
    .for("update");
  return row;
}

export async function insertFloat(tx: Tx, row: typeof pettyCashFloats.$inferInsert) {
  await tx.insert(pettyCashFloats).values(row);
}

export async function updateFloat(
  tx: Tx,
  id: string,
  changes: Partial<typeof pettyCashFloats.$inferInsert>,
) {
  await tx
    .update(pettyCashFloats)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(pettyCashFloats.id, id));
}

export function listFloats(database: DbOrTx, scope: ReadonlySet<string> | "all") {
  if (scope !== "all" && scope.size === 0) return Promise.resolve([]);
  return database
    .select()
    .from(pettyCashFloats)
    .where(scope === "all" ? undefined : inArray(pettyCashFloats.branchId, [...scope]))
    .orderBy(asc(pettyCashFloats.createdAt));
}

export async function findEntry(database: DbOrTx, id: string) {
  const [row] = await database.select().from(pettyCashEntries).where(eq(pettyCashEntries.id, id));
  return row;
}

export async function insertEntry(tx: Tx, row: typeof pettyCashEntries.$inferInsert) {
  await tx.insert(pettyCashEntries).values(row);
}

export async function listEntries(
  database: DbOrTx,
  floatId: string,
  filters: {
    type?: "top_up" | "spend" | "return" | undefined;
    from?: string | undefined;
    to?: string | undefined;
  },
  page: { page: number; pageSize: number; sort: { direction: "asc" | "desc" } },
) {
  const conditions: (SQL | undefined)[] = [eq(pettyCashEntries.floatId, floatId)];
  if (filters.type) conditions.push(eq(pettyCashEntries.type, filters.type));
  if (filters.from) conditions.push(gte(pettyCashEntries.businessDate, filters.from));
  if (filters.to) conditions.push(lte(pettyCashEntries.businessDate, filters.to));
  const where = and(...conditions);
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(pettyCashEntries)
      .where(where)
      .orderBy(direction(pettyCashEntries.businessDate), direction(pettyCashEntries.createdAt))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(pettyCashEntries).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}
