/**
 * ONL-28 (D-209): rider trips. The dispatcher puts several delivery orders of a branch on one
 * rider's trip; the stops are put in an optimised order from the shop (shared
 * `optimiseStopOrder`) and become the rider's route. Handing the trip over needs every bag
 * scanned — none left behind, none extra — and sends all its orders out at once, each through
 * the same checks as a single dispatch (cash limit, cool-box check, door code). The trip ends
 * with its last open order (`trip-close.ts`).
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  addPaisa,
  businessDateOf,
  distanceMetres,
  optimiseStopOrder,
  paisa,
  routeMetres,
  type GeoPoint,
  type RiderTripDto,
  type RiderTripStopDto,
  type RiderTripSuggestionDto,
  type createRiderTripBodySchema,
  type riderTripListQuerySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { z } from "zod";
import { db, type Tx } from "../../db/client";
import { orders as ordersTable, riderTrips } from "../../db/schema";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, isBranchVisible } from "../inventory/scope";
import { issueNumber } from "../org/number-series.service";
import { findBranches } from "../org/branches.repository";
import { getSetting } from "../org/settings.service";
import { listBranchScope } from "../purchasing/common";
import type { OrderRow } from "./orders.repository";
import { assertRider, dispatchLocked, tellDispatched, type Dispatched } from "./orders.service";
import { codDueOf, pinOf } from "./rider.service";
import * as tripClose from "./trip-close";
import * as repository from "./trips.repository";
import type { TripListed, TripRow } from "./trips.repository";

const DIRECTIONS_URL = "https://www.google.com/maps/dir/?api=1&travelmode=driving";
const PLANNABLE: ReadonlySet<string> = new Set(["confirmed", "picking", "packed"]);
/** Google Maps takes at most this many stops between origin and destination. */
const MAX_WAYPOINTS = 9;
/** A rider has only a few live trips; more would be a mistake to look into. */
const MINE_LIMIT = 20;

const at = (point: GeoPoint) => `${point.lat},${point.lng}`;

function navigationUrl(start: GeoPoint | null, pins: readonly GeoPoint[]): string | null {
  const last = pins.at(-1);
  if (!last) return null;
  const between = pins.slice(0, -1).slice(0, MAX_WAYPOINTS);
  return [
    DIRECTIONS_URL,
    start ? `&origin=${encodeURIComponent(at(start))}` : "",
    `&destination=${encodeURIComponent(at(last))}`,
    between.length > 0 ? `&waypoints=${encodeURIComponent(between.map(at).join("|"))}` : "",
  ].join("");
}

async function branchStart(branchId: string): Promise<GeoPoint | null> {
  const [branch] = await findBranches(db, [branchId]);
  return branch?.location ?? null;
}

async function toDto(row: TripListed): Promise<RiderTripDto> {
  const { trip } = row;
  const start = await branchStart(trip.branchId);
  const orders = await repository.ordersOf(db, trip.id);
  const dues = await orders.reduce<Promise<number[]>>(async (prev, order) => {
    const done = await prev;
    return [...done, await codDueOf(order)];
  }, Promise.resolve([]));
  const pins = orders.map(pinOf);
  const stops = orders.map((order, index): RiderTripStopDto => {
    const pin = pins[index] ?? null;
    const previous = index === 0 ? start : (pins[index - 1] ?? null);
    return {
      position: index + 1,
      order: {
        id: order.id,
        number: order.number,
        status: order.status,
        contactName: order.contactName,
        address: order.address,
        bay: order.handoverBay,
        codDuePaisa: dues[index] ?? 0,
        totalPaisa: order.totalPaisa,
      },
      location: pin,
      legM: previous && pin ? distanceMetres(previous, pin) : null,
    };
  });
  const pinned = pins.filter((pin): pin is GeoPoint => pin !== null);
  return {
    id: trip.id,
    number: trip.number,
    branch: { id: trip.branchId, code: row.branchCode, name: row.branchName },
    rider: { id: trip.riderId, name: row.riderName },
    status: trip.status,
    stops,
    totalM: pinned.length > 0 ? routeMetres(start, pinned) : null,
    codDuePaisa: addPaisa(...dues.map((due) => paisa(due))),
    navigationUrl: navigationUrl(start, pinned),
    createdAt: trip.createdAt.toISOString(),
    createdBy: { id: trip.createdBy, name: row.creatorName },
    handedOverAt: trip.handedOverAt?.toISOString() ?? null,
    handedOverBy:
      trip.handedOverBy && row.handedByName
        ? { id: trip.handedOverBy, name: row.handedByName }
        : null,
    completedAt: trip.completedAt?.toISOString() ?? null,
    cancelledAt: trip.cancelledAt?.toISOString() ?? null,
    cancelReason: trip.cancelReason,
  };
}

async function visible(context: AuthedContext, id: string): Promise<TripListed> {
  const row = await repository.findListed(db, id);
  const own = row?.trip.riderId === context.actor.id;
  if (!row || (!isBranchVisible(context, row.trip.branchId) && !own)) throw notFound("Rider trip");
  return row;
}

export async function get(context: AuthedContext, id: string): Promise<RiderTripDto> {
  return toDto(await visible(context, id));
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof riderTripListQuerySchema>,
): Promise<{ rows: RiderTripDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const scope = listBranchScope(context, query.branchId);
  const where = and(
    scope === "all" ? undefined : inArray(riderTrips.branchId, scope),
    query.riderId ? eq(riderTrips.riderId, query.riderId) : undefined,
    query.status ? eq(riderTrips.status, query.status) : undefined,
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const { rows, total } = await repository.list(
    db,
    where,
    by(riderTrips.createdAt),
    pageWindow(query),
  );
  return {
    rows: await rows.reduce<Promise<RiderTripDto[]>>(async (prev, row) => {
      const done = await prev;
      return [...done, await toDto(row)];
    }, Promise.resolve([])),
    total,
  };
}

/** The rider's own live trips (planned and out), newest first. */
export async function mine(context: AuthedContext): Promise<RiderTripDto[]> {
  const { rows } = await repository.list(
    db,
    and(
      eq(riderTrips.riderId, context.actor.id),
      inArray(riderTrips.status, [...repository.LIVE_TRIP_STATUSES]),
    ),
    desc(riderTrips.createdAt),
    { limit: MINE_LIMIT, offset: 0 },
  );
  return rows.reduce<Promise<RiderTripDto[]>>(async (prev, row) => {
    const done = await prev;
    return [...done, await toDto(row)];
  }, Promise.resolve([]));
}

/** Puts the orders in an optimised stop order; answers the planned metres. */
async function sequence(
  tx: Tx,
  branchId: string,
  orders: readonly OrderRow[],
): Promise<number | null> {
  const start = await branchStart(branchId);
  const pins = orders.map(pinOf);
  const visiting = optimiseStopOrder(start, pins);
  await visiting.reduce<Promise<void>>(async (prev, index, position) => {
    await prev;
    const order = orders[index];
    if (order) await setOrder(tx, order.id, { routePosition: position + 1 });
  }, Promise.resolve());
  const ordered = visiting.map((index) => pins[index] ?? null);
  return ordered.some((pin) => pin !== null) ? routeMetres(start, ordered) : null;
}

async function setOrder(
  tx: Tx,
  orderId: string,
  values: Partial<typeof ordersTable.$inferInsert>,
): Promise<void> {
  await tx
    .update(ordersTable)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(ordersTable.id, orderId));
}

function sameTrip(trip: TripRow, body: z.output<typeof createRiderTripBodySchema>) {
  return trip.branchId === body.branchId && trip.riderId === body.riderId;
}

function tripProblem(order: OrderRow, branchId: string, liveTrip: boolean): string | null {
  if (order.branchId !== branchId) return "is for another branch";
  if (order.fulfilment !== "delivery") return "is not a home delivery";
  if (!PLANNABLE.has(order.status)) return `is ${order.status.replaceAll("_", " ")}`;
  if (liveTrip) return "is on another trip";
  return null;
}

export async function create(
  context: AuthedContext,
  body: z.output<typeof createRiderTripBodySchema>,
): Promise<{ trip: RiderTripDto; created: boolean }> {
  assertBranchInScope(context, body.branchId);
  const existing = await repository.findTrip(db, body.id);
  if (existing) {
    if (!sameTrip(existing, body)) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "This id was used for another trip");
    }
    return { trip: await get(context, body.id), created: false };
  }
  const maxStops = await getSetting("online.tripMaxStops", body.branchId);
  if (body.orderIds.length > maxStops) {
    throw ruleError(
      BUSINESS_RULES.RIDER_TRIP_INVALID,
      `A trip carries at most ${maxStops} orders`,
      {
        maxStops,
      },
    );
  }
  await db.transaction(async (tx) => {
    const orders = await repository.lockOrders(tx, body.orderIds);
    const problems = await orders.reduce<Promise<string[]>>(async (prev, order) => {
      const found = await prev;
      const live = order.tripId !== null && (await tripClose.isLive(tx, order.tripId));
      const problem = tripProblem(order, body.branchId, live);
      return problem ? [...found, `Order ${order.number} ${problem}`] : found;
    }, Promise.resolve([]));
    if (orders.length !== body.orderIds.length) problems.push("An order was not found");
    if (problems.length > 0) {
      throw ruleError(BUSINESS_RULES.RIDER_TRIP_INVALID, problems.join("; "), { problems });
    }
    await assertRider(tx, body.riderId, body.branchId);
    const number = await issueNumber(tx, {
      branchId: body.branchId,
      docType: "rider_trip",
      businessDate: businessDateOf(new Date()),
    });
    await repository.insertTrip(tx, {
      id: body.id,
      number,
      branchId: body.branchId,
      riderId: body.riderId,
      createdBy: context.actor.id,
    });
    await orders.reduce<Promise<void>>(async (prev, order) => {
      await prev;
      await setOrder(tx, order.id, { tripId: body.id, assignedTo: body.riderId });
    }, Promise.resolve());
    const plannedM = await sequence(tx, body.branchId, orders);
    await repository.updateTrip(tx, body.id, { plannedM });
    await audit.record(tx, context, {
      action: "rider_trip.created",
      entityType: "rider_trip",
      entityId: body.id,
      branchId: body.branchId,
      after: {
        number,
        riderId: body.riderId,
        orders: orders.map((order) => order.number),
        reassigned: orders
          .filter((order) => order.assignedTo !== null && order.assignedTo !== body.riderId)
          .map((order) => order.number),
        plannedM,
      },
    });
  });
  return { trip: await get(context, body.id), created: true };
}

async function lockPlanned(tx: Tx, context: AuthedContext, id: string): Promise<TripRow> {
  const trip = await repository.lockTrip(tx, id);
  if (!trip || !isBranchVisible(context, trip.branchId)) throw notFound("Rider trip");
  if (trip.status !== "planned") {
    throw conflictError(CONFLICT_REASONS.INVALID_STATE, "Only a planned trip can be changed", {
      status: trip.status,
    });
  }
  return trip;
}

const STILL_OPEN: ReadonlySet<string> = new Set([...PLANNABLE, "out_for_delivery"]);

/** Puts the stops back in the optimised order (after the rider changed it, or pins moved). */
export async function optimise(context: AuthedContext, id: string): Promise<RiderTripDto> {
  await db.transaction(async (tx) => {
    const trip = await lockPlanned(tx, context, id);
    const orders = (await repository.ordersOf(tx, id)).filter((order) =>
      STILL_OPEN.has(order.status),
    );
    const plannedM = await sequence(tx, trip.branchId, orders);
    await repository.updateTrip(tx, id, { plannedM });
    await audit.record(tx, context, {
      action: "rider_trip.optimised",
      entityType: "rider_trip",
      entityId: id,
      branchId: trip.branchId,
      before: { plannedM: trip.plannedM },
      after: { plannedM, number: trip.number },
    });
  });
  return get(context, id);
}

/**
 * The rider takes the trip: the bags scanned must be exactly the trip's open orders, all packed.
 * Every order goes out in the same transaction.
 */
export async function handover(
  context: AuthedContext,
  id: string,
  scanned: readonly string[],
): Promise<RiderTripDto> {
  const sent = await db.transaction(async (tx) => {
    const trip = await lockPlanned(tx, context, id);
    const all = await repository.ordersOf(tx, id);
    const orders = await repository.lockOrders(
      tx,
      all.filter((order) => STILL_OPEN.has(order.status)).map((order) => order.id),
    );
    if (orders.length === 0) {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "The trip has no open orders left");
    }
    const codes = new Set(scanned.map((code) => code.toUpperCase()));
    const matches = (order: OrderRow) =>
      codes.has(order.number.toUpperCase()) || codes.has(order.id.toUpperCase());
    const missing = orders.filter((order) => !matches(order)).map((order) => order.number);
    const known = new Set(
      orders.flatMap((order) => [order.number.toUpperCase(), order.id.toUpperCase()]),
    );
    const unknown = [...codes].filter((code) => !known.has(code));
    if (missing.length > 0 || unknown.length > 0) {
      throw ruleError(
        BUSINESS_RULES.RIDER_TRIP_SCAN_MISMATCH,
        missing.length > 0
          ? `Scan every bag of the trip: ${missing.join(", ")} not scanned`
          : `Not on this trip: ${unknown.join(", ")}`,
        { missing, unknown },
      );
    }
    const unpacked = orders.filter((order) => order.status !== "packed");
    if (unpacked.length > 0) {
      throw ruleError(
        BUSINESS_RULES.RIDER_TRIP_INVALID,
        `Pack every order first: ${unpacked.map((order) => order.number).join(", ")}`,
        { notPacked: unpacked.map((order) => order.number) },
      );
    }
    const visiting = [...orders].sort((a, b) => (a.routePosition ?? 0) - (b.routePosition ?? 0));
    const dispatched = await visiting.reduce<Promise<Dispatched[]>>(async (prev, order) => {
      const done = await prev;
      return [...done, await dispatchLocked(tx, context, order)];
    }, Promise.resolve([]));
    const now = new Date();
    await repository.updateTrip(tx, id, {
      status: "out",
      handedOverAt: now,
      handedOverBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "rider_trip.handed_over",
      entityType: "rider_trip",
      entityId: id,
      branchId: trip.branchId,
      before: { status: "planned" },
      after: { status: "out", number: trip.number, orders: visiting.map((order) => order.number) },
    });
    return dispatched;
  });
  await sent.reduce<Promise<void>>(async (prev, one) => {
    await prev;
    await tellDispatched(one);
  }, Promise.resolve());
  return get(context, id);
}

/** A planned trip is called off; its orders stay with the rider, off any trip. */
export async function cancel(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<RiderTripDto> {
  await db.transaction(async (tx) => {
    const trip = await lockPlanned(tx, context, id);
    const orders = await repository.ordersOf(tx, id);
    await orders.reduce<Promise<void>>(async (prev, order) => {
      await prev;
      await setOrder(tx, order.id, { tripId: null, routePosition: null });
    }, Promise.resolve());
    await repository.updateTrip(tx, id, {
      status: "cancelled",
      cancelledAt: new Date(),
      cancelReason: reason,
    });
    await audit.record(tx, context, {
      action: "rider_trip.cancelled",
      entityType: "rider_trip",
      entityId: id,
      branchId: trip.branchId,
      before: { status: "planned" },
      after: { status: "cancelled", number: trip.number },
      reason,
    });
  });
  return get(context, id);
}

/** Packed delivery orders not on a trip, by zone and slot, cut into trips in stop order. */
export async function suggestions(
  context: AuthedContext,
  branchId: string,
): Promise<RiderTripSuggestionDto> {
  assertBranchInScope(context, branchId);
  const maxStops = await getSetting("online.tripMaxStops", branchId);
  const start = await branchStart(branchId);
  const rows = await repository.untripped(db, branchId);
  const groups = rows.reduce<Map<string, typeof rows>>((byKey, row) => {
    const key = `${row.order.zoneId ?? ""}|${row.order.slotDate ?? ""}|${row.order.slotId ?? ""}`;
    byKey.set(key, [...(byKey.get(key) ?? []), row]);
    return byKey;
  }, new Map());
  const batches = [...groups.values()].flatMap((group) => {
    const pins = group.map((row) => pinOf(row.order));
    const ordered = optimiseStopOrder(start, pins).flatMap((index) => {
      const row = group[index];
      return row ? [row] : [];
    });
    const chunks = Array.from({ length: Math.ceil(ordered.length / maxStops) }, (_, chunk) =>
      ordered.slice(chunk * maxStops, (chunk + 1) * maxStops),
    );
    return chunks.map((chunk) => {
      const [first] = chunk;
      const chunkPins = chunk.map((row) => pinOf(row.order));
      return {
        zone:
          first?.order.zoneId && first.zoneName
            ? { id: first.order.zoneId, name: first.zoneName }
            : null,
        slotDate: first?.order.slotDate ?? null,
        orderIds: chunk.map((row) => row.order.id),
        totalM: chunkPins.some((pin) => pin !== null) ? routeMetres(start, chunkPins) : null,
      };
    });
  });
  return { maxStops, batches };
}
