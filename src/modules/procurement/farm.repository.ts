import { and, asc, count, desc, eq, gte, inArray, isNull, lte, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  farmBenchmarkPrices,
  farmCollectionLines,
  farmCollections,
  farmPayoutLines,
  farmPayouts,
  supplierAccounts,
  suppliers,
  variants,
} from "../../db/schema";
import { pageWindow } from "../../lib/pagination";

export type FarmCollectionRow = typeof farmCollections.$inferSelect;
export type FarmPayoutRow = typeof farmPayouts.$inferSelect;

// Farmers ---------------------------------------------------------------------------------------

export async function findFarmer(database: DbOrTx, id: string) {
  const [row] = await database
    .select()
    .from(suppliers)
    .where(and(eq(suppliers.id, id), eq(suppliers.isFarmer, true)));
  return row;
}

export async function codeTaken(database: DbOrTx, code: string): Promise<boolean> {
  const [row] = await database
    .select({ id: suppliers.id })
    .from(suppliers)
    .where(eq(suppliers.code, code));
  return row !== undefined;
}

export async function insertFarmer(
  tx: Tx,
  row: typeof suppliers.$inferInsert,
  wallet: typeof supplierAccounts.$inferInsert,
) {
  await tx.insert(suppliers).values(row);
  await tx.insert(supplierAccounts).values(wallet);
}

export async function listFarmers(
  database: DbOrTx,
  filters: { q?: string | undefined },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "name" | "code"; direction: "asc" | "desc" };
  },
) {
  const conditions: (SQL | undefined)[] = [eq(suppliers.isFarmer, true)];
  if (filters.q) {
    const like = `%${filters.q.replace(/[%_\\]/g, "\\$&")}%`;
    conditions.push(sql`(${suppliers.name} ilike ${like} or ${suppliers.phone} ilike ${like})`);
  }
  const where = and(...conditions);
  const column = page.sort.field === "code" ? suppliers.code : suppliers.name;
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(suppliers)
      .where(where)
      .orderBy(direction(column))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(suppliers).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

/** The default active mobile wallet of each supplier. */
export async function walletsOf(database: DbOrTx, supplierIds: readonly string[]) {
  if (supplierIds.length === 0) return new Map<string, { provider: string; number: string }>();
  const rows = await database
    .select({
      supplierId: supplierAccounts.supplierId,
      provider: supplierAccounts.provider,
      number: supplierAccounts.accountNo,
    })
    .from(supplierAccounts)
    .where(
      and(
        inArray(supplierAccounts.supplierId, [...supplierIds]),
        eq(supplierAccounts.type, "mfs"),
        eq(supplierAccounts.isActive, true),
        eq(supplierAccounts.isDefault, true),
      ),
    );
  return new Map(
    rows.map((row) => [row.supplierId, { provider: row.provider, number: row.number }]),
  );
}

/** Received and not yet paid, per farmer. */
export async function unpaidByFarmer(database: DbOrTx, supplierIds: readonly string[]) {
  if (supplierIds.length === 0) return new Map<string, number>();
  const rows = await database
    .select({
      supplierId: farmCollections.supplierId,
      total: sql<string>`sum(${farmCollections.totalPaisa})::text`,
    })
    .from(farmCollections)
    .where(
      and(inArray(farmCollections.supplierId, [...supplierIds]), isNull(farmCollections.payoutId)),
    )
    .groupBy(farmCollections.supplierId);
  return new Map(rows.map((row) => [row.supplierId, Number(row.total)]));
}

// Benchmarks ------------------------------------------------------------------------------------

export function benchmarksOn(database: DbOrTx, branchId: string, date: string) {
  return database
    .select({
      price: farmBenchmarkPrices,
      variant: { id: variants.id, sku: variants.sku, name: variants.name },
    })
    .from(farmBenchmarkPrices)
    .innerJoin(variants, eq(variants.id, farmBenchmarkPrices.variantId))
    .where(and(eq(farmBenchmarkPrices.branchId, branchId), eq(farmBenchmarkPrices.priceDate, date)))
    .orderBy(asc(variants.sku));
}

export async function upsertBenchmark(tx: Tx, row: typeof farmBenchmarkPrices.$inferInsert) {
  await tx
    .insert(farmBenchmarkPrices)
    .values(row)
    .onConflictDoUpdate({
      target: [
        farmBenchmarkPrices.branchId,
        farmBenchmarkPrices.variantId,
        farmBenchmarkPrices.priceDate,
      ],
      set: { pricePaisa: row.pricePaisa, createdBy: row.createdBy, createdAt: new Date() },
    });
}

// Collections -----------------------------------------------------------------------------------

export async function findCollection(database: DbOrTx, id: string) {
  const [row] = await database.select().from(farmCollections).where(eq(farmCollections.id, id));
  return row;
}

export async function insertCollection(
  tx: Tx,
  row: typeof farmCollections.$inferInsert,
  lines: (typeof farmCollectionLines.$inferInsert)[],
) {
  await tx.insert(farmCollections).values(row);
  await tx.insert(farmCollectionLines).values(lines);
}

export function linesOf(database: DbOrTx, collectionIds: readonly string[]) {
  if (collectionIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      line: farmCollectionLines,
      variant: { id: variants.id, sku: variants.sku, name: variants.name },
    })
    .from(farmCollectionLines)
    .innerJoin(variants, eq(variants.id, farmCollectionLines.variantId))
    .where(inArray(farmCollectionLines.collectionId, [...collectionIds]))
    .orderBy(asc(farmCollectionLines.lineNo));
}

export async function listCollections(
  database: DbOrTx,
  filters: {
    scope: ReadonlySet<string> | "all";
    branchId?: string | undefined;
    farmerId?: string | undefined;
    paid?: "true" | "false" | undefined;
    from?: string | undefined;
    to?: string | undefined;
  },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "collectedOn" | "createdAt"; direction: "asc" | "desc" };
  },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.scope !== "all") {
    if (filters.scope.size === 0) return { rows: [], total: 0 };
    conditions.push(inArray(farmCollections.branchId, [...filters.scope]));
  }
  if (filters.branchId) conditions.push(eq(farmCollections.branchId, filters.branchId));
  if (filters.farmerId) conditions.push(eq(farmCollections.supplierId, filters.farmerId));
  if (filters.paid === "true") conditions.push(sql`${farmCollections.payoutId} is not null`);
  if (filters.paid === "false") conditions.push(isNull(farmCollections.payoutId));
  if (filters.from) conditions.push(gte(farmCollections.collectedOn, filters.from));
  if (filters.to) conditions.push(lte(farmCollections.collectedOn, filters.to));
  const where = and(...conditions);
  const column =
    page.sort.field === "createdAt" ? farmCollections.createdAt : farmCollections.collectedOn;
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(farmCollections)
      .where(where)
      .orderBy(direction(column), asc(farmCollections.id))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(farmCollections).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

/** Unpaid collections of a centre (all, or the given ones), locked. */
export function lockUnpaid(tx: Tx, branchId: string, ids?: readonly string[]) {
  return tx
    .select()
    .from(farmCollections)
    .where(
      and(
        eq(farmCollections.branchId, branchId),
        isNull(farmCollections.payoutId),
        ids ? inArray(farmCollections.id, [...ids]) : undefined,
      ),
    )
    .orderBy(asc(farmCollections.collectedOn), asc(farmCollections.id))
    .for("update");
}

export async function markPaidOut(tx: Tx, ids: readonly string[], payoutId: string) {
  if (ids.length === 0) return;
  await tx
    .update(farmCollections)
    .set({ payoutId })
    .where(inArray(farmCollections.id, [...ids]));
}

export function collectionsOfPayout(database: DbOrTx, payoutId: string) {
  return database.select().from(farmCollections).where(eq(farmCollections.payoutId, payoutId));
}

// Payouts ---------------------------------------------------------------------------------------

export async function findPayout(database: DbOrTx, id: string) {
  const [row] = await database.select().from(farmPayouts).where(eq(farmPayouts.id, id));
  return row;
}

export async function insertPayout(
  tx: Tx,
  row: typeof farmPayouts.$inferInsert,
  lines: (typeof farmPayoutLines.$inferInsert)[],
) {
  await tx.insert(farmPayouts).values(row);
  await tx.insert(farmPayoutLines).values(lines);
}

export async function listPayouts(
  database: DbOrTx,
  filters: {
    scope: ReadonlySet<string> | "all";
    branchId?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
  },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "paidOn" | "createdAt"; direction: "asc" | "desc" };
  },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.scope !== "all") {
    if (filters.scope.size === 0) return { rows: [], total: 0 };
    conditions.push(inArray(farmPayouts.branchId, [...filters.scope]));
  }
  if (filters.branchId) conditions.push(eq(farmPayouts.branchId, filters.branchId));
  if (filters.from) conditions.push(gte(farmPayouts.paidOn, filters.from));
  if (filters.to) conditions.push(lte(farmPayouts.paidOn, filters.to));
  const where = and(...conditions);
  const column = page.sort.field === "createdAt" ? farmPayouts.createdAt : farmPayouts.paidOn;
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(farmPayouts)
      .where(where)
      .orderBy(direction(column), desc(farmPayouts.createdAt))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(farmPayouts).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

export function payoutLines(database: DbOrTx, payoutId: string) {
  return database.select().from(farmPayoutLines).where(eq(farmPayoutLines.payoutId, payoutId));
}
