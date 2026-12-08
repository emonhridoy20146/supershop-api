/** ONL-28 (D-209): queries for rider trips. */
import type { RiderTripStatus } from "@supershop/shared";
import { and, asc, count, eq, inArray, isNull, or, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbOrTx, Tx } from "../../db/client";
import { branches, deliveryZones, orders, riderTrips, users } from "../../db/schema";
import type { OrderRow } from "./orders.repository";

export type TripRow = typeof riderTrips.$inferSelect;

/** A trip still in play: its orders cannot be given to another rider or trip. */
export const LIVE_TRIP_STATUSES: readonly RiderTripStatus[] = ["planned", "out"];

const rider = alias(users, "trip_rider");
const creator = alias(users, "trip_creator");
const handedBy = alias(users, "trip_handed_by");

export async function findTrip(database: DbOrTx, id: string): Promise<TripRow | undefined> {
  const [row] = await database.select().from(riderTrips).where(eq(riderTrips.id, id));
  return row;
}

export async function lockTrip(tx: Tx, id: string): Promise<TripRow | undefined> {
  const [row] = await tx.select().from(riderTrips).where(eq(riderTrips.id, id)).for("update");
  return row;
}

export async function insertTrip(tx: Tx, row: typeof riderTrips.$inferInsert): Promise<void> {
  await tx.insert(riderTrips).values(row);
}

export async function updateTrip(
  tx: Tx,
  id: string,
  set: Partial<typeof riderTrips.$inferInsert>,
): Promise<void> {
  await tx
    .update(riderTrips)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(riderTrips.id, id));
}

/** The trip's orders in stop order. */
export function ordersOf(database: DbOrTx, tripId: string): Promise<OrderRow[]> {
  return database
    .select()
    .from(orders)
    .where(eq(orders.tripId, tripId))
    .orderBy(asc(orders.routePosition), asc(orders.placedAt));
}

export async function lockOrders(tx: Tx, ids: readonly string[]): Promise<OrderRow[]> {
  if (ids.length === 0) return [];
  return tx
    .select()
    .from(orders)
    .where(inArray(orders.id, [...ids]))
    .orderBy(asc(orders.id))
    .for("update");
}

function listed(database: DbOrTx) {
  return database
    .select({
      trip: riderTrips,
      branchCode: branches.code,
      branchName: branches.name,
      riderName: rider.name,
      creatorName: creator.name,
      handedByName: handedBy.name,
    })
    .from(riderTrips)
    .innerJoin(branches, eq(branches.id, riderTrips.branchId))
    .innerJoin(rider, eq(rider.id, riderTrips.riderId))
    .innerJoin(creator, eq(creator.id, riderTrips.createdBy))
    .leftJoin(handedBy, eq(handedBy.id, riderTrips.handedOverBy));
}

export type TripListed = NonNullable<Awaited<ReturnType<typeof findListed>>>;

export async function findListed(database: DbOrTx, id: string) {
  const [row] = await listed(database).where(eq(riderTrips.id, id));
  return row;
}

export async function list(
  database: DbOrTx,
  where: SQL | undefined,
  order: SQL,
  window: { readonly limit: number; readonly offset: number },
) {
  const rows = await listed(database)
    .where(where)
    .orderBy(order)
    .limit(window.limit)
    .offset(window.offset);
  const [total] = await database.select({ n: count() }).from(riderTrips).where(where);
  return { rows, total: total?.n ?? 0 };
}

/** Packed delivery orders of the branch on no live trip, with their zone's name. */
export function untripped(database: DbOrTx, branchId: string) {
  return database
    .select({ order: orders, zoneName: deliveryZones.name })
    .from(orders)
    .leftJoin(riderTrips, eq(riderTrips.id, orders.tripId))
    .leftJoin(deliveryZones, eq(deliveryZones.id, orders.zoneId))
    .where(
      and(
        eq(orders.branchId, branchId),
        eq(orders.fulfilment, "delivery"),
        eq(orders.status, "packed"),
        or(isNull(orders.tripId), inArray(riderTrips.status, ["completed", "cancelled"])),
      ),
    )
    .orderBy(asc(orders.slotDate), asc(orders.placedAt));
}
