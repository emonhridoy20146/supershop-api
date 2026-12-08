/** ONL-27 (D-209): queries for the dark store — slots, bins, online velocity, the SLA board. */
import type { DarkStoreStage } from "@supershop/shared";
import { and, asc, count, desc, eq, gt, inArray, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  binStock,
  bins,
  branches,
  darkStoreSlots,
  orderEvents,
  orderItems,
  orderSlaBreaches,
  orders,
  riderTrips,
  users,
  variants,
} from "../../db/schema";

export type SlotRow = typeof darkStoreSlots.$inferSelect;
export type BinRow = typeof bins.$inferSelect;

/** Bins a picker walks, in walking order: pickable and active. */
export function pickBinsOf(database: DbOrTx, branchId: string): Promise<BinRow[]> {
  return database
    .select()
    .from(bins)
    .where(and(eq(bins.branchId, branchId), eq(bins.isPickable, true), eq(bins.isActive, true)))
    .orderBy(asc(bins.sortOrder), asc(bins.code));
}

export function findBins(database: DbOrTx, ids: readonly string[]): Promise<BinRow[]> {
  if (ids.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(bins)
    .where(inArray(bins.id, [...ids]));
}

export function slotsOf(database: DbOrTx, branchId: string, variantIds?: readonly string[]) {
  return database
    .select({ slot: darkStoreSlots, bin: bins })
    .from(darkStoreSlots)
    .innerJoin(bins, eq(bins.id, darkStoreSlots.binId))
    .where(
      and(
        eq(darkStoreSlots.branchId, branchId),
        variantIds ? inArray(darkStoreSlots.variantId, [...variantIds]) : undefined,
      ),
    );
}

export function listSlots(
  database: DbOrTx,
  branchId: string,
  order: SQL[],
  window: { readonly limit: number; readonly offset: number },
) {
  return database
    .select({
      slot: darkStoreSlots,
      bin: bins,
      sku: variants.sku,
      name: variants.name,
    })
    .from(darkStoreSlots)
    .innerJoin(bins, eq(bins.id, darkStoreSlots.binId))
    .innerJoin(variants, eq(variants.id, darkStoreSlots.variantId))
    .where(eq(darkStoreSlots.branchId, branchId))
    .orderBy(...order)
    .limit(window.limit)
    .offset(window.offset);
}

export async function countSlots(database: DbOrTx, branchId: string): Promise<number> {
  const [row] = await database
    .select({ n: count() })
    .from(darkStoreSlots)
    .where(eq(darkStoreSlots.branchId, branchId));
  return row?.n ?? 0;
}

export async function upsertSlot(
  tx: Tx,
  row: { id: string; branchId: string; variantId: string; binId: string; updatedBy: string },
): Promise<void> {
  await tx
    .insert(darkStoreSlots)
    .values(row)
    .onConflictDoUpdate({
      target: [darkStoreSlots.branchId, darkStoreSlots.variantId],
      set: { binId: row.binId, updatedBy: row.updatedBy, updatedAt: new Date() },
    });
}

export async function deleteSlot(tx: Tx, branchId: string, variantId: string): Promise<void> {
  await tx
    .delete(darkStoreSlots)
    .where(and(eq(darkStoreSlots.branchId, branchId), eq(darkStoreSlots.variantId, variantId)));
}

export function variantRefs(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return Promise.resolve([]);
  return database
    .select({ id: variants.id, sku: variants.sku, name: variants.name })
    .from(variants)
    .where(inArray(variants.id, [...ids]));
}

/** Milli-units of each product sold online at the branch since a time (packed onwards). */
export async function soldOnline(
  database: DbOrTx,
  branchId: string,
  since: Date,
): Promise<{ variantId: string; soldMilli: number }[]> {
  const result = await database.execute<{ variant_id: string; sold: string }>(sql`
    select i.variant_id, sum(coalesce(i.picked_milli, i.qty_milli))::text as sold
    from order_items i join orders o on o.id = i.order_id
    where o.branch_id = ${branchId} and o.packed_at >= ${since}
      and o.status in ('packed', 'out_for_delivery', 'delivered')
    group by i.variant_id
    having sum(coalesce(i.picked_milli, i.qty_milli)) > 0
    order by 2 desc, i.variant_id`);
  return result.rows.map((row) => ({ variantId: row.variant_id, soldMilli: Number(row.sold) }));
}

/** The lines of the orders with their product's sku and name. */
export function pickLines(database: DbOrTx, orderIds: readonly string[]) {
  return database
    .select({
      item: orderItems,
      orderNumber: orders.number,
      sku: variants.sku,
      name: variants.name,
    })
    .from(orderItems)
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .innerJoin(variants, eq(variants.id, orderItems.variantId))
    .where(inArray(orderItems.orderId, [...orderIds]))
    .orderBy(asc(orders.placedAt), asc(orderItems.lineNo));
}

/** Pickable bins of the branch that hold some of the products (for products without a slot). */
export function stockedBins(database: DbOrTx, branchId: string, variantIds: readonly string[]) {
  if (variantIds.length === 0) return Promise.resolve([]);
  return database
    .select({ variantId: binStock.variantId, bin: bins })
    .from(binStock)
    .innerJoin(bins, eq(bins.id, binStock.binId))
    .where(
      and(
        eq(bins.branchId, branchId),
        eq(bins.isPickable, true),
        eq(bins.isActive, true),
        gt(binStock.qtyMilli, 0),
        inArray(binStock.variantId, [...variantIds]),
      ),
    )
    .orderBy(asc(bins.sortOrder), asc(bins.code));
}

export function branchRef(database: DbOrTx, id: string) {
  return database
    .select({ id: branches.id, code: branches.code, name: branches.name })
    .from(branches)
    .where(eq(branches.id, id));
}

export function activeBranchIds(database: DbOrTx) {
  return database.select({ id: branches.id }).from(branches).where(eq(branches.isActive, true));
}

/** Open orders of the branch (not courier parcels), with who has them and their trip. */
export function openOrders(database: DbOrTx, branchId: string) {
  return database
    .select({
      order: orders,
      assigneeName: users.name,
      tripNumber: riderTrips.number,
    })
    .from(orders)
    .leftJoin(users, eq(users.id, orders.assignedTo))
    .leftJoin(riderTrips, eq(riderTrips.id, orders.tripId))
    .where(
      and(
        eq(orders.branchId, branchId),
        inArray(orders.status, ["placed", "confirmed", "picking", "packed"]),
        inArray(orders.fulfilment, ["delivery", "pickup"]),
      ),
    );
}

/** When each order last started picking. */
export async function pickingSince(
  database: DbOrTx,
  orderIds: readonly string[],
): Promise<Map<string, Date>> {
  if (orderIds.length === 0) return new Map();
  const rows = await database
    .selectDistinctOn([orderEvents.orderId], { orderId: orderEvents.orderId, at: orderEvents.at })
    .from(orderEvents)
    .where(and(inArray(orderEvents.orderId, [...orderIds]), eq(orderEvents.status, "picking")))
    .orderBy(orderEvents.orderId, desc(orderEvents.at));
  return new Map(rows.map((row) => [row.orderId, row.at]));
}

/** Records a late stage once; answers whether it is new. */
export async function insertBreach(
  tx: Tx,
  row: typeof orderSlaBreaches.$inferInsert,
): Promise<boolean> {
  const inserted = await tx
    .insert(orderSlaBreaches)
    .values(row)
    .onConflictDoNothing()
    .returning({ id: orderSlaBreaches.id });
  return inserted.length > 0;
}

/** Stages finished since a time, and how many of them had run late. */
export async function finishedSince(
  database: DbOrTx,
  branchId: string,
  since: Date,
): Promise<{ stage: DarkStoreStage; finished: number; late: number }[]> {
  const result = await database.execute<{
    stage: DarkStoreStage;
    finished: string;
    late: string;
  }>(sql`
    with done as (
      select distinct e.order_id, case e.status when 'picking' then 'accept' when 'packed' then 'pick'
        else 'handover' end as stage
      from order_events e join orders o on o.id = e.order_id
      where o.branch_id = ${branchId} and e.at >= ${since}
        and e.status in ('picking', 'packed', 'out_for_delivery')
    )
    select d.stage, count(*)::text as finished,
      count(b.id)::text as late
    from done d left join order_sla_breaches b on b.order_id = d.order_id and b.stage::text = d.stage
    group by d.stage`);
  return result.rows.map((row) => ({
    stage: row.stage,
    finished: Number(row.finished),
    late: Number(row.late),
  }));
}
