import type { DepreciationBook, FixedAssetStatus } from "@supershop/shared";
import { and, asc, count, desc, eq, inArray, max, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { accounts, depreciationLines, depreciationRuns, fixedAssets } from "../../db/schema";
import { pageWindow } from "../../lib/pagination";

export type FixedAssetRow = typeof fixedAssets.$inferSelect;
export type DepreciationRunRow = typeof depreciationRuns.$inferSelect;

export async function findAsset(database: DbOrTx, id: string) {
  const [row] = await database.select().from(fixedAssets).where(eq(fixedAssets.id, id));
  return row;
}

export async function lockAsset(tx: Tx, id: string) {
  const [row] = await tx.select().from(fixedAssets).where(eq(fixedAssets.id, id)).for("update");
  return row;
}

export async function isCodeTaken(database: DbOrTx, code: string): Promise<boolean> {
  const [row] = await database
    .select({ id: fixedAssets.id })
    .from(fixedAssets)
    .where(sql`lower(${fixedAssets.code}) = lower(${code})`);
  return row !== undefined;
}

export async function insertAsset(tx: Tx, row: typeof fixedAssets.$inferInsert) {
  await tx.insert(fixedAssets).values(row);
}

export async function updateAsset(
  tx: Tx,
  id: string,
  changes: Partial<typeof fixedAssets.$inferInsert>,
) {
  const [row] = await tx.update(fixedAssets).set(changes).where(eq(fixedAssets.id, id)).returning();
  if (!row) throw new Error("fixed asset update returned nothing");
  return row;
}

export async function listAssets(
  database: DbOrTx,
  filters: {
    scope: ReadonlySet<string> | "all";
    branchId?: string | undefined;
    status?: FixedAssetStatus | undefined;
    category?: string | undefined;
    q?: string | undefined;
  },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "code" | "acquiredOn" | "name"; direction: "asc" | "desc" };
  },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.scope !== "all") {
    if (filters.scope.size === 0) return { rows: [], total: 0 };
    conditions.push(inArray(fixedAssets.branchId, [...filters.scope]));
  }
  if (filters.branchId) conditions.push(eq(fixedAssets.branchId, filters.branchId));
  if (filters.status) conditions.push(eq(fixedAssets.status, filters.status));
  if (filters.category) {
    conditions.push(sql`lower(${fixedAssets.category}) = lower(${filters.category})`);
  }
  if (filters.q) {
    const like = `%${filters.q}%`;
    conditions.push(
      sql`(${fixedAssets.code} ilike ${like} or ${fixedAssets.name} ilike ${like} or ${fixedAssets.serialNo} ilike ${like})`,
    );
  }
  const where = and(...conditions);
  const column =
    page.sort.field === "acquiredOn"
      ? fixedAssets.acquiredOn
      : page.sort.field === "name"
        ? fixedAssets.name
        : fixedAssets.code;
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(fixedAssets)
      .where(where)
      .orderBy(direction(column), asc(fixedAssets.id))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(fixedAssets).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

/** Active assets acquired by a day (depreciation candidates). */
export function activeAssetsBy(database: DbOrTx, lastDay: string) {
  return database
    .select()
    .from(fixedAssets)
    .where(and(eq(fixedAssets.status, "active"), sql`${fixedAssets.acquiredOn} <= ${lastDay}`))
    .orderBy(asc(fixedAssets.code));
}

/** Depreciation booked so far per asset in a book, and its last period. */
export async function bookedOf(
  database: DbOrTx,
  book: DepreciationBook,
  assetIds: readonly string[],
): Promise<Map<string, { amountPaisa: number; lastPeriod: string | null }>> {
  if (assetIds.length === 0) return new Map();
  const rows = await database
    .select({
      assetId: depreciationLines.assetId,
      amount: sql<string>`sum(${depreciationLines.amountPaisa})::text`,
      lastPeriod: max(depreciationRuns.period),
    })
    .from(depreciationLines)
    .innerJoin(depreciationRuns, eq(depreciationRuns.id, depreciationLines.runId))
    .where(and(eq(depreciationRuns.book, book), inArray(depreciationLines.assetId, [...assetIds])))
    .groupBy(depreciationLines.assetId);
  return new Map(
    rows.map((row) => [
      row.assetId,
      { amountPaisa: Number(row.amount), lastPeriod: row.lastPeriod ?? null },
    ]),
  );
}

export async function accountRefs(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return new Map<string, AccountRef>();
  const rows = await database
    .select({
      id: accounts.id,
      code: accounts.code,
      name: accounts.name,
      type: accounts.type,
      isActive: accounts.isActive,
      systemKey: accounts.systemKey,
    })
    .from(accounts)
    .where(inArray(accounts.id, [...new Set(ids)]));
  return new Map(rows.map((row) => [row.id, row]));
}
export type AccountRef = {
  id: string;
  code: string;
  name: string;
  type: string;
  isActive: boolean;
  systemKey: string | null;
};

export async function latestRun(database: DbOrTx, book: DepreciationBook) {
  const [row] = await database
    .select()
    .from(depreciationRuns)
    .where(eq(depreciationRuns.book, book))
    .orderBy(desc(depreciationRuns.period))
    .limit(1);
  return row;
}

export async function findRun(database: DbOrTx, id: string) {
  const [row] = await database.select().from(depreciationRuns).where(eq(depreciationRuns.id, id));
  return row;
}

export async function insertRun(
  tx: Tx,
  row: typeof depreciationRuns.$inferInsert,
  lines: (typeof depreciationLines.$inferInsert)[],
) {
  await tx.insert(depreciationRuns).values(row);
  if (lines.length > 0) await tx.insert(depreciationLines).values(lines);
}

export function runLines(database: DbOrTx, runIds: readonly string[]) {
  if (runIds.length === 0) return Promise.resolve([]);
  return database
    .select({ line: depreciationLines, asset: fixedAssets })
    .from(depreciationLines)
    .innerJoin(fixedAssets, eq(fixedAssets.id, depreciationLines.assetId))
    .where(inArray(depreciationLines.runId, [...runIds]))
    .orderBy(asc(fixedAssets.code));
}

export async function listRuns(
  database: DbOrTx,
  filters: { book?: DepreciationBook | undefined },
  page: { page: number; pageSize: number; sort: { direction: "asc" | "desc" } },
) {
  const where = filters.book ? eq(depreciationRuns.book, filters.book) : undefined;
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(depreciationRuns)
      .where(where)
      .orderBy(direction(depreciationRuns.period), asc(depreciationRuns.book))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(depreciationRuns).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}
