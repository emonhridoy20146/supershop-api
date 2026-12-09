import { and, asc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  adjustments,
  goodsReceipts,
  locations,
  purchaseReturns,
  repacks,
  stockBatches,
  stockCounts,
  stockLevels,
  stockMovements,
  stockRelocationItems,
  stockRelocations,
  transfers,
  users,
  variantBranch,
  variantCosts,
} from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";

export interface StockListFilters {
  readonly branchId: string;
  readonly locationId?: string | undefined;
  readonly categoryId?: string | undefined;
  readonly q?: string | undefined;
  readonly state: "all" | "in_stock" | "out_of_stock" | "negative" | "below_reorder";
  readonly sort: { field: "name" | "sku" | "onHand"; direction: "asc" | "desc" };
  readonly page: number;
  readonly pageSize: number;
}

export interface StockListRow extends Record<string, unknown> {
  variant_id: string;
  on_hand: string;
  sellable: string;
  min_qty: string | null;
  max_qty: string | null;
  reorder_qty: string | null;
  avg_cost: string | null;
  total: string;
}

/** One row per SKU with its stock in the branch (or in one location of it). */
export async function listStock(database: DbOrTx, filters: StockListFilters) {
  const locationFilter = filters.locationId
    ? sql`and sl.location_id = ${filters.locationId}`
    : sql``;
  const conditions: SQL[] = [];
  if (filters.categoryId) {
    conditions.push(sql`p.category_id in (
      select c.id from categories c
      left join categories parent on parent.id = c.parent_id
      where c.id = ${filters.categoryId} or c.parent_id = ${filters.categoryId}
        or parent.parent_id = ${filters.categoryId})`);
  }
  if (filters.q) {
    const pattern = likePattern(filters.q);
    // 8.5 (D-242): index-backed lookups unioned into one id list, not an OR read row by row.
    conditions.push(
      sql`v.id in (
        select v2.id from variants v2 where v2.sku ilike ${pattern} or v2.name ilike ${pattern}
        union select v2.id from variants v2 join products p2 on p2.id = v2.product_id
          where p2.name ilike ${pattern}
        union select b.variant_id from barcodes b where b.is_active and b.code = ${filters.q})`,
    );
  }
  const state: Record<StockListFilters["state"], SQL | undefined> = {
    all: undefined,
    in_stock: sql`s.on_hand > 0`,
    out_of_stock: sql`s.on_hand = 0`,
    negative: sql`s.on_hand < 0`,
    below_reorder: sql`vb.reorder_qty_milli is not null and s.on_hand <= vb.reorder_qty_milli`,
  };
  const stateCondition = state[filters.state];
  if (stateCondition) conditions.push(stateCondition);
  const where = conditions.length > 0 ? sql`where ${sql.join(conditions, sql` and `)}` : sql``;
  const direction = filters.sort.direction === "asc" ? sql`asc` : sql`desc`;
  const order = {
    name: sql`p.name ${direction}, v.name ${direction}`,
    sku: sql`v.sku ${direction}`,
    onHand: sql`s.on_hand ${direction}`,
  }[filters.sort.field];
  const { limit, offset } = pageWindow(filters);
  const result = await database.execute<StockListRow>(sql`
    select v.id as variant_id, s.on_hand::text as on_hand, s.sellable::text as sellable,
      vb.min_qty_milli::text as min_qty, vb.max_qty_milli::text as max_qty,
      vb.reorder_qty_milli::text as reorder_qty, vc.avg_cost_paisa::text as avg_cost,
      count(*) over ()::text as total
    from variants v
    join products p on p.id = v.product_id
    left join variant_branch vb on vb.variant_id = v.id and vb.branch_id = ${filters.branchId}
    left join variant_costs vc on vc.variant_id = v.id and vc.branch_id = ${filters.branchId}
    left join (
      select sl.variant_id, sum(sl.qty_milli) as on_hand,
        sum(sl.qty_milli) filter (where l.is_sellable) as sellable
      from stock_levels sl
      join locations l on l.id = sl.location_id
      where sl.branch_id = ${filters.branchId} ${locationFilter}
      group by sl.variant_id
    ) agg on agg.variant_id = v.id
    cross join lateral (
      select coalesce(agg.on_hand, 0) as on_hand, coalesce(agg.sellable, 0) as sellable
    ) s
    ${where}
    order by ${order}, v.id
    limit ${limit} offset ${offset}`);
  return result.rows;
}

/** Stock per location for the given SKUs in a branch (zero levels left out). */
export function levelsByLocation(
  database: DbOrTx,
  branchId: string,
  variantIds: readonly string[],
) {
  if (variantIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      variantId: stockLevels.variantId,
      locationId: locations.id,
      code: locations.code,
      name: locations.name,
      isSellable: locations.isSellable,
      qtyMilli: sql<string>`sum(${stockLevels.qtyMilli})::text`,
    })
    .from(stockLevels)
    .innerJoin(locations, eq(locations.id, stockLevels.locationId))
    .where(and(eq(stockLevels.branchId, branchId), inArray(stockLevels.variantId, [...variantIds])))
    .groupBy(
      stockLevels.variantId,
      locations.id,
      locations.code,
      locations.name,
      locations.isSellable,
    )
    .having(sql`sum(${stockLevels.qtyMilli}) <> 0`)
    .orderBy(asc(locations.code));
}

/** Batches of a SKU in a branch that still hold stock, first expiry first. */
export function batchesWithStock(database: DbOrTx, branchId: string, variantId: string) {
  return database
    .select({
      id: stockBatches.id,
      batchNo: stockBatches.batchNo,
      expiryDate: stockBatches.expiryDate,
      mrpPaisa: stockBatches.mrpPaisa,
      costPaisa: stockBatches.costPaisa,
      receivedAt: stockBatches.receivedAt,
      sourceType: stockBatches.sourceType,
      onHandMilli: sql<string>`sum(${stockLevels.qtyMilli})::text`,
    })
    .from(stockBatches)
    .innerJoin(stockLevels, eq(stockLevels.batchId, stockBatches.id))
    .where(and(eq(stockBatches.branchId, branchId), eq(stockBatches.variantId, variantId)))
    .groupBy(stockBatches.id)
    .having(sql`sum(${stockLevels.qtyMilli}) <> 0`)
    .orderBy(sql`${stockBatches.expiryDate} asc nulls last`, asc(stockBatches.receivedAt));
}

export async function variantCost(database: DbOrTx, branchId: string, variantId: string) {
  const [row] = await database
    .select()
    .from(variantCosts)
    .where(and(eq(variantCosts.branchId, branchId), eq(variantCosts.variantId, variantId)));
  return row;
}

export async function variantBranchLevels(database: DbOrTx, branchId: string, variantId: string) {
  const [row] = await database
    .select()
    .from(variantBranch)
    .where(and(eq(variantBranch.branchId, branchId), eq(variantBranch.variantId, variantId)));
  return row;
}

export interface CardRange {
  readonly branchId: string;
  readonly variantId: string;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
}

function cardWhere(range: CardRange): SQL | undefined {
  return and(
    eq(stockMovements.branchId, range.branchId),
    eq(stockMovements.variantId, range.variantId),
    range.from ? sql`${stockMovements.businessDate} >= ${range.from}` : undefined,
    range.to ? sql`${stockMovements.businessDate} <= ${range.to}` : undefined,
  );
}

/** Net quantity of the movements before the range and inside it (relocations net to zero). */
export async function cardTotals(database: DbOrTx, range: CardRange) {
  const [row] = await database
    .select({
      before: range.from
        ? sql<string>`coalesce(sum(${stockMovements.qtyMilli}) filter (where ${stockMovements.businessDate} < ${range.from}), 0)::text`
        : sql<string>`'0'`,
      inside: sql<string>`coalesce(sum(${stockMovements.qtyMilli}) filter (where ${
        range.from ? sql`${stockMovements.businessDate} >= ${range.from}` : sql`true`
      }), 0)::text`,
      count: sql<string>`(count(*) filter (where ${
        range.from ? sql`${stockMovements.businessDate} >= ${range.from}` : sql`true`
      }))::text`,
    })
    .from(stockMovements)
    .where(
      and(
        eq(stockMovements.branchId, range.branchId),
        eq(stockMovements.variantId, range.variantId),
        range.to ? sql`${stockMovements.businessDate} <= ${range.to}` : undefined,
      ),
    );
  return {
    beforeMilli: Number(row?.before ?? 0),
    insideMilli: Number(row?.inside ?? 0),
    count: Number(row?.count ?? 0),
  };
}

export function cardMovements(
  database: DbOrTx,
  range: CardRange,
  page: { page: number; pageSize: number },
) {
  const { limit, offset } = pageWindow(page);
  return database
    .select({
      movement: stockMovements,
      locationCode: locations.code,
      locationName: locations.name,
      batchNo: stockBatches.batchNo,
      expiryDate: stockBatches.expiryDate,
      userName: users.name,
    })
    .from(stockMovements)
    .innerJoin(locations, eq(locations.id, stockMovements.locationId))
    .leftJoin(stockBatches, eq(stockBatches.id, stockMovements.batchId))
    .leftJoin(users, eq(users.id, stockMovements.createdBy))
    .where(cardWhere(range))
    .orderBy(asc(stockMovements.createdAt), asc(stockMovements.id))
    .limit(limit)
    .offset(offset);
}

const NUMBERED = {
  goods_receipt: goodsReceipts,
  purchase_return: purchaseReturns,
  transfer: transfers,
  adjustment: adjustments,
  stock_count: stockCounts,
  repack: repacks,
} as const;

/** Document numbers behind movements, keyed `refType:refId` (documents without a number: none). */
export async function documentNumbers(
  database: DbOrTx,
  refs: readonly { refType: string; refId: string }[],
): Promise<Map<string, string>> {
  const numbers = new Map<string, string>();
  for (const [refType, table] of Object.entries(NUMBERED)) {
    const ids = [...new Set(refs.filter((ref) => ref.refType === refType).map((ref) => ref.refId))];
    if (ids.length === 0) continue;
    const rows = await database
      .select({ id: table.id, number: table.number })
      .from(table)
      .where(inArray(table.id, ids));
    for (const row of rows) if (row.number) numbers.set(`${refType}:${row.id}`, row.number);
  }
  return numbers;
}

export interface IntegrityRow extends Record<string, unknown> {
  variant_id: string;
  location_id: string;
  batch_id: string | null;
  level_milli: string;
  movements_milli: string;
}

/** Levels that differ from the sum of their movements, and levels or movements without the other. */
export async function integrityMismatches(database: DbOrTx, limit: number) {
  const result = await database.execute<IntegrityRow>(sql`
    with moved as (
      select variant_id, location_id, batch_id, sum(qty_milli) as qty
      from stock_movements group by variant_id, location_id, batch_id
    )
    select coalesce(sl.variant_id, m.variant_id) as variant_id,
      coalesce(sl.location_id, m.location_id) as location_id,
      coalesce(sl.batch_id, m.batch_id) as batch_id,
      coalesce(sl.qty_milli, 0)::text as level_milli,
      coalesce(m.qty, 0)::text as movements_milli
    from stock_levels sl
    full join moved m on m.variant_id = sl.variant_id and m.location_id = sl.location_id
      and m.batch_id is not distinct from sl.batch_id
    where coalesce(sl.qty_milli, 0) <> coalesce(m.qty, 0)
    order by 1, 2, 3
    limit ${limit}`);
  return result.rows;
}

export async function levelCount(database: DbOrTx): Promise<number> {
  return database.$count(stockLevels);
}

/** Branch totals in `variant_costs` that differ from the sum of the branch's levels. */
export async function onHandMismatchCount(database: DbOrTx): Promise<number> {
  const result = await database.execute<{ count: string }>(sql`
    select count(*)::text as count
    from variant_costs vc
    where vc.on_hand_milli <> coalesce((
      select sum(sl.qty_milli) from stock_levels sl
      where sl.variant_id = vc.variant_id and sl.branch_id = vc.branch_id), 0)`);
  return Number(result.rows[0]?.count ?? 0);
}

export async function movementsOfRef(database: DbOrTx, refType: string, refId: string) {
  return database
    .select()
    .from(stockMovements)
    .where(and(eq(stockMovements.refType, refType), eq(stockMovements.refId, refId)));
}

export async function findRelocation(database: DbOrTx, id: string) {
  const [row] = await database.select().from(stockRelocations).where(eq(stockRelocations.id, id));
  return row;
}

export function relocationItems(database: DbOrTx, relocationId: string) {
  return database
    .select({
      item: stockRelocationItems,
      batchNo: stockBatches.batchNo,
      expiryDate: stockBatches.expiryDate,
    })
    .from(stockRelocationItems)
    .leftJoin(stockBatches, eq(stockBatches.id, stockRelocationItems.batchId))
    .where(eq(stockRelocationItems.relocationId, relocationId))
    .orderBy(asc(stockRelocationItems.lineNo));
}

export async function insertRelocation(
  tx: Tx,
  row: typeof stockRelocations.$inferInsert,
  items: (typeof stockRelocationItems.$inferInsert)[],
): Promise<void> {
  await tx.insert(stockRelocations).values(row);
  await tx.insert(stockRelocationItems).values(items);
}

export async function userName(database: DbOrTx, id: string | null) {
  if (!id) return null;
  const [row] = await database
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(eq(users.id, id));
  return row ?? null;
}
