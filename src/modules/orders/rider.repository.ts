/** ONL-15 (D-172): riders' positions and their open stops. */
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { orders, riderLocations } from "../../db/schema";
import type { OrderRow } from "./orders.repository";

export type RiderLocationRow = typeof riderLocations.$inferSelect;

/** Orders given to the rider and not yet delivered (our own deliveries only). */
export function openStopsOf(database: DbOrTx, riderId: string): Promise<OrderRow[]> {
  return database
    .select()
    .from(orders)
    .where(
      and(
        eq(orders.assignedTo, riderId),
        eq(orders.fulfilment, "delivery"),
        inArray(orders.status, ["confirmed", "picking", "packed", "out_for_delivery"]),
      ),
    );
}

export async function insertLocation(
  tx: Tx,
  row: typeof riderLocations.$inferInsert,
): Promise<void> {
  await tx.insert(riderLocations).values(row);
}

export async function latestOf(
  database: DbOrTx,
  riderId: string,
): Promise<RiderLocationRow | undefined> {
  const [row] = await database
    .select()
    .from(riderLocations)
    .where(eq(riderLocations.riderId, riderId))
    .orderBy(desc(riderLocations.recordedAt))
    .limit(1);
  return row;
}

export async function setRoutePosition(tx: Tx, orderId: string, position: number): Promise<void> {
  await tx.update(orders).set({ routePosition: position }).where(eq(orders.id, orderId));
}

/** Deletes positions recorded before `before`; returns how many. */
export async function purgeBefore(tx: Tx, before: Date): Promise<number> {
  const deleted = await tx
    .delete(riderLocations)
    .where(lt(riderLocations.recordedAt, before))
    .returning({ id: riderLocations.id });
  return deleted.length;
}

/** Riders' latest positions, one per rider (for the tracking of several orders at once). */
export async function latestOfRiders(
  database: DbOrTx,
  riderIds: readonly string[],
): Promise<Map<string, RiderLocationRow>> {
  if (riderIds.length === 0) return new Map();
  const result = await database.execute<{
    id: string;
    rider_id: string;
    branch_id: string;
    lat_e6: number;
    lng_e6: number;
    accuracy_m: number | null;
    recorded_at: Date;
  }>(sql`
    select distinct on (rider_id) id, rider_id, branch_id, lat_e6, lng_e6, accuracy_m, recorded_at
    from rider_locations
    where rider_id in (${sql.join(
      riderIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})
    order by rider_id, recorded_at desc`);
  return new Map(
    result.rows.map((row) => [
      row.rider_id,
      {
        id: row.id,
        riderId: row.rider_id,
        branchId: row.branch_id,
        latE6: row.lat_e6,
        lngE6: row.lng_e6,
        accuracyM: row.accuracy_m,
        recordedAt: new Date(row.recorded_at),
      },
    ]),
  );
}
