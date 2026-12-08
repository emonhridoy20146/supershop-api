/**
 * ONL-28 (D-209): a trip ends with its last open order — completed once out, or cancelled when
 * every order of a planned trip was cancelled. Called inside the order's own transaction.
 */
import { OPEN_ORDER_STATUSES, type OrderStatus } from "@supershop/shared";
import type { Tx } from "../../db/client";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as repository from "./trips.repository";

const OPEN: ReadonlySet<OrderStatus> = new Set(OPEN_ORDER_STATUSES);

export async function isLive(tx: Tx, tripId: string): Promise<boolean> {
  const trip = await repository.findTrip(tx, tripId);
  return trip !== undefined && repository.LIVE_TRIP_STATUSES.includes(trip.status);
}

export async function closeIfDone(tx: Tx, context: AuthedContext, tripId: string): Promise<void> {
  const trip = await repository.lockTrip(tx, tripId);
  if (!trip || !repository.LIVE_TRIP_STATUSES.includes(trip.status)) return;
  const stops = await repository.ordersOf(tx, tripId);
  if (stops.some((order) => OPEN.has(order.status))) return;
  const now = new Date();
  const completed = trip.status === "out";
  await repository.updateTrip(
    tx,
    trip.id,
    completed
      ? { status: "completed", completedAt: now }
      : { status: "cancelled", cancelledAt: now, cancelReason: "All its orders were cancelled" },
  );
  await audit.record(tx, context, {
    action: completed ? "rider_trip.completed" : "rider_trip.cancelled",
    entityType: "rider_trip",
    entityId: trip.id,
    branchId: trip.branchId,
    before: { status: trip.status },
    after: { status: completed ? "completed" : "cancelled", number: trip.number },
  });
}
