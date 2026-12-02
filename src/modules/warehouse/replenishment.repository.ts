import type { ReplenishmentSource, ReplenishmentStatus } from "@supershop/shared";
import { and, asc, count, desc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { branches, replenishmentItems, replenishmentRequests, transfers } from "../../db/schema";
import { pageWindow } from "../../lib/pagination";
import { num, rowsOf } from "../reports/report-kit";

export type ReplenishmentRow = typeof replenishmentRequests.$inferSelect;
export type ReplenishmentItemRow = typeof replenishmentItems.$inferSelect;

export async function findRequest(database: DbOrTx, id: string) {
  const [row] = await database
    .select()
    .from(replenishmentRequests)
    .where(eq(replenishmentRequests.id, id));
  return row;
}

export async function lockRequest(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(replenishmentRequests)
    .where(eq(replenishmentRequests.id, id))
    .for("update");
  return row;
}

export async function insertRequest(
  tx: Tx,
  row: typeof replenishmentRequests.$inferInsert,
  items: (typeof replenishmentItems.$inferInsert)[],
): Promise<void> {
  await tx.insert(replenishmentRequests).values(row);
  if (items.length > 0) await tx.insert(replenishmentItems).values(items);
}

export async function updateRequest(
  tx: Tx,
  id: string,
  changes: Partial<typeof replenishmentRequests.$inferInsert>,
): Promise<ReplenishmentRow> {
  const [row] = await tx
    .update(replenishmentRequests)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(replenishmentRequests.id, id))
    .returning();
  if (!row) throw new Error("replenishment update returned nothing");
  return row;
}

export async function replaceItems(
  tx: Tx,
  requestId: string,
  items: (typeof replenishmentItems.$inferInsert)[],
): Promise<void> {
  await tx.delete(replenishmentItems).where(eq(replenishmentItems.requestId, requestId));
  if (items.length > 0) await tx.insert(replenishmentItems).values(items);
}

export async function setApproved(tx: Tx, itemId: string, approvedMilli: number) {
  await tx
    .update(replenishmentItems)
    .set({ approvedMilli })
    .where(eq(replenishmentItems.id, itemId));
}

export async function itemsOf(
  database: DbOrTx,
  requestIds: readonly string[],
): Promise<ReplenishmentItemRow[]> {
  if (requestIds.length === 0) return [];
  return database
    .select()
    .from(replenishmentItems)
    .where(inArray(replenishmentItems.requestId, [...requestIds]))
    .orderBy(asc(replenishmentItems.requestId), asc(replenishmentItems.id));
}

export async function transferRefs(database: DbOrTx, ids: readonly (string | null)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0)
    return new Map<
      string,
      { id: string; number: string; status: typeof transfers.$inferSelect.status }
    >();
  const rows = await database
    .select({ id: transfers.id, number: transfers.number, status: transfers.status })
    .from(transfers)
    .where(inArray(transfers.id, wanted));
  return new Map(rows.map((row) => [row.id, row]));
}

export async function branchInfo(database: DbOrTx, id: string) {
  const [row] = await database
    .select({
      id: branches.id,
      code: branches.code,
      type: branches.type,
      isActive: branches.isActive,
    })
    .from(branches)
    .where(eq(branches.id, id));
  return row;
}

export async function activeStoreIds(database: DbOrTx): Promise<string[]> {
  const rows = await database
    .select({ id: branches.id })
    .from(branches)
    .where(and(eq(branches.isActive, true), eq(branches.type, "store")))
    .orderBy(asc(branches.code));
  return rows.map((row) => row.id);
}

/** An automatic request still waiting (draft or sent) for this branch and warehouse. */
export async function openAutoRequest(database: DbOrTx, fromBranchId: string, toBranchId: string) {
  const [row] = await database
    .select({ id: replenishmentRequests.id })
    .from(replenishmentRequests)
    .where(
      and(
        eq(replenishmentRequests.fromBranchId, fromBranchId),
        eq(replenishmentRequests.toBranchId, toBranchId),
        eq(replenishmentRequests.source, "auto"),
        inArray(replenishmentRequests.status, ["draft", "requested"]),
      ),
    )
    .limit(1);
  return row;
}

export async function listRequests(
  database: DbOrTx,
  filters: {
    scope: ReadonlySet<string> | "all";
    branchId?: string | undefined;
    direction: "in" | "out" | "all";
    status?: ReplenishmentStatus | undefined;
    source?: ReplenishmentSource | undefined;
    q?: string | undefined;
  },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "createdAt" | "number"; direction: "asc" | "desc" };
  },
): Promise<{ rows: ReplenishmentRow[]; total: number }> {
  const conditions: (SQL | undefined)[] = [];
  if (filters.scope !== "all") {
    const scope = [...filters.scope];
    if (scope.length === 0) return { rows: [], total: 0 };
    conditions.push(
      or(
        inArray(replenishmentRequests.fromBranchId, scope),
        inArray(replenishmentRequests.toBranchId, scope),
      ),
    );
  }
  if (filters.branchId) {
    const to = eq(replenishmentRequests.toBranchId, filters.branchId);
    const from = eq(replenishmentRequests.fromBranchId, filters.branchId);
    conditions.push(
      filters.direction === "in" ? to : filters.direction === "out" ? from : or(to, from),
    );
  }
  if (filters.status) conditions.push(eq(replenishmentRequests.status, filters.status));
  if (filters.source) conditions.push(eq(replenishmentRequests.source, filters.source));
  if (filters.q) conditions.push(sql`${replenishmentRequests.number} ilike ${`%${filters.q}%`}`);
  const where = and(...conditions);
  const column =
    page.sort.field === "number" ? replenishmentRequests.number : replenishmentRequests.createdAt;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(replenishmentRequests)
      .where(where)
      .orderBy(
        page.sort.direction === "asc" ? asc(column) : desc(column),
        asc(replenishmentRequests.id),
      )
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(replenishmentRequests).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

/**
 * What the warehouse can still promise per SKU: on hand less what requested (not yet dispatched)
 * transfers from it already take.
 */
export async function warehouseAvailable(
  database: DbOrTx,
  warehouseId: string,
  variantIds: readonly string[],
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (variantIds.length === 0) return result;
  const ids = sql.join(
    [...new Set(variantIds)].map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = await rowsOf(
    database,
    sql`select v.id as variant_id,
          (coalesce(vc.on_hand_milli, 0) - coalesce(promised.qty, 0))::text as available
        from variants v
        left join variant_costs vc on vc.variant_id = v.id and vc.branch_id = ${warehouseId}::uuid
        left join lateral (
          select sum(ti.qty_milli) as qty from transfer_items ti
          join transfers t on t.id = ti.transfer_id
          where ti.variant_id = v.id and t.from_branch_id = ${warehouseId}::uuid and t.status = 'requested'
        ) promised on true
        where v.id in (${ids})`,
  );
  for (const row of rows) result.set(String(row.variant_id), Math.max(num(row.available), 0));
  return result;
}

export async function onHand(
  database: DbOrTx,
  branchId: string,
  variantIds: readonly string[],
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (variantIds.length === 0) return result;
  const ids = sql.join(
    [...new Set(variantIds)].map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = await rowsOf(
    database,
    sql`select variant_id, on_hand_milli::text as qty from variant_costs
        where branch_id = ${branchId}::uuid and variant_id in (${ids})`,
  );
  for (const row of rows) result.set(String(row.variant_id), num(row.qty));
  return result;
}

export interface ReplenishmentNeedRow {
  variantId: string;
  onHand: number;
  incoming: number;
  sold: number;
  minQty: number | null;
  maxQty: number | null;
  warehouseOnHand: number;
}

/**
 * Per listed SKU of the branch that the warehouse holds: stock on hand, stock already on its way
 * (transfers requested or in transit, and requests not yet turned into a transfer), sales over the
 * history window, and the branch's min/max.
 */
export async function needs(
  database: DbOrTx,
  input: { toBranchId: string; fromBranchId: string; historyDays: number },
): Promise<ReplenishmentNeedRow[]> {
  const rows = await rowsOf(
    database,
    sql`
    select vb.variant_id,
      coalesce(vc.on_hand_milli, 0)::text as on_hand,
      (coalesce(transit.qty, 0) + coalesce(asked.qty, 0))::text as incoming,
      coalesce(sold.qty, 0)::text as sold,
      vb.min_qty_milli::text as min_qty, vb.max_qty_milli::text as max_qty,
      wh.on_hand_milli::text as warehouse_on_hand
    from variant_branch vb
    join variants v on v.id = vb.variant_id
    join products p on p.id = v.product_id
    join variant_costs wh on wh.variant_id = vb.variant_id and wh.branch_id = ${input.fromBranchId}::uuid
      and wh.on_hand_milli > 0
    left join variant_costs vc on vc.variant_id = vb.variant_id and vc.branch_id = vb.branch_id
    left join lateral (
      select sum(case when t.status = 'requested' then ti.qty_milli else coalesce(ti.dispatched_milli, 0) end) as qty
      from transfer_items ti join transfers t on t.id = ti.transfer_id
      where ti.variant_id = vb.variant_id and t.to_branch_id = vb.branch_id
        and t.status in ('requested', 'dispatched')
    ) transit on true
    left join lateral (
      select sum(ri.requested_milli) as qty
      from replenishment_items ri join replenishment_requests r on r.id = ri.request_id
      where ri.variant_id = vb.variant_id and r.to_branch_id = vb.branch_id
        and r.status = 'requested'
    ) asked on true
    left join lateral (
      select -sum(m.qty_milli) as qty from stock_movements m
      where m.variant_id = vb.variant_id and m.branch_id = vb.branch_id
        and m.type in ('sale', 'sale_return')
        and m.business_date > (now() at time zone 'Asia/Dhaka')::date - ${input.historyDays}::int
    ) sold on true
    where vb.branch_id = ${input.toBranchId}::uuid and vb.is_listed and p.status = 'active'
      and not exists (select 1 from bundle_components bc where bc.bundle_variant_id = v.id and bc.is_active)
    order by p.name, v.sku`,
  );
  return rows.map((row) => ({
    variantId: String(row.variant_id),
    onHand: num(row.on_hand),
    incoming: num(row.incoming),
    sold: Math.max(num(row.sold), 0),
    minQty: row.min_qty === null ? null : num(row.min_qty),
    maxQty: row.max_qty === null ? null : num(row.max_qty),
    warehouseOnHand: num(row.warehouse_on_hand),
  }));
}
