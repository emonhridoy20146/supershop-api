import type { StockCountStatus } from "@supershop/shared";
import { and, asc, desc, eq, ilike, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  barcodes,
  products,
  stockBatches,
  stockCountItems,
  stockCounts,
  users,
  variants,
} from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";

export type StockCountRow = typeof stockCounts.$inferSelect;
export type StockCountItemRow = typeof stockCountItems.$inferSelect;
export type NewStockCountItem = typeof stockCountItems.$inferInsert;
export type CountScope = StockCountRow["scope"];

export async function findCount(database: DbOrTx, id: string): Promise<StockCountRow | undefined> {
  const [row] = await database.select().from(stockCounts).where(eq(stockCounts.id, id));
  return row;
}

/** Locks the count sheet: counting, review and posting of one sheet run one after another. */
export async function lockCount(tx: Tx, id: string): Promise<StockCountRow | undefined> {
  const [row] = await tx.select().from(stockCounts).where(eq(stockCounts.id, id)).for("update");
  return row;
}

/** The open or in-review count of a location, if any (D-043: one per location). */
export async function activeCountAt(
  database: DbOrTx,
  locationId: string,
): Promise<StockCountRow | undefined> {
  const [row] = await database
    .select()
    .from(stockCounts)
    .where(
      and(eq(stockCounts.locationId, locationId), inArray(stockCounts.status, ["open", "review"])),
    );
  return row;
}

export async function insertCount(
  tx: Tx,
  row: typeof stockCounts.$inferInsert,
  items: readonly NewStockCountItem[],
): Promise<void> {
  await tx.insert(stockCounts).values(row);
  // Full counts of a large branch have thousands of lines; insert in chunks.
  for (let start = 0; start < items.length; start += 1000) {
    await tx.insert(stockCountItems).values(items.slice(start, start + 1000));
  }
}

export async function updateCount(
  tx: Tx,
  id: string,
  values: Partial<typeof stockCounts.$inferInsert>,
): Promise<void> {
  await tx
    .update(stockCounts)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(stockCounts.id, id));
}

/** The given categories with all their sub-categories. */
export async function categorySubtree(
  database: DbOrTx,
  categoryIds: readonly string[],
): Promise<string[]> {
  if (categoryIds.length === 0) return [];
  const roots = sql.join(
    categoryIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const result = await database.execute<{ id: string }>(sql`
    with recursive tree as (
      select id from categories where id in (${roots})
      union
      select c.id from categories c join tree t on c.parent_id = t.id
    )
    select id from tree`);
  return result.rows.map((row) => row.id);
}

export interface SnapshotRow extends Record<string, unknown> {
  variant_id: string;
  batch_id: string | null;
  qty: string;
  avg_cost: string | null;
}

/**
 * Stock of a location at this moment, per SKU and batch, with the SKU's average cost. A cycle
 * count takes only the SKUs named or filed under the given categories.
 */
export async function snapshotLevels(
  database: DbOrTx,
  filters: {
    branchId: string;
    locationId: string;
    /** null: every SKU (a full count). */
    scope: { variantIds: readonly string[]; categoryIds: readonly string[] } | null;
  },
) {
  const conditions: SQL[] = [];
  if (filters.scope) {
    const parts: SQL[] = [];
    if (filters.scope.variantIds.length > 0) {
      parts.push(
        sql`sl.variant_id in (${sql.join(
          filters.scope.variantIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})`,
      );
    }
    if (filters.scope.categoryIds.length > 0) {
      parts.push(
        sql`p.category_id in (${sql.join(
          filters.scope.categoryIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})`,
      );
    }
    conditions.push(parts.length > 0 ? sql`(${sql.join(parts, sql` or `)})` : sql`false`);
  }
  const extra = conditions.length > 0 ? sql`and ${sql.join(conditions, sql` and `)}` : sql``;
  const result = await database.execute<SnapshotRow>(sql`
    select sl.variant_id, sl.batch_id, sl.qty_milli::text as qty, vc.avg_cost_paisa::text as avg_cost
    from stock_levels sl
    join variants v on v.id = sl.variant_id
    join products p on p.id = v.product_id
    left join variant_costs vc on vc.variant_id = sl.variant_id and vc.branch_id = sl.branch_id
    where sl.location_id = ${filters.locationId} and sl.branch_id = ${filters.branchId}
      and sl.qty_milli <> 0 ${extra}
    order by sl.variant_id, sl.batch_id`);
  return result.rows;
}

export async function findItem(
  database: DbOrTx,
  stockCountId: string,
  variantId: string,
  batchId: string | null,
): Promise<StockCountItemRow | undefined> {
  const [row] = await database
    .select()
    .from(stockCountItems)
    .where(
      and(
        eq(stockCountItems.stockCountId, stockCountId),
        eq(stockCountItems.variantId, variantId),
        batchId ? eq(stockCountItems.batchId, batchId) : isNull(stockCountItems.batchId),
      ),
    );
  return row;
}

export function itemsOfVariants(
  database: DbOrTx,
  stockCountId: string,
  variantIds: readonly string[],
): Promise<StockCountItemRow[]> {
  if (variantIds.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(stockCountItems)
    .where(
      and(
        eq(stockCountItems.stockCountId, stockCountId),
        inArray(stockCountItems.variantId, [...new Set(variantIds)]),
      ),
    );
}

export function allItems(database: DbOrTx, stockCountId: string): Promise<StockCountItemRow[]> {
  return database
    .select()
    .from(stockCountItems)
    .where(eq(stockCountItems.stockCountId, stockCountId))
    .orderBy(asc(stockCountItems.variantId), asc(stockCountItems.id));
}

export async function insertItem(tx: Tx, row: NewStockCountItem): Promise<StockCountItemRow> {
  const [item] = await tx.insert(stockCountItems).values(row).returning();
  if (!item) throw new Error("stock count line insert returned nothing");
  return item;
}

/** Sets (`replace`) or raises (`add`) the counted quantity of a line. */
export async function recordCount(
  tx: Tx,
  itemId: string,
  mode: "replace" | "add",
  qtyMilli: number,
  countedBy: string,
): Promise<StockCountItemRow> {
  const now = new Date();
  const [item] = await tx
    .update(stockCountItems)
    .set({
      countedMilli:
        mode === "replace"
          ? qtyMilli
          : sql`coalesce(${stockCountItems.countedMilli}, 0) + ${qtyMilli}`,
      countedBy,
      countedAt: now,
      updatedAt: now,
    })
    .where(eq(stockCountItems.id, itemId))
    .returning();
  if (!item) throw new Error("stock count line update returned nothing");
  return item;
}

/** Posting with the `zero` policy: lines nobody counted are counted as nothing found. */
export async function zeroUncounted(tx: Tx, stockCountId: string, userId: string): Promise<void> {
  const now = new Date();
  await tx
    .update(stockCountItems)
    .set({ countedMilli: 0, countedBy: userId, countedAt: now, updatedAt: now })
    .where(
      and(eq(stockCountItems.stockCountId, stockCountId), isNull(stockCountItems.countedMilli)),
    );
}

export interface CountTotals {
  readonly lines: number;
  readonly counted: number;
  readonly varianceLines: number;
}

export async function totalsOf(
  database: DbOrTx,
  stockCountIds: readonly string[],
): Promise<Map<string, CountTotals>> {
  if (stockCountIds.length === 0) return new Map();
  const rows = await database
    .select({
      stockCountId: stockCountItems.stockCountId,
      lines: sql<string>`count(*)::text`,
      counted: sql<string>`count(${stockCountItems.countedMilli})::text`,
      varianceLines: sql<string>`(count(*) filter (where ${stockCountItems.countedMilli} <> ${stockCountItems.expectedMilli}))::text`,
    })
    .from(stockCountItems)
    .where(inArray(stockCountItems.stockCountId, [...stockCountIds]))
    .groupBy(stockCountItems.stockCountId);
  return new Map(
    rows.map((row) => [
      row.stockCountId,
      {
        lines: Number(row.lines),
        counted: Number(row.counted),
        varianceLines: Number(row.varianceLines),
      },
    ]),
  );
}

/** Counted lines that differ from the snapshot, for the variance value. */
export function varianceItems(database: DbOrTx, stockCountIds: readonly string[]) {
  if (stockCountIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      stockCountId: stockCountItems.stockCountId,
      expectedMilli: stockCountItems.expectedMilli,
      countedMilli: stockCountItems.countedMilli,
      unitCostPaisa: stockCountItems.unitCostPaisa,
    })
    .from(stockCountItems)
    .where(
      and(
        inArray(stockCountItems.stockCountId, [...stockCountIds]),
        sql`${stockCountItems.countedMilli} <> ${stockCountItems.expectedMilli}`,
      ),
    );
}

export interface CountLineFilters {
  readonly filter: "all" | "uncounted" | "counted" | "variance";
  readonly q?: string | undefined;
  readonly page: number;
  readonly pageSize: number;
}

export async function listItems(database: DbOrTx, stockCountId: string, filters: CountLineFilters) {
  const state = {
    all: undefined,
    uncounted: isNull(stockCountItems.countedMilli),
    counted: sql`${stockCountItems.countedMilli} is not null`,
    variance: sql`${stockCountItems.countedMilli} <> ${stockCountItems.expectedMilli}`,
  }[filters.filter];
  const pattern = filters.q ? likePattern(filters.q) : undefined;
  const where = and(
    eq(stockCountItems.stockCountId, stockCountId),
    state,
    pattern
      ? or(
          ilike(variants.sku, pattern),
          ilike(variants.name, pattern),
          ilike(products.name, pattern),
          ilike(stockBatches.batchNo, pattern),
          sql`exists (select 1 from barcodes b where b.variant_id = ${variants.id} and b.is_active and b.code = ${filters.q})`,
        )
      : undefined,
  );
  const { limit, offset } = pageWindow(filters);
  const from = () =>
    database
      .select({
        item: stockCountItems,
        batchNo: stockBatches.batchNo,
        expiryDate: stockBatches.expiryDate,
        countedByName: users.name,
      })
      .from(stockCountItems)
      .innerJoin(variants, eq(variants.id, stockCountItems.variantId))
      .innerJoin(products, eq(products.id, variants.productId))
      .leftJoin(stockBatches, eq(stockBatches.id, stockCountItems.batchId))
      .leftJoin(users, eq(users.id, stockCountItems.countedBy));
  const [rows, [count]] = await Promise.all([
    from()
      .where(where)
      .orderBy(
        asc(products.name),
        asc(variants.sku),
        sql`${stockBatches.expiryDate} asc nulls last`,
        asc(stockCountItems.id),
      )
      .limit(limit)
      .offset(offset),
    database
      .select({ total: sql<string>`count(*)::text` })
      .from(stockCountItems)
      .innerJoin(variants, eq(variants.id, stockCountItems.variantId))
      .innerJoin(products, eq(products.id, variants.productId))
      .leftJoin(stockBatches, eq(stockBatches.id, stockCountItems.batchId))
      .where(where),
  ]);
  return { rows, total: Number(count?.total ?? 0) };
}

export async function itemWithNames(database: DbOrTx, itemId: string) {
  const [row] = await database
    .select({
      item: stockCountItems,
      batchNo: stockBatches.batchNo,
      expiryDate: stockBatches.expiryDate,
      countedByName: users.name,
    })
    .from(stockCountItems)
    .leftJoin(stockBatches, eq(stockBatches.id, stockCountItems.batchId))
    .leftJoin(users, eq(users.id, stockCountItems.countedBy))
    .where(eq(stockCountItems.id, itemId));
  return row;
}

/** The SKU behind a scanned code: an active barcode (with its pack quantity), else a SKU code. */
export async function findScanned(
  database: DbOrTx,
  code: string,
): Promise<{ variantId: string; packQtyMilli: number } | undefined> {
  const [barcode] = await database
    .select({ variantId: barcodes.variantId, packQtyMilli: barcodes.packQtyMilli })
    .from(barcodes)
    .where(and(eq(barcodes.code, code), eq(barcodes.isActive, true)));
  if (barcode) return barcode;
  const [variant] = await database
    .select({ variantId: variants.id })
    .from(variants)
    .where(sql`upper(${variants.sku}) = upper(${code})`);
  return variant ? { variantId: variant.variantId, packQtyMilli: 1000 } : undefined;
}

export interface CountListFilters {
  readonly branchIds: readonly string[] | null;
  readonly status?: StockCountStatus | undefined;
  readonly q?: string | undefined;
  readonly sort: { field: "createdAt" | "number"; direction: "asc" | "desc" };
  readonly page: number;
  readonly pageSize: number;
}

export async function listCounts(
  database: DbOrTx,
  filters: CountListFilters,
): Promise<{ rows: StockCountRow[]; total: number }> {
  if (filters.branchIds?.length === 0) return { rows: [], total: 0 };
  const where = and(
    filters.branchIds ? inArray(stockCounts.branchId, [...filters.branchIds]) : undefined,
    filters.status ? eq(stockCounts.status, filters.status) : undefined,
    filters.q
      ? or(
          ilike(stockCounts.number, likePattern(filters.q)),
          ilike(stockCounts.notes, likePattern(filters.q)),
        )
      : undefined,
  );
  const direction = filters.sort.direction === "asc" ? asc : desc;
  const column = { createdAt: stockCounts.createdAt, number: stockCounts.number }[
    filters.sort.field
  ];
  const { limit, offset } = pageWindow(filters);
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(stockCounts)
      .where(where)
      .orderBy(direction(column), direction(stockCounts.id))
      .limit(limit)
      .offset(offset),
    database.$count(stockCounts, where),
  ]);
  return { rows, total };
}
