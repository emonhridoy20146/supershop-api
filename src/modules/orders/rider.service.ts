/**
 * The rider's day (ONL-15, D-172): their stops in route order with directions, their position
 * shared with customers while orders are out, and the nightly clean-up of old positions.
 */
import {
  BUSINESS_RULES,
  distanceMetres,
  maskPhone,
  geoPointSchema,
  paisa,
  subtractPaisa,
  type GeoPoint,
  type RiderLocationDto,
  type RiderRouteDto,
  type RiderStopDto,
} from "@supershop/shared";
import { db } from "../../db/client";
import { ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { findUser } from "../auth/auth.repository";
import { systemContext, type AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { isBranchVisible } from "../inventory/scope";
import { findBranches } from "../org/branches.repository";
import { getSetting } from "../org/settings.service";
import * as ordersRepository from "./orders.repository";
import type { OrderRow } from "./orders.repository";
import * as repository from "./rider.repository";
import type { RiderLocationRow } from "./rider.repository";

const MICRO = 1_000_000;
const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;
const DIRECTIONS_URL = "https://www.google.com/maps/dir/?api=1&travelmode=driving&destination=";

const seesPhone = (context: AuthedContext) =>
  context.actor.isOwner ||
  context.actor.permissions.has("order.manage") ||
  context.actor.permissions.has("order.create");

const toMicro = (degrees: number) => Math.round(degrees * MICRO);

function locationDto(row: RiderLocationRow): RiderLocationDto {
  return {
    lat: row.latE6 / MICRO,
    lng: row.lngE6 / MICRO,
    accuracyM: row.accuracyM,
    at: row.recordedAt.toISOString(),
  };
}

/** The pin of an order's address, when it has a valid one. */
export function pinOf(order: Pick<OrderRow, "address">): GeoPoint | null {
  const parsed = geoPointSchema.safeParse(
    (order.address as { location?: unknown } | null)?.location,
  );
  return parsed.success ? parsed.data : null;
}

function addressLine(order: OrderRow): string {
  const address = (order.address ?? {}) as Record<string, unknown>;
  return ["line", "area", "upazila", "district", "postcode"]
    .map((key) => address[key])
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(", ");
}

const navigationUrl = (order: OrderRow, pin: GeoPoint | null) =>
  `${DIRECTIONS_URL}${encodeURIComponent(pin ? `${pin.lat},${pin.lng}` : addressLine(order))}`;

export async function codDueOf(order: OrderRow): Promise<number> {
  if (!order.saleId) return 0;
  const due = await ordersRepository.codDueOf(db, order);
  const reduced = await ordersRepository.codReducedOf(db, order.saleId);
  return Math.max(0, Number(subtractPaisa(paisa(due), paisa(reduced))));
}

/** Nearest pinned stop next, from the shop; stops without a pin follow by slot and time. */
function suggestedOrder(stops: readonly OrderRow[], start: GeoPoint | null): OrderRow[] {
  const pinned = stops.filter((stop) => pinOf(stop));
  const unpinned = stops
    .filter((stop) => !pinOf(stop))
    .sort((a, b) =>
      `${a.slotDate ?? ""}${a.placedAt.toISOString()}`.localeCompare(
        `${b.slotDate ?? ""}${b.placedAt.toISOString()}`,
      ),
    );
  const ordered: OrderRow[] = [];
  let here = start;
  const left = [...pinned];
  while (left.length > 0) {
    const from = here;
    const index = from
      ? left.reduce((best, stop, at) => {
          const bestStop = left[best];
          const distance = distanceMetres(from, pinOf(stop) ?? from);
          return bestStop && distance < distanceMetres(from, pinOf(bestStop) ?? from) ? at : best;
        }, 0)
      : 0;
    const [next] = left.splice(index, 1);
    if (!next) break;
    ordered.push(next);
    here = pinOf(next);
  }
  return [...ordered, ...unpinned];
}

/** The rider's open stops, in their own order when they set one, else a suggested one. */
export async function myRoute(context: AuthedContext, branchId?: string): Promise<RiderRouteDto> {
  const all = await repository.openStopsOf(db, context.actor.id);
  const stops = all.filter(
    (order) =>
      isBranchVisible(context, order.branchId) && (!branchId || order.branchId === branchId),
  );
  const homeId = branchId ?? stops[0]?.branchId ?? null;
  const [branch] = homeId ? await findBranches(db, [homeId]) : [];
  const start = branch?.location ?? null;
  const riderSet = stops.length > 0 && stops.every((stop) => stop.routePosition !== null);
  const ordered = riderSet
    ? [...stops].sort((a, b) => (a.routePosition ?? 0) - (b.routePosition ?? 0))
    : suggestedOrder(stops, start);
  // ONL-29 (D-210): the rider calls through the shop's number.
  const masked =
    homeId !== null &&
    (await getSetting("online.maskCustomerPhone", homeId)) &&
    !seesPhone(context);
  const result: RiderStopDto[] = [];
  let previous = start;
  let total: number | null = 0;
  for (const [index, order] of ordered.entries()) {
    const pin = pinOf(order);
    const legM = previous && pin ? distanceMetres(previous, pin) : null;
    total = total !== null && legM !== null ? total + legM : null;
    previous = pin;
    result.push({
      position: index + 1,
      order: {
        id: order.id,
        number: order.number,
        status: order.status,
        contactName: order.contactName,
        contactPhone: masked ? maskPhone(order.contactPhone) : order.contactPhone,
        phoneMasked: masked,
        address: order.address,
        slotDate: order.slotDate,
        slot: null,
        etaAt: order.etaAt?.toISOString() ?? null,
        codDuePaisa: await codDueOf(order),
        totalPaisa: order.totalPaisa,
      },
      location: pin,
      legM,
      navigationUrl: navigationUrl(order, pin),
    });
  }
  const settingsBranch = homeId ?? undefined;
  return {
    branch: branch
      ? { id: branch.id, code: branch.code, name: branch.name, location: start }
      : { id: "", code: "", name: "", location: null },
    ordering: riderSet ? "rider" : "suggested",
    stops: result,
    totalM: result.length > 0 ? total : null,
    proof: await getSetting("online.deliveryProof", settingsBranch),
    shareLocation: await getSetting("online.riderLocationSharing", settingsBranch),
  };
}

/** The rider puts their open stops in their own order (all of them, each once). */
export async function setRoute(
  context: AuthedContext,
  orderIds: readonly string[],
): Promise<RiderRouteDto> {
  await db.transaction(async (tx) => {
    const open = await repository.openStopsOf(tx, context.actor.id);
    const mine = new Set(open.map((order) => order.id));
    if (orderIds.length !== mine.size || orderIds.some((id) => !mine.has(id))) {
      throw ruleError(
        BUSINESS_RULES.RIDER_ROUTE_INVALID,
        "List each of your open deliveries once",
        { open: [...mine] },
      );
    }
    for (const [index, orderId] of orderIds.entries()) {
      await repository.setRoutePosition(tx, orderId, index + 1);
    }
    await audit.record(tx, context, {
      action: "order.route_set",
      entityType: "user",
      entityId: context.actor.id,
      branchId: open[0]?.branchId ?? null,
      after: { orderIds },
    });
  });
  return myRoute(context);
}

/**
 * Records the rider's position — only while they have orders out (no tracking off duty).
 * Answers whether it was kept.
 */
export async function recordLocation(
  context: AuthedContext,
  body: { lat: number; lng: number; accuracyM?: number | undefined },
  now = new Date(),
): Promise<{ stored: boolean }> {
  const out = await ordersRepository.outWithRider(db, context.actor.id);
  const [first] = out.filter((order) => order.fulfilment === "delivery");
  if (!first) return { stored: false };
  await db.transaction((tx) =>
    repository.insertLocation(tx, {
      id: newId(),
      riderId: context.actor.id,
      branchId: first.branchId,
      latE6: toMicro(body.lat),
      lngE6: toMicro(body.lng),
      accuracyM: body.accuracyM ?? null,
      recordedAt: now,
    }),
  );
  return { stored: true };
}

/**
 * Where the customer may see the rider: our delivery out with an assigned rider, sharing on
 * for the branch, and a position no older than the stale limit. Else null.
 */
export async function shownLocation(
  order: OrderRow,
  now = new Date(),
): Promise<RiderLocationDto | null> {
  if (order.status !== "out_for_delivery" || order.fulfilment !== "delivery") return null;
  if (!order.assignedTo) return null;
  if (!(await getSetting("online.riderLocationSharing", order.branchId))) return null;
  const latest = await repository.latestOf(db, order.assignedTo);
  if (!latest) return null;
  const staleMinutes = await getSetting("online.riderLocationStaleMinutes");
  const fresh = now.getTime() - latest.recordedAt.getTime() <= staleMinutes * MS_PER_MINUTE;
  return fresh ? locationDto(latest) : null;
}

/** Customers see the rider's first name only. */
const firstName = (name: string) => name.trim().split(" ")[0] ?? name;

/** The rider as the customer sees them: while our delivery is out, first name and position. */
export async function riderForCustomer(
  order: OrderRow,
  now = new Date(),
): Promise<{ name: string; location: RiderLocationDto | null } | null> {
  if (order.status !== "out_for_delivery" || order.fulfilment !== "delivery") return null;
  const rider = order.assignedTo ? await findUser(db, order.assignedTo) : undefined;
  return rider ? { name: firstName(rider.name), location: await shownLocation(order, now) } : null;
}

/** For staff: the rider's latest position while the order is out, however old. */
export async function lastKnownLocation(order: OrderRow): Promise<RiderLocationDto | null> {
  if (order.status !== "out_for_delivery" || !order.assignedTo) return null;
  const latest = await repository.latestOf(db, order.assignedTo);
  return latest ? locationDto(latest) : null;
}

/** The nightly job: positions past the retention period are deleted (personal data). */
export async function purgeOldLocations(now = new Date()): Promise<{ deleted: number }> {
  const days = await getSetting("online.riderLocationRetentionDays");
  const deleted = await db.transaction(async (tx) => {
    const count = await repository.purgeBefore(tx, new Date(now.getTime() - days * MS_PER_DAY));
    if (count > 0) {
      await audit.record(tx, systemContext(`job-rider-location-purge-${newId()}`), {
        action: "rider_location.purged",
        entityType: "rider_location",
        entityId: null,
        branchId: null,
        after: { deleted: count, olderThanDays: days },
      });
    }
    return count;
  });
  return { deleted };
}
