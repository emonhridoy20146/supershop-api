import type { PickListStatus } from "@supershop/shared";
import { and, asc, count, desc, eq, inArray, ne, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { barcodes, branches, pickListItems, pickLists, variants } from "../../db/schema";
import { pageWindow } from "../../lib/pagination";
import { num, rowsOf } from "../reports/report-kit";

export type PickListRow = typeof pickLists.$inferSelect;
export type PickItemRow = typeof pickListItems.$inferSelect;

export async function findList(database: DbOrTx, id: string) {
  const [row] = await database.select().from(pickLists).where(eq(pickLists.id, id));
  return row;
}

export async function lockList(tx: Tx, id: string) {
  const [row] = await tx.select().from(pickLists).where(eq(pickLists.id, id)).for("update");
  return row;
}

export async function insertList(
  tx: Tx,
  row: typeof pickLists.$inferInsert,
  items: (typeof pickListItems.$inferInsert)[],
): Promise<void> {
  await tx.insert(pickLists).values(row);
  if (items.length > 0) await tx.insert(pickListItems).values(items);
}

export async function updateList(
  tx: Tx,
  id: string,
  changes: Partial<typeof pickLists.$inferInsert>,
): Promise<PickListRow> {
  const [row] = await tx.update(pickLists).set(changes).where(eq(pickLists.id, id)).returning();
  if (!row) throw new Error("pick list update returned nothing");
  return row;
}

export async function itemsOf(database: DbOrTx, listIds: readonly string[]) {
  if (listIds.length === 0) return [];
  return database
    .select()
    .from(pickListItems)
    .where(inArray(pickListItems.pickListId, [...listIds]))
    .orderBy(asc(pickListItems.pickListId), asc(pickListItems.lineNo));
}

export async function lockItem(tx: Tx, id: string) {
  const [row] = await tx.select().from(pickListItems).where(eq(pickListItems.id, id)).for("update");
  return row;
}

export async function updateItem(
  tx: Tx,
  id: string,
  changes: Partial<typeof pickListItems.$inferInsert>,
): Promise<void> {
  await tx.update(pickListItems).set(changes).where(eq(pickListItems.id, id));
}

/** Live (not cancelled) pick lists of a document. */
export async function liveListsOf(database: DbOrTx, refType: "transfer", refId: string) {
  return database
    .select()
    .from(pickLists)
    .where(
      and(
        eq(pickLists.refType, refType),
        eq(pickLists.refId, refId),
        ne(pickLists.status, "cancelled"),
      ),
    );
}

/** Locks the warehouse's branch row so wave numbers are taken one at a time. */
export async function nextWaveNo(tx: Tx, branchId: string): Promise<number> {
  await tx
    .select({ id: branches.id })
    .from(branches)
    .where(eq(branches.id, branchId))
    .for("update");
  const [row] = await tx
    .select({ max: sql<number | null>`max(${pickLists.waveNo})` })
    .from(pickLists)
    .where(eq(pickLists.branchId, branchId));
  return (row?.max ?? 0) + 1;
}

export async function listLists(
  database: DbOrTx,
  filters: {
    scope: ReadonlySet<string> | "all";
    branchId?: string | undefined;
    status?: PickListStatus | undefined;
    waveNo?: number | undefined;
    assignedTo?: string | undefined;
    q?: string | undefined;
  },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "createdAt" | "number"; direction: "asc" | "desc" };
  },
): Promise<{ rows: PickListRow[]; total: number }> {
  const conditions: (SQL | undefined)[] = [];
  if (filters.scope !== "all") {
    if (filters.scope.size === 0) return { rows: [], total: 0 };
    conditions.push(inArray(pickLists.branchId, [...filters.scope]));
  }
  if (filters.branchId) conditions.push(eq(pickLists.branchId, filters.branchId));
  if (filters.status) conditions.push(eq(pickLists.status, filters.status));
  if (filters.waveNo !== undefined) conditions.push(eq(pickLists.waveNo, filters.waveNo));
  if (filters.assignedTo) conditions.push(eq(pickLists.assignedTo, filters.assignedTo));
  if (filters.q) conditions.push(sql`${pickLists.number} ilike ${`%${filters.q}%`}`);
  const where = and(...conditions);
  const column = page.sort.field === "number" ? pickLists.number : pickLists.createdAt;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(pickLists)
      .where(where)
      .orderBy(page.sort.direction === "asc" ? asc(column) : desc(column), asc(pickLists.id))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(pickLists).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

export interface PickSource {
  batchId: string | null;
  binId: string | null;
  binSort: number | null;
  binCode: string | null;
  qtyMilli: number;
}

/**
 * Where a SKU can be picked in a location, in the order it should be: batches first expiry first
 * (expired batches left out, unbatched stock last); within a batch, the pickable bins holding it
 * in walking order, then what is waiting outside the bins.
 */
export async function pickSources(
  database: DbOrTx,
  input: { locationId: string; variantId: string; today: string },
): Promise<PickSource[]> {
  const rows = await rowsOf(
    database,
    sql`
    with levels as (
      select l.batch_id, l.qty_milli, b.expiry_date, b.received_at
      from stock_levels l left join stock_batches b on b.id = l.batch_id
      where l.location_id = ${input.locationId}::uuid and l.variant_id = ${input.variantId}::uuid
        and l.qty_milli > 0 and (b.expiry_date is null or b.expiry_date >= ${input.today}::date)
    ), binned as (
      select s.batch_id, s.bin_id, bn.code, bn.sort_order, s.qty_milli
      from bin_stock s join bins bn on bn.id = s.bin_id
      where bn.location_id = ${input.locationId}::uuid and s.variant_id = ${input.variantId}::uuid
        and s.qty_milli > 0 and bn.is_active and bn.is_pickable
    )
    select lv.batch_id, x.bin_id, x.code, x.sort_order, x.qty::text as qty,
      lv.expiry_date, lv.received_at
    from levels lv
    cross join lateral (
      select bd.bin_id, bd.code, bd.sort_order, least(bd.qty_milli, lv.qty_milli) as qty
      from binned bd where bd.batch_id is not distinct from lv.batch_id
      union all
      select null, null, null,
        lv.qty_milli - coalesce((select sum(s.qty_milli) from bin_stock s join bins bn on bn.id = s.bin_id
          where bn.location_id = ${input.locationId}::uuid and s.variant_id = ${input.variantId}::uuid
            and s.batch_id is not distinct from lv.batch_id), 0)
    ) x
    where x.qty > 0
    order by lv.expiry_date asc nulls last, lv.received_at asc nulls last,
      (x.bin_id is null) asc, x.sort_order asc nulls last, x.code asc nulls last`,
  );
  return rows.map((row) => ({
    batchId: row.batch_id === null ? null : String(row.batch_id),
    binId: row.bin_id === null ? null : String(row.bin_id),
    binSort: row.sort_order === null ? null : num(row.sort_order),
    binCode: row.code === null ? null : String(row.code),
    qtyMilli: num(row.qty),
  }));
}

/** Whether a scanned code names the SKU: its SKU or an active barcode of it. */
export async function codeMatchesVariant(
  database: DbOrTx,
  variantId: string,
  code: string,
): Promise<boolean> {
  const [sku] = await database
    .select({ id: variants.id })
    .from(variants)
    .where(and(eq(variants.id, variantId), sql`upper(${variants.sku}) = upper(${code})`));
  if (sku) return true;
  const [barcode] = await database
    .select({ id: barcodes.id })
    .from(barcodes)
    .where(
      and(eq(barcodes.variantId, variantId), eq(barcodes.code, code), eq(barcodes.isActive, true)),
    )
    .limit(1);
  return barcode !== undefined;
}
