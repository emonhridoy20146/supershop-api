import type { PutawayStatus, QualityResult } from "@supershop/shared";
import { and, asc, count, desc, eq, ilike, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  bins,
  binStock,
  categories,
  goodsReceiptItems,
  goodsReceipts,
  locations,
  products,
  putawayTasks,
  putawayZoneRules,
  qualityChecks,
  stockBatches,
  stockLevels,
  users,
  variants,
} from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";

export type BinRow = typeof bins.$inferSelect;
export type PutawayTaskRow = typeof putawayTasks.$inferSelect;
export type QualityCheckRow = typeof qualityChecks.$inferSelect;
type Scope = ReadonlySet<string> | "all";

interface Page<S extends string> {
  page: number;
  pageSize: number;
  sort: { field: S; direction: "asc" | "desc" };
}

function inScope(column: typeof bins.branchId | typeof putawayTasks.branchId, scope: Scope) {
  return scope === "all" ? undefined : inArray(column, [...scope]);
}

const order = (direction: "asc" | "desc") => (direction === "asc" ? asc : desc);

// ---------------------------------------------------------------------------------------------
// Bins

export async function findBin(database: DbOrTx, id: string): Promise<BinRow | undefined> {
  const [row] = await database.select().from(bins).where(eq(bins.id, id));
  return row;
}

export async function findBinsByIds(database: DbOrTx, ids: readonly string[]): Promise<BinRow[]> {
  if (ids.length === 0) return [];
  return database
    .select()
    .from(bins)
    .where(inArray(bins.id, [...new Set(ids)]));
}

export async function binCodesTaken(
  database: DbOrTx,
  branchId: string,
  codes: readonly string[],
): Promise<Set<string>> {
  if (codes.length === 0) return new Set();
  const rows = await database
    .select({ code: bins.code })
    .from(bins)
    .where(and(eq(bins.branchId, branchId), inArray(bins.code, [...codes])));
  return new Set(rows.map((row) => row.code));
}

export async function insertBins(tx: Tx, rows: (typeof bins.$inferInsert)[]): Promise<BinRow[]> {
  if (rows.length === 0) return [];
  return tx.insert(bins).values(rows).returning();
}

export async function updateBin(
  tx: Tx,
  id: string,
  changes: Partial<typeof bins.$inferInsert>,
): Promise<BinRow> {
  const [row] = await tx.update(bins).set(changes).where(eq(bins.id, id)).returning();
  if (!row) throw new Error("bin update returned nothing");
  return row;
}

/** Units and distinct products in each bin. */
export async function binUsage(
  database: DbOrTx,
  binIds: readonly string[],
): Promise<Map<string, { usedMilli: number; productCount: number }>> {
  if (binIds.length === 0) return new Map();
  const rows = await database
    .select({
      binId: binStock.binId,
      used: sql<string>`coalesce(sum(${binStock.qtyMilli}), 0)`,
      products: sql<number>`count(distinct ${binStock.variantId}) filter (where ${binStock.qtyMilli} > 0)::int`,
    })
    .from(binStock)
    .where(inArray(binStock.binId, [...new Set(binIds)]))
    .groupBy(binStock.binId);
  return new Map(
    rows.map((row) => [row.binId, { usedMilli: Number(row.used), productCount: row.products }]),
  );
}

const occupiedSql = sql`exists (select 1 from ${binStock} where ${binStock.binId} = ${bins.id} and ${binStock.qtyMilli} > 0)`;

export async function listBins(
  database: DbOrTx,
  filters: {
    scope: Scope;
    branchId?: string | undefined;
    locationId?: string | undefined;
    zone?: string | undefined;
    status: "active" | "inactive" | "all";
    occupied?: boolean | undefined;
    q?: string | undefined;
  },
  page: Page<"code" | "zone" | "sortOrder" | "createdAt">,
): Promise<{ rows: BinRow[]; total: number }> {
  if (filters.scope !== "all" && filters.scope.size === 0) return { rows: [], total: 0 };
  const conditions: (SQL | undefined)[] = [inScope(bins.branchId, filters.scope)];
  if (filters.branchId) conditions.push(eq(bins.branchId, filters.branchId));
  if (filters.locationId) conditions.push(eq(bins.locationId, filters.locationId));
  if (filters.zone) conditions.push(eq(bins.zone, filters.zone));
  if (filters.status !== "all") conditions.push(eq(bins.isActive, filters.status === "active"));
  if (filters.occupied !== undefined) {
    conditions.push(filters.occupied ? occupiedSql : sql`not ${occupiedSql}`);
  }
  if (filters.q) conditions.push(ilike(bins.code, likePattern(filters.q)));
  const where = and(...conditions);
  const column = {
    code: bins.code,
    zone: bins.zone,
    sortOrder: bins.sortOrder,
    createdAt: bins.createdAt,
  }[page.sort.field];
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(bins)
      .where(where)
      .orderBy(order(page.sort.direction)(column), asc(bins.code))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(bins).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

export async function locationRefs(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return new Map<string, typeof locations.$inferSelect>();
  const rows = await database
    .select()
    .from(locations)
    .where(inArray(locations.id, [...new Set(ids)]));
  return new Map(rows.map((row) => [row.id, row]));
}

export async function batchRefs(database: DbOrTx, ids: readonly (string | null)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0) {
    return new Map<string, { id: string; batchNo: string | null; expiryDate: string | null }>();
  }
  const rows = await database
    .select({
      id: stockBatches.id,
      batchNo: stockBatches.batchNo,
      expiryDate: stockBatches.expiryDate,
    })
    .from(stockBatches)
    .where(inArray(stockBatches.id, wanted));
  return new Map(rows.map((row) => [row.id, row]));
}

export async function findBatch(database: DbOrTx, id: string) {
  const [row] = await database.select().from(stockBatches).where(eq(stockBatches.id, id));
  return row;
}

export interface BinStockLineRow {
  binId: string;
  locationId: string;
  variantId: string;
  batchId: string | null;
  qtyMilli: number;
}

export async function listBinStock(
  database: DbOrTx,
  filters: {
    scope: Scope;
    branchId?: string | undefined;
    locationId?: string | undefined;
    binId?: string | undefined;
    variantId?: string | undefined;
    q?: string | undefined;
  },
  page: Page<"bin" | "variant">,
): Promise<{ rows: BinStockLineRow[]; total: number }> {
  if (filters.scope !== "all" && filters.scope.size === 0) return { rows: [], total: 0 };
  const conditions: (SQL | undefined)[] = [
    inScope(bins.branchId, filters.scope),
    sql`${binStock.qtyMilli} > 0`,
  ];
  if (filters.branchId) conditions.push(eq(bins.branchId, filters.branchId));
  if (filters.locationId) conditions.push(eq(bins.locationId, filters.locationId));
  if (filters.binId) conditions.push(eq(binStock.binId, filters.binId));
  if (filters.variantId) conditions.push(eq(binStock.variantId, filters.variantId));
  if (filters.q) {
    conditions.push(
      or(
        ilike(bins.code, likePattern(filters.q)),
        ilike(variants.sku, likePattern(filters.q)),
        ilike(products.name, likePattern(filters.q)),
      ),
    );
  }
  const where = and(...conditions);
  const direction = order(page.sort.direction);
  const sorting =
    page.sort.field === "bin"
      ? [direction(bins.sortOrder), direction(bins.code), asc(variants.sku)]
      : [direction(products.name), direction(variants.sku), asc(bins.code)];
  const { limit, offset } = pageWindow(page);
  const base = () =>
    database
      .select({
        binId: binStock.binId,
        locationId: bins.locationId,
        variantId: binStock.variantId,
        batchId: binStock.batchId,
        qtyMilli: binStock.qtyMilli,
      })
      .from(binStock)
      .innerJoin(bins, eq(bins.id, binStock.binId))
      .innerJoin(variants, eq(variants.id, binStock.variantId))
      .innerJoin(products, eq(products.id, variants.productId))
      .where(where);
  const [rows, [total]] = await Promise.all([
    base()
      .orderBy(...sorting)
      .limit(limit)
      .offset(offset),
    database
      .select({ n: count() })
      .from(binStock)
      .innerJoin(bins, eq(bins.id, binStock.binId))
      .innerJoin(variants, eq(variants.id, binStock.variantId))
      .innerJoin(products, eq(products.id, variants.productId))
      .where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

/** Stock of a location, per SKU and batch, with how much of it sits in bins. */
export async function listUnbinned(
  database: DbOrTx,
  filters: { locationId: string; variantId?: string | undefined; q?: string | undefined },
  page: { page: number; pageSize: number; direction: "asc" | "desc" },
) {
  const binned = database
    .select({
      variantId: binStock.variantId,
      batchId: binStock.batchId,
      qty: sql<string>`sum(${binStock.qtyMilli})`.as("binned_qty"),
    })
    .from(binStock)
    .innerJoin(bins, eq(bins.id, binStock.binId))
    .where(eq(bins.locationId, filters.locationId))
    .groupBy(binStock.variantId, binStock.batchId)
    .as("binned");
  const binnedQty = sql<string>`coalesce(${binned.qty}, 0)`;
  const conditions: (SQL | undefined)[] = [
    eq(stockLevels.locationId, filters.locationId),
    sql`${stockLevels.qtyMilli} - ${binnedQty} > 0`,
  ];
  if (filters.variantId) conditions.push(eq(stockLevels.variantId, filters.variantId));
  if (filters.q) {
    conditions.push(
      or(ilike(variants.sku, likePattern(filters.q)), ilike(products.name, likePattern(filters.q))),
    );
  }
  const where = and(...conditions);
  const { limit, offset } = pageWindow(page);
  const from = () =>
    database
      .select({
        variantId: stockLevels.variantId,
        batchId: stockLevels.batchId,
        onHand: stockLevels.qtyMilli,
        binned: binnedQty,
      })
      .from(stockLevels)
      .innerJoin(variants, eq(variants.id, stockLevels.variantId))
      .innerJoin(products, eq(products.id, variants.productId))
      .leftJoin(
        binned,
        and(
          eq(binned.variantId, stockLevels.variantId),
          sql`${binned.batchId} is not distinct from ${stockLevels.batchId}`,
        ),
      )
      .where(where);
  const [rows, totalRows] = await Promise.all([
    from()
      .orderBy(order(page.direction)(products.name), asc(variants.sku))
      .limit(limit)
      .offset(offset),
    from(),
  ]);
  return {
    rows: rows.map((row) => ({
      variantId: row.variantId,
      batchId: row.batchId,
      onHandMilli: row.onHand,
      binnedMilli: Number(row.binned),
    })),
    total: totalRows.length,
  };
}

export async function locationLevel(
  database: DbOrTx,
  key: { locationId: string; variantId: string; batchId: string | null },
): Promise<number> {
  const [row] = await database
    .select({ qty: stockLevels.qtyMilli })
    .from(stockLevels)
    .where(
      and(
        eq(stockLevels.locationId, key.locationId),
        eq(stockLevels.variantId, key.variantId),
        sql`${stockLevels.batchId} is not distinct from ${key.batchId}`,
      ),
    );
  return row?.qty ?? 0;
}

// ---------------------------------------------------------------------------------------------
// Put-away

export async function zoneRules(database: DbOrTx, branchId: string) {
  return database
    .select({
      categoryId: putawayZoneRules.categoryId,
      categoryName: categories.name,
      zone: putawayZoneRules.zone,
    })
    .from(putawayZoneRules)
    .innerJoin(categories, eq(categories.id, putawayZoneRules.categoryId))
    .where(eq(putawayZoneRules.branchId, branchId))
    .orderBy(asc(categories.name));
}

export async function replaceZoneRules(
  tx: Tx,
  branchId: string,
  rows: (typeof putawayZoneRules.$inferInsert)[],
): Promise<void> {
  await tx.delete(putawayZoneRules).where(eq(putawayZoneRules.branchId, branchId));
  if (rows.length > 0) await tx.insert(putawayZoneRules).values(rows);
}

export async function existingCategoryIds(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await database
    .select({ id: categories.id })
    .from(categories)
    .where(inArray(categories.id, [...ids]));
  return new Set(rows.map((row) => row.id));
}

/** The zone a variant's category is put away in at a branch, if any. */
export async function zoneOfVariant(
  database: DbOrTx,
  branchId: string,
  variantId: string,
): Promise<string | null> {
  const [row] = await database
    .select({ zone: putawayZoneRules.zone })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .innerJoin(
      putawayZoneRules,
      and(
        eq(putawayZoneRules.categoryId, products.categoryId),
        eq(putawayZoneRules.branchId, branchId),
      ),
    )
    .where(eq(variants.id, variantId));
  return row?.zone ?? null;
}

/** Active, pickable bins of a location with what they hold, in walking order. */
export async function candidateBins(database: DbOrTx, locationId: string) {
  const rows = await database
    .select({
      id: bins.id,
      code: bins.code,
      zone: bins.zone,
      capacityMilli: bins.capacityMilli,
      used: sql<string>`coalesce((select sum(${binStock.qtyMilli}) from ${binStock} where ${binStock.binId} = ${bins.id}), 0)`,
    })
    .from(bins)
    .where(and(eq(bins.locationId, locationId), eq(bins.isActive, true), eq(bins.isPickable, true)))
    .orderBy(asc(bins.sortOrder), asc(bins.code));
  return rows.map((row) => ({ ...row, usedMilli: Number(row.used) }));
}

/** Bins of a location already holding a SKU (any batch). */
export async function binsHolding(
  database: DbOrTx,
  locationId: string,
  variantId: string,
): Promise<Set<string>> {
  const rows = await database
    .selectDistinct({ binId: binStock.binId })
    .from(binStock)
    .innerJoin(bins, eq(bins.id, binStock.binId))
    .where(
      and(
        eq(bins.locationId, locationId),
        eq(binStock.variantId, variantId),
        sql`${binStock.qtyMilli} > 0`,
      ),
    );
  return new Set(rows.map((row) => row.binId));
}

export async function hasActiveBins(database: DbOrTx, locationId: string): Promise<boolean> {
  const [row] = await database
    .select({ id: bins.id })
    .from(bins)
    .where(and(eq(bins.locationId, locationId), eq(bins.isActive, true)))
    .limit(1);
  return row !== undefined;
}

export async function insertPutawayTask(
  tx: Tx,
  row: typeof putawayTasks.$inferInsert,
): Promise<PutawayTaskRow> {
  const [inserted] = await tx.insert(putawayTasks).values(row).returning();
  if (!inserted) throw new Error("put-away insert returned nothing");
  return inserted;
}

export async function findPutawayTask(
  database: DbOrTx,
  id: string,
): Promise<PutawayTaskRow | undefined> {
  const [row] = await database.select().from(putawayTasks).where(eq(putawayTasks.id, id));
  return row;
}

export async function lockPutawayTask(tx: Tx, id: string): Promise<PutawayTaskRow | undefined> {
  const [row] = await tx.select().from(putawayTasks).where(eq(putawayTasks.id, id)).for("update");
  return row;
}

export async function updatePutawayTask(
  tx: Tx,
  id: string,
  changes: Partial<typeof putawayTasks.$inferInsert>,
): Promise<PutawayTaskRow> {
  const [row] = await tx
    .update(putawayTasks)
    .set(changes)
    .where(eq(putawayTasks.id, id))
    .returning();
  if (!row) throw new Error("put-away update returned nothing");
  return row;
}

/** Open put-away tasks of a receipt line, oldest first, locked. */
export async function openTasksOfReceiptItem(
  tx: Tx,
  goodsReceiptItemId: string,
): Promise<PutawayTaskRow[]> {
  return tx
    .select()
    .from(putawayTasks)
    .where(
      and(eq(putawayTasks.goodsReceiptItemId, goodsReceiptItemId), eq(putawayTasks.status, "open")),
    )
    .orderBy(asc(putawayTasks.createdAt), asc(putawayTasks.id))
    .for("update");
}

export async function listPutawayTasks(
  database: DbOrTx,
  filters: {
    scope: Scope;
    branchId?: string | undefined;
    status?: PutawayStatus | undefined;
    goodsReceiptId?: string | undefined;
    variantId?: string | undefined;
    q?: string | undefined;
  },
  page: Page<"createdAt" | "doneAt">,
): Promise<{ rows: PutawayTaskRow[]; total: number }> {
  if (filters.scope !== "all" && filters.scope.size === 0) return { rows: [], total: 0 };
  const conditions: (SQL | undefined)[] = [inScope(putawayTasks.branchId, filters.scope)];
  if (filters.branchId) conditions.push(eq(putawayTasks.branchId, filters.branchId));
  if (filters.status) conditions.push(eq(putawayTasks.status, filters.status));
  if (filters.variantId) conditions.push(eq(putawayTasks.variantId, filters.variantId));
  if (filters.goodsReceiptId) {
    conditions.push(
      inArray(
        putawayTasks.goodsReceiptItemId,
        database
          .select({ id: goodsReceiptItems.id })
          .from(goodsReceiptItems)
          .where(eq(goodsReceiptItems.goodsReceiptId, filters.goodsReceiptId)),
      ),
    );
  }
  if (filters.q) {
    conditions.push(
      inArray(
        putawayTasks.variantId,
        database
          .select({ id: variants.id })
          .from(variants)
          .innerJoin(products, eq(products.id, variants.productId))
          .where(
            or(
              ilike(variants.sku, likePattern(filters.q)),
              ilike(products.name, likePattern(filters.q)),
            ),
          ),
      ),
    );
  }
  const where = and(...conditions);
  const column = page.sort.field === "doneAt" ? putawayTasks.doneAt : putawayTasks.createdAt;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(putawayTasks)
      .where(where)
      .orderBy(order(page.sort.direction)(column), asc(putawayTasks.id))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(putawayTasks).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

/** Receipt number and line of each receipt line id. */
export async function receiptLines(database: DbOrTx, itemIds: readonly (string | null)[]) {
  const wanted = [...new Set(itemIds.filter((id): id is string => id !== null))];
  if (wanted.length === 0) {
    return new Map<
      string,
      { itemId: string; receiptId: string; number: string | null; lineNo: number }
    >();
  }
  const rows = await database
    .select({
      itemId: goodsReceiptItems.id,
      receiptId: goodsReceipts.id,
      number: goodsReceipts.number,
      lineNo: goodsReceiptItems.lineNo,
    })
    .from(goodsReceiptItems)
    .innerJoin(goodsReceipts, eq(goodsReceipts.id, goodsReceiptItems.goodsReceiptId))
    .where(inArray(goodsReceiptItems.id, wanted));
  return new Map(rows.map((row) => [row.itemId, row]));
}

export async function userRefs(database: DbOrTx, ids: readonly (string | null)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0) return new Map<string, { id: string; name: string }>();
  const rows = await database
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(inArray(users.id, wanted));
  return new Map(rows.map((row) => [row.id, row]));
}

// ---------------------------------------------------------------------------------------------
// Quality checks

/** A receipt line with its receipt, for checking. */
export async function findReceiptItem(database: DbOrTx, itemId: string) {
  const [row] = await database
    .select({ item: goodsReceiptItems, receipt: goodsReceipts })
    .from(goodsReceiptItems)
    .innerJoin(goodsReceipts, eq(goodsReceipts.id, goodsReceiptItems.goodsReceiptId))
    .where(eq(goodsReceiptItems.id, itemId));
  return row;
}

export async function findReceipt(database: DbOrTx, id: string) {
  const [row] = await database.select().from(goodsReceipts).where(eq(goodsReceipts.id, id));
  return row;
}

export async function receiptItems(database: DbOrTx, receiptId: string) {
  return database
    .select()
    .from(goodsReceiptItems)
    .where(eq(goodsReceiptItems.goodsReceiptId, receiptId))
    .orderBy(asc(goodsReceiptItems.lineNo));
}

/** Locks a receipt line, so checks of one line run one after another. */
export async function lockReceiptItem(tx: Tx, itemId: string): Promise<void> {
  await tx
    .select({ id: goodsReceiptItems.id })
    .from(goodsReceiptItems)
    .where(eq(goodsReceiptItems.id, itemId))
    .for("update");
}

/** Units of each receipt line checked so far, per result. */
export async function checkedTotals(
  database: DbOrTx,
  itemIds: readonly string[],
): Promise<Map<string, Record<QualityResult, number>>> {
  const result = new Map<string, Record<QualityResult, number>>();
  if (itemIds.length === 0) return result;
  const rows = await database
    .select({
      itemId: qualityChecks.goodsReceiptItemId,
      result: qualityChecks.result,
      qty: sql<string>`sum(${qualityChecks.qtyMilli})`,
    })
    .from(qualityChecks)
    .where(inArray(qualityChecks.goodsReceiptItemId, [...itemIds]))
    .groupBy(qualityChecks.goodsReceiptItemId, qualityChecks.result);
  for (const row of rows) {
    const totals = result.get(row.itemId) ?? { accept: 0, reject: 0, quarantine: 0 };
    totals[row.result] += Number(row.qty);
    result.set(row.itemId, totals);
  }
  return result;
}

export async function insertQualityCheck(
  tx: Tx,
  row: typeof qualityChecks.$inferInsert,
): Promise<QualityCheckRow> {
  const [inserted] = await tx.insert(qualityChecks).values(row).returning();
  if (!inserted) throw new Error("quality check insert returned nothing");
  return inserted;
}

export async function findQualityCheck(
  database: DbOrTx,
  id: string,
): Promise<QualityCheckRow | undefined> {
  const [row] = await database.select().from(qualityChecks).where(eq(qualityChecks.id, id));
  return row;
}

export async function lockQualityCheck(tx: Tx, id: string): Promise<QualityCheckRow | undefined> {
  const [row] = await tx.select().from(qualityChecks).where(eq(qualityChecks.id, id)).for("update");
  return row;
}

export async function updateQualityCheck(
  tx: Tx,
  id: string,
  changes: Partial<typeof qualityChecks.$inferInsert>,
): Promise<QualityCheckRow> {
  const [row] = await tx
    .update(qualityChecks)
    .set(changes)
    .where(eq(qualityChecks.id, id))
    .returning();
  if (!row) throw new Error("quality check update returned nothing");
  return row;
}

export async function listQualityChecks(
  database: DbOrTx,
  filters: {
    scope: Scope;
    branchId?: string | undefined;
    result?: QualityResult | undefined;
    goodsReceiptId?: string | undefined;
    openQuarantine?: boolean | undefined;
  },
  page: { page: number; pageSize: number; direction: "asc" | "desc" },
): Promise<{ rows: QualityCheckRow[]; total: number }> {
  if (filters.scope !== "all" && filters.scope.size === 0) return { rows: [], total: 0 };
  const conditions: (SQL | undefined)[] = [
    filters.scope === "all" ? undefined : inArray(qualityChecks.branchId, [...filters.scope]),
  ];
  if (filters.branchId) conditions.push(eq(qualityChecks.branchId, filters.branchId));
  if (filters.result) conditions.push(eq(qualityChecks.result, filters.result));
  if (filters.goodsReceiptId) {
    conditions.push(
      inArray(
        qualityChecks.goodsReceiptItemId,
        database
          .select({ id: goodsReceiptItems.id })
          .from(goodsReceiptItems)
          .where(eq(goodsReceiptItems.goodsReceiptId, filters.goodsReceiptId)),
      ),
    );
  }
  if (filters.openQuarantine !== undefined) {
    conditions.push(
      filters.openQuarantine
        ? and(eq(qualityChecks.result, "quarantine"), isNull(qualityChecks.releasedAt))
        : or(
            sql`${qualityChecks.result} <> 'quarantine'`,
            sql`${qualityChecks.releasedAt} is not null`,
          ),
    );
  }
  const where = and(...conditions);
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(qualityChecks)
      .where(where)
      .orderBy(order(page.direction)(qualityChecks.checkedAt), asc(qualityChecks.id))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(qualityChecks).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

export async function quarantineLocation(database: DbOrTx, branchId: string) {
  const [row] = await database
    .select()
    .from(locations)
    .where(
      and(
        eq(locations.branchId, branchId),
        eq(locations.type, "quarantine"),
        eq(locations.isActive, true),
      ),
    )
    .orderBy(asc(locations.code))
    .limit(1);
  return row;
}

export async function insertLocation(tx: Tx, row: typeof locations.$inferInsert) {
  const [inserted] = await tx.insert(locations).values(row).onConflictDoNothing().returning();
  return inserted;
}

export async function findLocationByCode(database: DbOrTx, branchId: string, code: string) {
  const [row] = await database
    .select()
    .from(locations)
    .where(and(eq(locations.branchId, branchId), eq(locations.code, code)));
  return row;
}

/** Units of a SKU and batch already on open put-away tasks of a location. */
export async function openTaskQty(
  database: DbOrTx,
  key: { locationId: string; variantId: string; batchId: string | null },
): Promise<number> {
  const [row] = await database
    .select({ qty: sql<string>`coalesce(sum(${putawayTasks.qtyMilli}), 0)` })
    .from(putawayTasks)
    .where(
      and(
        eq(putawayTasks.locationId, key.locationId),
        eq(putawayTasks.variantId, key.variantId),
        sql`${putawayTasks.batchId} is not distinct from ${key.batchId}`,
        eq(putawayTasks.status, "open"),
      ),
    );
  return Number(row?.qty ?? 0);
}

/** Open put-away units per SKU and batch of a location. */
export async function openTaskQtys(database: DbOrTx, locationId: string) {
  const rows = await database
    .select({
      variantId: putawayTasks.variantId,
      batchId: putawayTasks.batchId,
      qty: sql<string>`sum(${putawayTasks.qtyMilli})`,
    })
    .from(putawayTasks)
    .where(and(eq(putawayTasks.locationId, locationId), eq(putawayTasks.status, "open")))
    .groupBy(putawayTasks.variantId, putawayTasks.batchId);
  return new Map(rows.map((row) => [`${row.variantId}:${row.batchId ?? "-"}`, Number(row.qty)]));
}
