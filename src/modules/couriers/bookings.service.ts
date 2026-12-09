/**
 * Courier bookings (task 7.9, INT-03, ONL-18, D-171). A packed courier order is booked with one
 * of the branch's couriers: the booking row is written first, the courier is called after
 * commit, and its answer (consignment and tracking code, or the refusal) is written back. The
 * courier's word moves the order: picked up → out for delivery, delivered → delivered (its cash
 * waits for the courier's remittance), returned → staff are told to receive it and take it back.
 * The tracking job asks about every parcel still out; courier webhooks only prompt that question.
 */
import {
  courierBlockReasons,
  BUSINESS_RULES,
  CONFLICT_REASONS,
  COURIER_BOOKING_STATUS_LABELS,
  COURIER_FINAL_STATUSES,
  COURIER_PROVIDER_LABELS,
  formatBDT,
  paisa,
  subtractPaisa,
  type CourierBookingDto,
  type CourierBookingStatus,
  type CourierProvider,
  type courierBookingListQuerySchema,
  type createCourierBookingBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, gte, inArray, isNull, lt, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { courierBookings } from "../../db/schema";
import { conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { logger } from "../../lib/logger";
import { pageWindow } from "../../lib/pagination";
import { systemContext, type AuthedContext, type RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, isBranchVisible } from "../inventory/scope";
import { courierOf, configuredCouriers, type ParcelState } from "../integrations/couriers";
import { notify } from "../notifications/notify";
import * as ordersRepository from "../orders/orders.repository";
import type { OrderRow } from "../orders/orders.repository";
import { courierFactsOf } from "../catalog/courier-safe";
import { getSetting } from "../org/settings.service";
import { sendServiceUpdate } from "../messaging/messaging.service";
import * as repository from "./couriers.repository";
import * as locations from "./locations.service";
import * as branchesRepository from "../org/branches.repository";
import type { BookingRow } from "./couriers.repository";

const PAISA_PER_TAKA = 100;
const ERROR_MAX = 300;
const TRACK_BATCH = 100;
const MS_PER_MINUTE = 60_000;
/** A parcel is asked about at most this often by the tracking job. */
const TRACK_EVERY_MINUTES = 30;

/** Couriers a branch ships with: chosen in its settings and set up on this server. */
export async function couriersOf(branchId: string, database: DbOrTx = db) {
  const chosen = await getSetting("online.couriers", branchId, database);
  const ready = new Set(configuredCouriers());
  return chosen.filter((courier) => ready.has(courier));
}

function addressOf(order: OrderRow) {
  const address = (order.address ?? {}) as Record<string, unknown>;
  const part = (key: string) =>
    typeof address[key] === "string" ? (address[key] as string) : null;
  const line = [
    part("line"),
    part("landmark"),
    part("area"),
    part("upazila"),
    part("district"),
    part("postcode"),
  ]
    .filter(Boolean)
    .join(", ");
  return {
    address: line,
    area: part("area"),
    upazila: part("upazila"),
    district: part("district"),
    postcode: part("postcode"),
  };
}

type Listed = Awaited<ReturnType<typeof repository.listBookings>>["rows"][number];

function dto(row: Listed): CourierBookingDto {
  const { booking } = row;
  const courier = courierOf(booking.courier);
  const recipient = addressOf({ address: row.address } as OrderRow);
  return {
    id: booking.id,
    order: { id: booking.orderId, number: row.orderNumber },
    branch: { id: booking.branchId, code: row.branchCode, name: row.branchName },
    courier: booking.courier,
    status: booking.status,
    consignmentId: booking.consignmentId,
    trackingCode: booking.trackingCode,
    trackingUrl: booking.trackingCode && courier ? courier.trackingUrl(booking.trackingCode) : null,
    codPaisa: booking.codPaisa,
    collectedPaisa: booking.collectedPaisa,
    chargePaisa: booking.chargePaisa,
    weightGrams: booking.weightGrams,
    instructions: booking.instructions,
    recipient: {
      name: row.contactName,
      phone: row.contactPhone,
      address: recipient.address,
      district: recipient.district,
    },
    error: booking.error,
    riskCheck: row.riskCheck ? locations.riskCheckOf(row.riskCheck) : null,
    riskAcceptedBy: booking.riskAcceptedBy
      ? { id: booking.riskAcceptedBy, name: row.riskAcceptedByName ?? "" }
      : null,
    remittanceId: booking.remittanceId,
    events: booking.events,
    bookedBy: booking.bookedBy ? { id: booking.bookedBy, name: row.bookedByName ?? "" } : null,
    createdAt: booking.createdAt.toISOString(),
    bookedAt: booking.bookedAt?.toISOString() ?? null,
    deliveredAt: booking.deliveredAt?.toISOString() ?? null,
    returnedAt: booking.returnedAt?.toISOString() ?? null,
    cancelledAt: booking.cancelledAt?.toISOString() ?? null,
  };
}

function scopeOf(context: AuthedContext): SQL | undefined {
  const scope = context.actor.branchIds;
  if (scope === "all") return undefined;
  return scope.size === 0
    ? eq(courierBookings.id, "00000000-0000-0000-0000-000000000000")
    : inArray(courierBookings.branchId, [...scope]);
}

export async function get(context: AuthedContext | null, id: string): Promise<CourierBookingDto> {
  const { rows } = await repository.listBookings(
    db,
    and(eq(courierBookings.id, id), context ? scopeOf(context) : undefined),
    [],
    { limit: 1, offset: 0 },
  );
  const [row] = rows;
  if (!row) throw notFound("Courier booking");
  return dto(row);
}

/** The latest booking of each order, for order pages (live one first). */
export async function ofOrders(
  database: DbOrTx,
  orderIds: readonly string[],
): Promise<Map<string, CourierBookingDto>> {
  if (orderIds.length === 0) return new Map();
  const { rows } = await repository.listBookings(
    database,
    inArray(courierBookings.orderId, [...orderIds]),
    [desc(courierBookings.createdAt)],
    { limit: orderIds.length * 20, offset: 0 },
  );
  const latest = new Map<string, CourierBookingDto>();
  const dead = (status: CourierBookingStatus) => status === "cancelled" || status === "failed";
  // Newest first: keep the newest booking, unless it is dead and an older one is not.
  for (const row of rows) {
    const current = latest.get(row.booking.orderId);
    if (!current || (dead(current.status) && !dead(row.booking.status))) {
      latest.set(row.booking.orderId, dto(row));
    }
  }
  return latest;
}

const SORT_COLUMNS = {
  createdAt: courierBookings.createdAt,
  codPaisa: courierBookings.codPaisa,
} as const;

export async function list(
  context: AuthedContext,
  query: z.output<typeof courierBookingListQuerySchema>,
): Promise<{ rows: CourierBookingDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const where = and(
    scopeOf(context),
    query.branchId ? eq(courierBookings.branchId, query.branchId) : undefined,
    query.courier ? eq(courierBookings.courier, query.courier) : undefined,
    query.status ? eq(courierBookings.status, query.status) : undefined,
    query.orderId ? eq(courierBookings.orderId, query.orderId) : undefined,
    query.unremitted === "true"
      ? and(eq(courierBookings.status, "delivered"), isNull(courierBookings.remittanceId))
      : undefined,
    query.from
      ? gte(courierBookings.createdAt, new Date(`${query.from}T00:00:00+06:00`))
      : undefined,
    query.to ? lt(courierBookings.createdAt, new Date(`${query.to}T24:00:00+06:00`)) : undefined,
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const { rows, total } = await repository.listBookings(
    db,
    where,
    [by(SORT_COLUMNS[query.sort.field])],
    pageWindow(query),
  );
  return { rows: rows.map(dto), total };
}

async function codDueOf(database: DbOrTx, order: OrderRow): Promise<number> {
  if (!order.saleId) return 0;
  const due = await ordersRepository.codDueOf(database, order);
  const reduced = await ordersRepository.codReducedOf(database, order.saleId);
  return Math.max(0, Number(subtractPaisa(paisa(due), paisa(reduced))));
}

const event = (status: CourierBookingStatus, note: string | null, at: Date) => ({
  status,
  note,
  at: at.toISOString(),
});

/**
 * Books a packed courier order. Idempotent by id. The courier's refusal is kept on the booking
 * (status `failed`, with its words) and answered as such: book again, or with another courier.
 */
export async function book(
  context: AuthedContext,
  body: z.output<typeof createCourierBookingBodySchema>,
  now = new Date(),
): Promise<{ booking: CourierBookingDto; created: boolean }> {
  const existing = await repository.findBooking(db, body.id);
  if (existing) {
    if (existing.orderId !== body.orderId || existing.courier !== body.courier) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "This id was used for another booking");
    }
    return { booking: await get(context, body.id), created: false };
  }
  const risk = await phoneRiskOf(context, body.orderId);
  const order = await db.transaction(async (tx) => {
    const current = await ordersRepository.lockOrder(tx, body.orderId);
    if (!current || !isBranchVisible(context, current.branchId)) throw notFound("Order");
    if (current.fulfilment !== "courier" || current.status !== "packed" || !current.saleId) {
      throw ruleError(
        BUSINESS_RULES.COURIER_BOOKING_INVALID,
        "Only a packed order to be sent by courier is booked",
        { status: current.status, fulfilment: current.fulfilment },
      );
    }
    if (await repository.lockLiveBookingOf(tx, current.id)) {
      throw ruleError(
        BUSINESS_RULES.COURIER_BOOKING_INVALID,
        "This order is booked already; cancel that booking first",
      );
    }
    if (!(await couriersOf(current.branchId, tx)).includes(body.courier)) {
      throw ruleError(
        BUSINESS_RULES.COURIER_UNAVAILABLE,
        `${COURIER_PROVIDER_LABELS[body.courier]} does not ship for this branch`,
      );
    }
    // CAT-23 (D-190): liquid, glass, chilled and frozen items stay off courier shipments.
    const allowed = await getSetting("online.courierAllowedHazards", current.branchId, tx);
    const unsafe = (await repository.courierFactsOfOrder(tx, current.id))
      .map((row) => ({
        product: row.productName,
        reasons: courierBlockReasons(courierFactsOf(row), allowed),
      }))
      .filter((row) => row.reasons.length > 0);
    if (unsafe.length > 0) {
      throw ruleError(
        BUSINESS_RULES.COURIER_UNSAFE_ITEMS,
        `${unsafe.map((row) => row.product).join(", ")} cannot go by courier; deliver the order or take the items off it`,
        { items: unsafe },
      );
    }
    const due = await codDueOf(tx, current);
    // The courier collects whole taka, never more than is due; the rest is written off on payout.
    const cod = Math.floor(due / PAISA_PER_TAKA) * PAISA_PER_TAKA;
    // INT-14 (D-215): the courier's own city / zone / area ids for the address.
    const place = addressOf(current);
    // INT-15 (D-216): the geocoded upazila / area fill in what the customer did not type.
    const resolved = await locations.resolve(tx, body.courier, {
      district: place.district ?? "",
      upazila: place.upazila ?? current.geocoded?.upazila ?? null,
      area: place.area ?? current.geocoded?.area ?? null,
    });
    if (resolved.missing.length > 0) {
      throw ruleError(
        BUSINESS_RULES.COURIER_LOCATION_UNMAPPED,
        `Map ${[place.area, place.upazila, place.district].filter(Boolean).join(", ") || "this address"} to ${COURIER_PROVIDER_LABELS[body.courier]}'s locations first`,
        {
          missing: resolved.missing,
          district: place.district,
          upazila: place.upazila,
          area: place.area,
        },
      );
    }
    // INT-13 (D-215): a high-risk phone on a COD parcel needs `acceptRisk` and the right to.
    const highRisk = cod > 0 && risk?.level === "high";
    if (highRisk && !body.acceptRisk) {
      throw ruleError(
        BUSINESS_RULES.COURIER_RISK_HIGH,
        "The customer's courier record shows many refused parcels: take payment first, or accept the risk",
        { riskCheck: await locations.riskCheckDto(risk.id) },
      );
    }
    if (highRisk && !context.actor.permissions.has("courier.risk.override")) {
      throw forbidden("Accepting a high-risk COD parcel needs the courier.risk.override right");
    }
    await repository.insertBooking(tx, {
      id: body.id,
      orderId: current.id,
      branchId: current.branchId,
      courier: body.courier,
      codPaisa: cod,
      roundingPaisa: due - cod,
      weightGrams: body.weightGrams,
      instructions: body.instructions,
      riskCheckId: risk?.id ?? null,
      riskAcceptedBy: highRisk ? context.actor.id : null,
      events: [event("requested", null, now)],
      bookedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "courier_booking.created",
      entityType: "courier_booking",
      entityId: body.id,
      branchId: current.branchId,
      after: {
        orderId: current.id,
        courier: body.courier,
        codPaisa: cod,
        weightGrams: body.weightGrams,
        riskCheckId: risk?.id ?? null,
        riskAccepted: highRisk,
      },
    });
    return { ...current, codPaisa: cod, location: resolved.places };
  });
  const adapter = courierOf(body.courier);
  const recipient = addressOf(order);
  const items = await ordersRepository.itemsOf(db, order.id);
  const branch = await branchesRepository.findBranch(db, order.branchId);
  let outcome:
    { consignmentId: string; trackingCode: string; chargePaisa: number | null } | { error: string };
  try {
    if (!adapter) throw new Error("The courier is not set up on this server");
    outcome = await adapter.book({
      reference: body.id,
      orderNumber: order.number,
      recipient: { name: order.contactName, phone: order.contactPhone, ...recipient },
      location: order.location,
      pickup: {
        name: branch?.name ?? "",
        phone: branch?.phone ?? null,
        address: branch?.address ?? null,
      },
      codPaisa: order.codPaisa,
      declaredValuePaisa: order.totalPaisa,
      weightGrams: body.weightGrams,
      itemCount: Math.max(1, items.length),
      instructions: body.instructions,
    });
  } catch (error) {
    outcome = {
      error: (error instanceof Error ? error.message : "The courier did not answer").slice(
        0,
        ERROR_MAX,
      ),
    };
    logger.warn({ bookingId: body.id, courier: body.courier }, "courier booking refused");
  }
  await db.transaction(async (tx) => {
    const booking = await repository.lockBooking(tx, body.id);
    if (!booking) return;
    if (booking.status !== "requested") {
      // Cancelled here while the courier was answering: the parcel, if any, is cancelled there.
      if (!("error" in outcome)) {
        logger.warn(
          { bookingId: body.id, courier: body.courier },
          "courier booked a parcel cancelled meanwhile: cancel it on the courier's panel",
        );
      }
      return;
    }
    if ("error" in outcome) {
      await repository.updateBooking(tx, body.id, {
        status: "failed",
        error: outcome.error,
        events: [...booking.events, event("failed", outcome.error, now)],
      });
      return;
    }
    await repository.updateBooking(tx, body.id, {
      status: "booked",
      consignmentId: outcome.consignmentId,
      trackingCode: outcome.trackingCode,
      chargePaisa: outcome.chargePaisa,
      bookedAt: now,
      events: [...booking.events, event("booked", outcome.consignmentId, now)],
    });
    await ordersRepository.addEvent(tx, {
      id: newId(),
      orderId: order.id,
      status: order.status,
      note: `Booked with ${COURIER_PROVIDER_LABELS[body.courier]}, tracking ${outcome.trackingCode}`,
      actorId: context.actor.id,
    });
  });
  return { booking: await get(context, body.id), created: true };
}

/**
 * INT-13 (D-215): the order's phone check before booking, when the branch asks for one. The
 * courier not answering never blocks a booking: it goes ahead unchecked (logged).
 */
async function phoneRiskOf(context: AuthedContext, orderId: string) {
  const order = await ordersRepository.findOrder(db, orderId);
  if (!order || !isBranchVisible(context, order.branchId)) return null;
  const config = await getSetting("online.courierRiskCheck", order.branchId);
  if (!config.enabled) return null;
  try {
    const checked = await locations.checkPhone(context, {
      branchId: order.branchId,
      phone: order.contactPhone,
      fresh: false,
    });
    return checked?.row ?? null;
  } catch {
    logger.warn({ orderId }, "courier phone check did not answer; booking without it");
    return null;
  }
}

/** Cancels a booking the courier has not picked up (the courier is told first). */
export async function cancel(
  context: AuthedContext,
  id: string,
  reason: string,
  now = new Date(),
): Promise<CourierBookingDto> {
  const booking = await repository.findBooking(db, id);
  if (!booking || !isBranchVisible(context, booking.branchId)) throw notFound("Courier booking");
  if (booking.status === "cancelled") return get(context, id);
  if (!["requested", "booked", "failed"].includes(booking.status)) {
    throw conflictError(
      CONFLICT_REASONS.INVALID_STATE,
      "A parcel the courier has picked up is brought back, not cancelled",
      { status: booking.status },
    );
  }
  if (booking.status === "booked" && booking.consignmentId) {
    const adapter = courierOf(booking.courier);
    try {
      if (!adapter) throw new Error("The courier is not set up on this server");
      await adapter.cancel(booking.consignmentId);
    } catch (error) {
      throw ruleError(
        BUSINESS_RULES.COURIER_UNAVAILABLE,
        error instanceof Error ? error.message : "The courier did not cancel the parcel",
      );
    }
  }
  await db.transaction(async (tx) => {
    const current = await repository.lockBooking(tx, id);
    if (!current || current.status === "cancelled") return;
    await repository.updateBooking(tx, id, {
      status: "cancelled",
      cancelledAt: now,
      events: [...current.events, event("cancelled", reason, now)],
    });
    await audit.record(tx, context, {
      action: "courier_booking.cancelled",
      entityType: "courier_booking",
      entityId: id,
      branchId: current.branchId,
      before: { status: current.status },
      reason,
    });
  });
  return get(context, id);
}

/** Order effects of a parcel's new status, inside the booking's transaction. */
async function moveOrder(
  tx: Tx,
  context: RequestContext,
  booking: BookingRow,
  to: CourierBookingStatus,
  now: Date,
): Promise<OrderRow | null> {
  const order = await ordersRepository.lockOrder(tx, booking.orderId);
  if (!order) return null;
  const courier = COURIER_PROVIDER_LABELS[booking.courier];
  const change = async (status: OrderRow["status"], values: Partial<OrderRow>, note: string) => {
    await ordersRepository.updateOrder(tx, order.id, { ...values, status });
    await ordersRepository.addEvent(tx, {
      id: newId(),
      orderId: order.id,
      status,
      note,
      actorId: null,
    });
    await audit.record(tx, context, {
      action: status === "delivered" ? "order.delivered" : "order.dispatched",
      entityType: "order",
      entityId: order.id,
      branchId: order.branchId,
      before: { status: order.status },
      after: { status, number: order.number, courier: booking.courier },
    });
  };
  if ((to === "picked_up" || to === "in_transit") && order.status === "packed") {
    await change("out_for_delivery", {}, `Picked up by ${courier}`);
    return order;
  }
  if (to === "delivered" && (order.status === "packed" || order.status === "out_for_delivery")) {
    const due = booking.codPaisa + booking.roundingPaisa;
    await change(
      "delivered",
      { deliveredAt: now, codCollectedPaisa: due },
      `Delivered by ${courier}${due > 0 ? `; ${formatBDT(paisa(due))} to come with its remittance` : ""}`,
    );
    return order;
  }
  if (to === "returned" || to === "cancelled") {
    await ordersRepository.addEvent(tx, {
      id: newId(),
      orderId: order.id,
      status: order.status,
      note:
        to === "returned"
          ? `${courier} is returning the parcel: receive it and take the order back`
          : `${courier} cancelled the parcel: book again or take the order back`,
      actorId: null,
    });
    await notify(tx, {
      audience: { roleKey: "manager" },
      branchId: order.branchId,
      type: `courier.${to}`,
      title: `Order ${order.number}: ${COURIER_BOOKING_STATUS_LABELS[to].toLowerCase()} by ${courier}`,
      link: `/online-orders/${order.id}`,
      data: { orderId: order.id, bookingId: booking.id },
      key: `courier.${to}:${booking.id}`,
    });
  }
  return null;
}

/**
 * Applies what the courier says about a parcel. Idempotent; a parcel already delivered, returned
 * or cancelled stays so. Returns the order when the customer should be told it is on its way.
 */
async function apply(bookingId: string, state: ParcelState, now: Date): Promise<void> {
  const context = systemContext(`courier:${bookingId}`);
  const shipped = await db.transaction(async (tx) => {
    const booking = await repository.lockBooking(tx, bookingId);
    if (!booking || COURIER_FINAL_STATUSES.includes(booking.status)) return null;
    const to = state.status;
    const values: Partial<BookingRow> = {
      lastCheckedAt: now,
      ...(state.chargePaisa !== null ? { chargePaisa: state.chargePaisa } : {}),
    };
    if (!to || to === booking.status || (to === "booked" && booking.status !== "requested")) {
      await repository.updateBooking(tx, bookingId, values);
      return null;
    }
    await repository.updateBooking(tx, bookingId, {
      ...values,
      status: to,
      ...(to === "picked_up" || to === "in_transit"
        ? { pickedUpAt: booking.pickedUpAt ?? now }
        : {}),
      ...(to === "delivered" ? { deliveredAt: now, collectedPaisa: state.collectedPaisa } : {}),
      ...(to === "returned" ? { returnedAt: now } : {}),
      ...(to === "cancelled" ? { cancelledAt: now } : {}),
      events: [...booking.events, event(to, state.note, now)],
    });
    await audit.record(tx, context, {
      action: "courier_booking.status",
      entityType: "courier_booking",
      entityId: bookingId,
      branchId: booking.branchId,
      before: { status: booking.status },
      after: { status: to, note: state.note, collectedPaisa: state.collectedPaisa },
    });
    if (
      to === "delivered" &&
      state.collectedPaisa !== null &&
      state.collectedPaisa < booking.codPaisa
    ) {
      await notify(tx, {
        audience: { roleKey: "manager" },
        branchId: booking.branchId,
        type: "courier.short",
        title: `${COURIER_PROVIDER_LABELS[booking.courier]} collected ${formatBDT(paisa(state.collectedPaisa))} of ${formatBDT(paisa(booking.codPaisa))}`,
        link: `/online-orders/${booking.orderId}`,
        data: { orderId: booking.orderId, bookingId },
        key: `courier.short:${bookingId}`,
      });
    }
    const order = await moveOrder(tx, context, booking, to, now);
    return order ? { order, booking, to } : null;
  });
  if (shipped?.to === "delivered") {
    await sendServiceUpdate({
      phone: shipped.order.contactPhone,
      customerId: shipped.order.customerId,
      template: "order_delivered",
      values: {
        name: shipped.order.contactName,
        order: shipped.order.number,
        total: formatBDT(paisa(shipped.order.totalPaisa)),
      },
      branchId: shipped.order.branchId,
      related: { type: "order", id: shipped.order.id },
    });
  } else if (shipped?.booking.trackingCode) {
    const adapter = courierOf(shipped.booking.courier);
    await sendServiceUpdate({
      phone: shipped.order.contactPhone,
      customerId: shipped.order.customerId,
      template: "order_shipped",
      values: {
        name: shipped.order.contactName,
        order: shipped.order.number,
        total: formatBDT(paisa(shipped.booking.codPaisa)),
        courier: COURIER_PROVIDER_LABELS[shipped.booking.courier],
        tracking: shipped.booking.trackingCode,
        link: adapter?.trackingUrl(shipped.booking.trackingCode) ?? "",
      },
      branchId: shipped.order.branchId,
      related: { type: "order", id: shipped.order.id },
    });
  }
}

/** Asks the courier about one parcel now (staff "refresh", webhooks, the job). */
async function track(booking: BookingRow, now: Date): Promise<boolean> {
  const adapter = courierOf(booking.courier);
  if (!adapter || !booking.consignmentId) return false;
  try {
    await apply(booking.id, await adapter.track(booking.consignmentId), now);
    return true;
  } catch (error) {
    logger.warn(
      { bookingId: booking.id, reason: error instanceof Error ? error.message : "unknown" },
      "courier tracking failed",
    );
    await db.transaction((tx) => repository.updateBooking(tx, booking.id, { lastCheckedAt: now }));
    return false;
  }
}

export async function refresh(context: AuthedContext, id: string): Promise<CourierBookingDto> {
  const booking = await repository.findBooking(db, id);
  if (!booking || !isBranchVisible(context, booking.branchId)) throw notFound("Courier booking");
  if (!(await track(booking, new Date()))) {
    throw ruleError(
      BUSINESS_RULES.COURIER_UNAVAILABLE,
      "The courier did not answer; try again later",
    );
  }
  return get(context, id);
}

/** The tracking job: every parcel still out, at most every half hour. */
export async function trackDue(now = new Date()): Promise<{ checked: number }> {
  const due = await repository.dueForTracking(
    db,
    new Date(now.getTime() - TRACK_EVERY_MINUTES * MS_PER_MINUTE),
    TRACK_BATCH,
  );
  let checked = 0;
  // One parcel at a time: each courier call and its result is its own short transaction.
  for (const booking of due) if (await track(booking, now)) checked += 1;
  return { checked };
}

/** Field names couriers use for the parcel in their callbacks. */
const PARCEL_FIELDS = [
  "consignment_id",
  "tracking_code",
  "tracking_number",
  "tracking_id",
  "consignmentId",
];

/** WEBHOOK (secret checked by the route): the courier says a parcel moved — we ask it ourselves. */
export async function handleWebhook(
  courier: CourierProvider,
  body: Readonly<Record<string, unknown>>,
): Promise<{ received: boolean }> {
  const ids = PARCEL_FIELDS.flatMap((field) => {
    const value = body[field];
    return typeof value === "string" || typeof value === "number" ? [String(value)] : [];
  });
  const [booking] = await repository.findByConsignment(db, courier, ids);
  if (!booking) return { received: false };
  await track(booking, new Date());
  return { received: true };
}
