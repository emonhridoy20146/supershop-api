/**
 * The online-order workflow (ONL-05…10; task 5.5): placed → confirmed → picking → packed → out for
 * delivery → delivered, or cancelled before packing, or returned after it. Every move follows
 * shared `ORDER_TRANSITIONS`, is written to `order_events`, and is audited.
 *
 * Packing makes the order a normal sale (ONL-07, D-122) through the same `writeSale()` as the
 * counter: billed on the branch's online-orders counter (its own invoice series and hash chain),
 * without a shift; the lines are what was picked, at the price the order was placed at (a
 * substitute at its own shelf price), with the promotions and coupon of the moment it was placed,
 * the delivery fee as a charge, points as placed, and the rest as cash on delivery (`cod`, posted
 * to "Cash on delivery to collect") or on the customer's credit account. The rider's cash is
 * handed in later to a cashier's open shift (`settleCod`). An order that comes back after packing
 * is a return of that sale: cash on delivery not yet taken is simply no longer due.
 */
import {
  ORDER_RETURN_REASON_LABELS,
  type OrderReturnReason,
  formatBdAddress,
  type StoreAddress,
  type CodHeldDto,
  type CodDepositReportDto,
  type OrderRiderDto,
  addPaisa,
  BUSINESS_RULES,
  businessDateOf,
  canMoveOrder,
  CONFLICT_REASONS,
  lineAmount,
  maskPhone,
  milliQty,
  paisa,
  priceCart,
  subtractPaisa,
  type CartPayment,
  type CodSettlementDto,
  type OrderDto,
  type OrderStatus,
  type PricingCart,
  type PricingResult,
  type SmsTemplateKey,
  type SortSpec,
  type OrderFulfilment,
  type DeliveryProofMode,
  type DeliveryProofType,
  type GeoPoint,
  DELIVERY_PROOF_MODE_LABELS,
  distanceMetres,
  geoPointSchema,
} from "@supershop/shared";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { AppError, conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import { systemContext, type AuthedContext } from "../../lib/request-context";
import * as pharmacy from "../pharmacy/pharmacy.service";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { assertDispatchReady } from "../cold-chain/cold-chain.service";
import * as authRepository from "../auth/auth.repository";
import * as creditLedger from "../credit/credit-ledger.service";
import * as customersRepository from "../customers/customers.repository";
import { namedAs } from "../customers/naming";
import { findCustomer } from "../customers/customers.repository";
import { issueNumber } from "../org/number-series.service";
import { notify } from "../notifications/notify";
import * as holds from "../online-payments/holds.service";
import * as onlinePayments from "../online-payments/intents.service";
import * as courierBookings from "../couriers/bookings.service";
import { attachToOwner, fileRef, requireFreeFileFor } from "../files/files.service";
import {
  deliveryCodeMatches,
  hashDeliveryCode,
  MAX_CODE_ATTEMPTS,
  newDeliveryCode,
} from "./delivery-code";
import * as onlinePaymentsRepository from "../online-payments/online-payments.repository";
import * as tripsRepository from "./trips.repository";
import * as onlinePaymentsLinks from "../online-payments/pay-links";
import * as payLinks from "./pay-links.service";
import * as riderService from "./rider.service";
import { getSetting } from "../org/settings.service";
import { deliveryCharge, deliveryVatOf } from "../store/catalog.service";
import { evaluate, placeOrder, type CheckoutInput } from "../store/checkout.service";
import { assertBranchInScope, isBranchVisible, lineVariants } from "../inventory/scope";
import * as snapshot from "../pos/snapshot.service";
import * as returnsRepository from "../sales/returns.repository";
import { writeReturn } from "../sales/returns.service";
import { rewardVariantIds, writeSale } from "../sales/sales.service";
import { lockOpenShiftOf, recordCash } from "../shifts/shifts.service";
import { sendServiceUpdate } from "../messaging/messaging.service";
import { smsMoney } from "../sms/sms.service";
import * as storeRepository from "../store/store.repository";
import { loadAccess } from "../users/access.service";
import * as substitutions from "./substitutions.service";
import * as ordersRepository from "./orders.repository";
import type { OrderRow } from "./orders.repository";
import * as tripClose from "./trip-close";
import * as whatsappInbox from "../whatsapp-inbox/whatsapp-inbox.service";

// ---------------------------------------------------------------------------------------------
// Views

async function codDue(database: typeof db | Tx, order: OrderRow): Promise<number> {
  if (!order.saleId) return 0;
  const due = await ordersRepository.codDueOf(database, order);
  const reduced = await ordersRepository.codReducedOf(database, order.saleId);
  return Math.max(0, Number(subtractPaisa(paisa(due), paisa(reduced))));
}

/** ONL-28 (D-209): the trip an order rides on, for its page. */
async function tripOf(tripId: string | null): Promise<NonNullable<OrderDto["trip"]> | null> {
  if (!tripId) return null;
  const trip = await tripsRepository.findTrip(db, tripId);
  return trip ? { id: trip.id, number: trip.number, status: trip.status } : null;
}

async function orderDto(order: OrderRow): Promise<OrderDto> {
  const items = await ordersRepository.itemsOf(db, order.id);
  const variantIds = items.flatMap((item) =>
    item.substituteVariantId ? [item.variantId, item.substituteVariantId] : [item.variantId],
  );
  const [variants, events, branch, customer, zone, slot, people, sale] = await Promise.all([
    lineVariants(db, variantIds),
    ordersRepository.eventsOf(db, order.id),
    storeRepository
      .activeBranches(db)
      .then((rows) => rows.find((row) => row.id === order.branchId)),
    findCustomer(db, order.customerId),
    order.zoneId ? storeRepository.findZone(db, order.zoneId) : undefined,
    order.slotId ? storeRepository.findSlot(db, order.slotId) : undefined,
    Promise.all(
      [order.assignedTo, order.enteredBy, order.returnRequestedBy].map((id) =>
        id ? authRepository.findUser(db, id) : Promise.resolve(undefined),
      ),
    ),
    order.saleId && order.saleSoldAt
      ? ordersRepository.saleInvoiceNo(db, { id: order.saleId, soldAt: order.saleSoldAt })
      : Promise.resolve(null),
  ]);
  const [assigned, entered, requester] = people;
  // INT-11 (D-171): how far the pinned address is from the shop, for the rider and the courier.
  const pin = geoPointSchema.safeParse((order.address as { location?: unknown } | null)?.location);
  const distanceM =
    pin.success && branch?.location ? distanceMetres(branch.location, pin.data) : null;
  const rejectedPaisa = order.saleId ? await ordersRepository.codReducedOf(db, order.saleId) : 0;
  const variantOf = (id: string) => {
    const variant = variants.get(id);
    return variant
      ? {
          id: variant.id,
          sku: variant.sku,
          name: variant.name,
          productName: variant.productName,
          unitCode: variant.unitCode,
        }
      : { id, sku: "", name: "", productName: "", unitCode: "" };
  };
  return {
    id: order.id,
    number: order.number,
    status: order.status,
    branch: branch
      ? { id: branch.id, code: branch.code, name: branch.name }
      : { id: order.branchId, code: "", name: "" },
    customer: customer
      ? { id: customer.id, code: customer.code, name: customer.name }
      : { id: order.customerId, code: "", name: "" },
    contactName: order.contactName,
    contactPhone: order.contactPhone,
    fulfilment: order.fulfilment,
    address: order.address,
    distanceM,
    courier:
      order.fulfilment === "courier"
        ? ((await courierBookings.ofOrders(db, [order.id])).get(order.id) ?? null)
        : null,
    zone: zone ? { id: zone.id, name: zone.name } : null,
    slotDate: order.slotDate,
    slot: slot
      ? { startTime: slot.startTime.slice(0, 5), endTime: slot.endTime.slice(0, 5) }
      : null,
    source: order.source,
    paymentMethod: order.paymentMethod,
    onlinePayment:
      order.paymentMethod === "online"
        ? ((await onlinePayments.onlinePaymentsOf(db, [order])).get(order.id) ?? null)
        : null,
    substitutionPreference: order.substitutionPreference,
    speed: order.speed,
    ...(await deliveryVatOf(order)),
    etaAt: order.etaAt?.toISOString() ?? null,
    delayNotifiedAt: order.delayNotifiedAt?.toISOString() ?? null,
    handoverBy: order.handoverBy?.toISOString() ?? null,
    deliverBy: order.deliverBy?.toISOString() ?? null,
    overdue: guidelineOverdue(order, new Date()),
    returnRequest:
      order.returnRequestReason && order.returnRequestedAt
        ? {
            reason: order.returnRequestReason,
            note: order.returnRequestNote,
            at: order.returnRequestedAt.toISOString(),
            by: requester ? { id: requester.id, name: requester.name } : null,
          }
        : null,
    rejectedPaisa: Number(rejectedPaisa),
    subtotalPaisa: order.subtotalPaisa,
    discountPaisa: order.discountPaisa,
    deliveryFeePaisa: order.deliveryFeePaisa,
    pointsRedeemed: order.pointsRedeemed,
    pointsValuePaisa: order.pointsValuePaisa,
    totalPaisa: order.totalPaisa,
    couponCode: order.couponCode,
    note: order.note,
    sale: order.saleId && sale ? { id: order.saleId, invoiceNo: sale } : null,
    assignedTo: assigned ? { id: assigned.id, name: assigned.name } : null,
    codDuePaisa: await codDue(db, order),
    codCollectedPaisa: order.codCollectedPaisa,
    codQrPaisa: order.codQrPaisa,
    codSettledAt: order.codSettledAt?.toISOString() ?? null,
    // ONL-15/16 (D-172): how the door was proven, where the rider is, the customer's link.
    deliveryProof:
      order.deliveryProof && order.deliveredAt
        ? {
            type: order.deliveryProof,
            photo: await fileRef(order.deliveryProofFileId),
            location: order.deliveredLocation ?? null,
            at: order.deliveredAt.toISOString(),
          }
        : null,
    riderLocation: await riderService.lastKnownLocation(order),
    trackingUrl: onlinePaymentsLinks.trackUrl(order.id),
    scheduleId: order.scheduleId,
    bay: order.handoverBay,
    geocoded: order.geocoded ?? null,
    trip: await tripOf(order.tripId),
    items: items.map((item) => {
      const variant = variantOf(item.variantId);
      const substitute = item.substituteVariantId ? variantOf(item.substituteVariantId) : null;
      return {
        id: item.id,
        lineNo: item.lineNo,
        variant,
        qtyMilli: item.qtyMilli,
        pickedMilli: item.pickedMilli,
        unitPricePaisa: item.unitPricePaisa,
        lineTotalPaisa: item.lineTotalPaisa,
        substitute: substitute
          ? {
              id: substitute.id,
              sku: substitute.sku,
              name: `${substitute.productName} — ${substitute.name}`,
            }
          : null,
        status: item.status,
        note: item.note,
        substitution: item.substitution ?? order.substitutionPreference,
      };
    }),
    events: events.map((event) => ({
      status: event.status,
      note: event.note,
      actor: event.actor_id ? { id: event.actor_id, name: event.actor_name ?? "" } : null,
      at: new Date(event.at).toISOString(),
    })),
    placedAt: order.placedAt.toISOString(),
    confirmedAt: order.confirmedAt?.toISOString() ?? null,
    packedAt: order.packedAt?.toISOString() ?? null,
    deliveredAt: order.deliveredAt?.toISOString() ?? null,
    cancelledAt: order.cancelledAt?.toISOString() ?? null,
    cancelReason: order.cancelReason,
    enteredBy: entered ? { id: entered.id, name: entered.name } : null,
  };
}

/** An order of one of the caller's branches; anything else is "not found". */
async function visible(context: AuthedContext, id: string): Promise<OrderRow> {
  const order = await ordersRepository.findOrder(db, id);
  if (!order || !isBranchVisible(context, order.branchId)) throw notFound("Order");
  return order;
}

export async function lockVisible(tx: Tx, context: AuthedContext, id: string): Promise<OrderRow> {
  const order = await ordersRepository.lockOrder(tx, id);
  if (!order || !isBranchVisible(context, order.branchId)) throw notFound("Order");
  return order;
}

export async function get(context: AuthedContext, id: string): Promise<OrderDto> {
  return forViewer(context, await orderDto(await visible(context, id)));
}

/** Staff who take orders or manage them see the customer's number; others may hide it. */
export function seesCustomerPhone(context: AuthedContext): boolean {
  const { actor } = context;
  return (
    actor.isOwner || actor.permissions.has("order.manage") || actor.permissions.has("order.create")
  );
}

/** ONL-29 (D-210): riders and pickers see the number masked and call through the shop. */
async function forViewer(context: AuthedContext, dto: OrderDto): Promise<OrderDto> {
  if (seesCustomerPhone(context)) return dto;
  if (!(await getSetting("online.maskCustomerPhone", dto.branch.id))) return dto;
  return { ...dto, contactPhone: maskPhone(dto.contactPhone), phoneMasked: true };
}

export async function list(
  context: AuthedContext,
  query: {
    page: number;
    pageSize: number;
    sort: SortSpec<"placedAt" | "slotDate">;
    branchId?: string | undefined;
    status?: OrderStatus | "open" | undefined;
    fulfilment?: OrderFulfilment | undefined;
    source?: string | undefined;
    assignedTo?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
    q?: string | undefined;
  },
): Promise<{ rows: OrderDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const scope = context.actor.branchIds;
  const { ids, total } = await ordersRepository.listOrders(
    db,
    {
      ...query,
      branchIds: query.branchId ? [query.branchId] : scope === "all" ? "all" : [...scope],
    },
    { ...pageWindow(query), field: query.sort.field, descending: query.sort.direction === "desc" },
  );
  const rows: OrderDto[] = [];
  for (const id of ids) {
    const order = await ordersRepository.findOrder(db, id);
    if (order) rows.push(await forViewer(context, await orderDto(order)));
  }
  return { rows, total };
}

// ---------------------------------------------------------------------------------------------
// Moves

function assertMove(order: OrderRow, to: OrderStatus): void {
  if (!canMoveOrder(order.status, to)) {
    throw conflictError(
      CONFLICT_REASONS.INVALID_STATE,
      `An order that is ${order.status.replace(/_/g, " ")} cannot be ${to.replace(/_/g, " ")}`,
      { status: order.status },
    );
  }
}

async function moved(
  tx: Tx,
  context: AuthedContext,
  order: OrderRow,
  to: OrderStatus,
  values: Parameters<typeof ordersRepository.updateOrder>[2],
  note: string | null,
  action: Parameters<typeof audit.record>[2]["action"],
  extra: Record<string, unknown> = {},
): Promise<void> {
  await ordersRepository.updateOrder(tx, order.id, { ...values, status: to });
  await ordersRepository.addEvent(tx, {
    id: newId(),
    orderId: order.id,
    status: to,
    note,
    actorId: context.actor.id,
  });
  await audit.record(tx, context, {
    action,
    entityType: "order",
    entityId: order.id,
    branchId: order.branchId,
    before: { status: order.status },
    after: { status: to, number: order.number, ...extra },
    ...(note ? { reason: note } : {}),
  });
  // ONL-28 (D-209): the trip ends with its last open order.
  if (order.tripId && CLOSED_STATUSES.has(to)) {
    await tripClose.closeIfDone(tx, context, order.tripId);
  }
}

const CLOSED_STATUSES: ReadonlySet<OrderStatus> = new Set(["delivered", "returned", "cancelled"]);

/** ONL-10: tells the customer; a failed or skipped SMS never stops the order. */
async function tellCustomer(
  order: OrderRow,
  template: SmsTemplateKey,
  values: Record<string, string>,
) {
  // NTF-07 (D-212): WhatsApp first, SMS when the customer has no WhatsApp.
  await sendServiceUpdate({
    template,
    values: { name: order.contactName, order: order.number, ...values },
    phone: order.contactPhone,
    customerId: order.customerId,
    branchId: order.branchId,
    related: { type: "order", id: order.id },
  });
}

function slotText(order: OrderRow, slot: { startTime: string; endTime: string } | undefined) {
  if (order.fulfilment === "pickup") return "pickup at the shop";
  if (!order.slotDate || !slot) return "as soon as possible";
  return `${order.slotDate} ${slot.startTime.slice(0, 5)}-${slot.endTime.slice(0, 5)}`;
}

export async function confirm(
  context: AuthedContext,
  id: string,
  note: string | undefined,
): Promise<OrderDto> {
  const order = await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    assertMove(current, "confirmed");
    // ONL-14 (D-170): an order to be paid online is confirmed once its payment is in.
    await onlinePayments.assertOrderPaid(tx, current);
    await moved(
      tx,
      context,
      current,
      "confirmed",
      { confirmedAt: new Date() },
      note ?? null,
      "order.confirmed",
    );
    return current;
  });
  const slot = order.slotId ? await storeRepository.findSlot(db, order.slotId) : undefined;
  await tellCustomer(order, "order_confirmed", {
    total: smsMoney(order.totalPaisa),
    slot: slotText(order, slot),
  });
  return get(context, id);
}

export async function startPicking(context: AuthedContext, id: string): Promise<OrderDto> {
  await db.transaction(async (tx) => {
    const order = await lockVisible(tx, context, id);
    assertMove(order, "picking");
    await moved(tx, context, order, "picking", {}, null, "order.picking");
  });
  return get(context, id);
}

/** ONL-06: records what was picked, line by line (several calls may complete the picking). */
export async function pick(
  context: AuthedContext,
  id: string,
  body: {
    lines: readonly {
      itemId: string;
      pickedMilli: number;
      substituteVariantId: string | null;
      customerApproved?: boolean | undefined;
      note?: string | undefined;
    }[];
  },
): Promise<OrderDto> {
  await db.transaction(async (tx) => {
    const order = await lockVisible(tx, context, id);
    if (order.status !== "picking") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "Start picking the order first", {
        status: order.status,
      });
    }
    const items = await ordersRepository.itemsOf(tx, id);
    const facts = await storeRepository.variantFacts(tx, [
      ...items.map((item) => item.variantId),
      ...body.lines.flatMap((line) => (line.substituteVariantId ? [line.substituteVariantId] : [])),
    ]);
    const overPickBp = await getSetting("online.weighedOverPickBp", order.branchId, tx);
    for (const [index, line] of body.lines.entries()) {
      const item = items.find((candidate) => candidate.id === line.itemId);
      const invalid = (message: string) =>
        new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
          { path: `lines.${index}`, message },
        ]);
      if (!item) throw invalid("This line is not on the order");
      if (line.substituteVariantId) {
        if (line.substituteVariantId === item.variantId)
          throw invalid("A substitute must be another product");
        if (!facts.get(line.substituteVariantId)?.isOnline) {
          throw invalid("The substitute is not sold online");
        }
        if (line.pickedMilli <= 0) throw invalid("Pick some of the substitute, or remove the line");
        // ONL-19: the customer's choice for this product, else for the order.
        const preference = item.substitution ?? order.substitutionPreference;
        if (preference === "skip") {
          throw ruleError(
            BUSINESS_RULES.SUBSTITUTION_NOT_ALLOWED,
            "The customer asked to leave this product out if it is not available",
            { itemId: item.id, preference },
          );
        }
        // APP-11 (D-265): a substitute the customer approved in the app is their agreement.
        const approvedInApp = await substitutions.approvedInApp(
          tx,
          item.id,
          line.substituteVariantId,
        );
        if (preference === "call_me" && !line.customerApproved && !approvedInApp) {
          throw ruleError(
            BUSINESS_RULES.SUBSTITUTION_NOT_ALLOWED,
            "Call the customer and record that they agreed to the substitute",
            { itemId: item.id, preference },
          );
        }
      } else if (line.pickedMilli > item.qtyMilli) {
        // ONL-22: a weighed product may weigh a little over; the customer pays what is weighed.
        const weighed = facts.get(item.variantId)?.saleType === "weight";
        const allowed = weighed
          ? item.qtyMilli + Number((BigInt(item.qtyMilli) * BigInt(overPickBp)) / 10_000n)
          : item.qtyMilli;
        if (line.pickedMilli > allowed) {
          throw invalid(
            weighed
              ? "More than the allowed extra weight over what was ordered"
              : "More than was ordered",
          );
        }
      }
      await ordersRepository.updateItem(tx, item.id, {
        pickedMilli: line.pickedMilli,
        substituteVariantId: line.substituteVariantId,
        status: line.substituteVariantId
          ? "substituted"
          : line.pickedMilli === 0
            ? "removed"
            : line.pickedMilli < item.qtyMilli
              ? "short"
              : "picked",
        note: line.note ?? null,
      });
    }
    await audit.record(tx, context, {
      action: "order.picked",
      entityType: "order",
      entityId: id,
      branchId: order.branchId,
      after: {
        number: order.number,
        lines: body.lines.map((line) => ({
          itemId: line.itemId,
          pickedMilli: line.pickedMilli,
          substituteVariantId: line.substituteVariantId,
          customerApproved: line.customerApproved ?? false,
        })),
      },
    });
  });
  return get(context, id);
}

/** The order as the engine bills it now: picked lines at the placed prices (ONL-07). */
async function billOrder(tx: Tx, order: OrderRow, now: Date) {
  const items = await ordersRepository.itemsOf(tx, order.id);
  const pending = items.filter((item) => item.status === "pending");
  if (pending.length > 0) {
    throw ruleError(BUSINESS_RULES.ORDER_NOT_PICKED, "Pick every line before packing", {
      lines: pending.map((item) => item.lineNo),
    });
  }
  const lines = items
    .filter((item) => (item.pickedMilli ?? 0) > 0)
    .map((item) => ({
      id: newId(),
      variantId: item.substituteVariantId ?? item.variantId,
      qtyMilli: item.pickedMilli ?? 0,
      // The price the customer was promised, for what was picked of it.
      ...(item.substituteVariantId
        ? {}
        : {
            labelPricePaisa: lineAmount(
              paisa(item.unitPricePaisa),
              milliQty(item.pickedMilli ?? 0),
            ),
          }),
    }));
  if (lines.length === 0) {
    throw ruleError(
      BUSINESS_RULES.ORDER_NOT_PICKED,
      "Nothing was picked: cancel the order instead",
    );
  }
  const placedAt = order.placedAt;
  const promotions = await snapshot.pricingPromotions(tx, {
    branchId: order.branchId,
    now: placedAt,
    until: placedAt,
    customerId: order.customerId,
  });
  const { items: catalog, limitPeriods } = await snapshot.pricingItems(tx, {
    branchId: order.branchId,
    variantIds: [
      ...new Set([...lines.map((line) => line.variantId), ...rewardVariantIds(promotions)]),
    ],
    today: businessDateOf(now),
    withStock: false,
  });
  const customer = await snapshot.pricingCustomer(tx, {
    customerId: order.customerId,
    branchId: order.branchId,
    today: businessDateOf(now),
    limitPeriods,
  });
  if (!customer) throw ruleError(BUSINESS_RULES.ORDER_NOT_BILLABLE, "The customer is deactivated");
  const coupons = await snapshot.pricingCoupons(
    tx,
    order.couponCode ? [order.couponCode] : [],
    order.customerId,
  );
  const rules = await snapshot.pricingRules(tx, { branchId: order.branchId, userId: null });
  const charges =
    order.deliveryFeePaisa > 0
      ? [
          await deliveryCharge(
            newId(),
            order.deliveryFeePaisa,
            tx,
            order.fulfilment === "courier" ? "Courier delivery" : undefined,
          ),
        ]
      : [];
  const cart = (payments: CartPayment[]): PricingCart => ({
    branchId: order.branchId,
    channel: "online",
    at: placedAt.toISOString(),
    customerId: order.customerId,
    lines,
    charges,
    couponCodes: order.couponCode ? [order.couponCode] : [],
    payments,
  });
  const points: CartPayment[] =
    order.pointsRedeemed > 0 ? [{ method: "points", points: order.pointsRedeemed }] : [];
  const price = (payments: CartPayment[]): PricingResult => {
    try {
      return priceCart(cart(payments), { items: catalog, promotions, coupons, customer }, rules);
    } catch (error) {
      if (error instanceof RangeError) {
        throw ruleError(BUSINESS_RULES.ORDER_NOT_BILLABLE, error.message);
      }
      throw error;
    }
  };
  const first = price(points);
  // ONL-24 (D-207): a replacement spends the store credit its problem's return gave first.
  const replacementCredit = Math.min(first.totals.balanceDuePaisa, order.replacementCreditPaisa);
  const credits: CartPayment[] =
    replacementCredit > 0 ? [{ method: "store_credit", amountPaisa: replacementCredit }] : [];
  const due = subtractPaisa(paisa(first.totals.balanceDuePaisa), paisa(replacementCredit));
  // ONL-14 (D-170): what was paid online pays first; anything more is cash on delivery.
  const prepaid =
    order.paymentMethod === "online"
      ? Math.min(due, await onlinePayments.prepaidAvailable(tx, order.id))
      : 0;
  const rest = subtractPaisa(paisa(due), paisa(prepaid));
  const payments: CartPayment[] = [
    ...points,
    ...credits,
    ...(prepaid > 0 ? [{ method: "online" as const, amountPaisa: prepaid }] : []),
    ...(rest > 0
      ? [
          {
            method: order.paymentMethod === "credit" ? ("credit" as const) : ("cod" as const),
            amountPaisa: rest,
          },
        ]
      : []),
  ];
  const result = price(payments);
  const blocking = result.issues.filter((issue) => issue.severity !== "warning");
  if (blocking.length > 0) {
    throw ruleError(
      BUSINESS_RULES.ORDER_NOT_BILLABLE,
      blocking[0]?.message ?? "The order cannot be billed",
      { issues: blocking.map((issue) => ({ code: issue.code, message: issue.message })) },
    );
  }
  return { result, catalog, payments, prepaid, due, vatRegistered: rules.vatRegistered };
}

/** ONL-07: packed — the order becomes a sale. */
export async function pack(context: AuthedContext, id: string): Promise<OrderDto> {
  // ONL-23 (D-206): what the picked order comes to is taken from the payment hold first —
  // outside the packing transaction, as a gateway call never runs inside one.
  if (await holds.hasHolds(id)) {
    const held = await visible(context, id);
    assertMove(held, "packed");
    const bill = await db.transaction((tx) => billOrder(tx, held, new Date()));
    await holds.captureForOrder(held, bill.due);
  }
  await db.transaction(async (tx) => {
    const order = await lockVisible(tx, context, id);
    assertMove(order, "packed");
    const now = new Date();
    const businessDate = businessDateOf(now);
    const { result, catalog, payments, prepaid, vatRegistered } = await billOrder(tx, order, now);
    if (result.totals.creditPaisa > 0) {
      await creditLedger.assertCanBuy(tx, {
        customerId: order.customerId,
        amountPaisa: result.totals.creditPaisa,
        businessDate,
        overrideApproved: false,
        place: { branchId: order.branchId, channel: "online" },
      });
    }
    const terminalId = await ordersRepository.onlineTerminalOf(tx, order.branchId, newId);
    const saleId = newId();
    // 7.X1: prescription-only medicines are dispensed at the counter against a prescription.
    const drugClassOf = new Map(catalog.map((item) => [item.variantId, item.drugClass]));
    await pharmacy.dispenseForSale(tx, context, {
      id: saleId,
      branchId: order.branchId,
      customerId: order.customerId,
      businessDate,
      prescriptionId: null,
      lines: result.lines.map((line) => ({
        variantId: line.variantId,
        qtyMilli: line.qtyMilli,
        drugClass: drugClassOf.get(line.variantId),
      })),
    });
    const address = order.address as Partial<StoreAddress> | null;
    await writeSale(tx, context, {
      branchId: order.branchId,
      terminalId,
      shift: null,
      channel: "online",
      body: {
        id: saleId,
        customerId: order.customerId,
        origin: "online",
        notes: `Online order ${order.number}`,
        buyer: address?.line
          ? {
              name: order.contactName,
              address: formatBdAddress({
                line: address.line,
                area: address.area ?? "",
                upazila: address.upazila,
                district: address.district,
                postcode: address.postcode,
              }),
              bin: null,
            }
          : null,
      },
      campaignCodes: payments.map(() => null),
      soldAt: now,
      businessDate,
      result,
      items: catalog,
      vatRegistered,
      offline: false,
      offlineNotes: {},
      approvals: [],
    });
    if (order.paymentMethod === "online") {
      // The prepayment pays the sale; any of it the sale did not need goes back (D-170).
      await onlinePayments.applyToSale(tx, context, {
        orderId: order.id,
        saleId,
        amountPaisa: prepaid,
      });
    }
    const pointsValue = result.totals.pointsRedeemedValuePaisa;
    await moved(
      tx,
      context,
      order,
      "packed",
      {
        packedAt: now,
        saleId,
        saleSoldAt: now,
        subtotalPaisa: result.totals.subtotalPaisa,
        discountPaisa: result.totals.discountPaisa,
        deliveryFeePaisa: result.totals.chargesPaisa,
        pointsRedeemed: result.totals.pointsRedeemed,
        pointsValuePaisa: pointsValue,
        totalPaisa: subtractPaisa(paisa(result.totals.netPaisa), paisa(pointsValue)),
      },
      null,
      "order.packed",
      { saleId, totalPaisa: result.totals.totalPaisa },
    );
  });
  return get(context, id);
}

/** ONL-08: who delivers it — staff of the branch who may deliver. */
export async function assign(
  context: AuthedContext,
  id: string,
  userId: string,
): Promise<OrderDto> {
  await db.transaction(async (tx) => {
    const order = await lockVisible(tx, context, id);
    if (
      !["confirmed", "picking", "packed"].includes(order.status) ||
      order.fulfilment !== "delivery"
    ) {
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        "Only a delivery order not yet sent out can be assigned",
        {
          status: order.status,
        },
      );
    }
    if (order.tripId && order.assignedTo !== userId && (await tripClose.isLive(tx, order.tripId))) {
      throw ruleError(
        BUSINESS_RULES.RIDER_TRIP_INVALID,
        "This order is on a rider trip: cancel the trip to give it to someone else",
        { tripId: order.tripId },
      );
    }
    await assertRider(tx, userId, order.branchId);
    await ordersRepository.updateOrder(tx, id, { assignedTo: userId });
    await audit.record(tx, context, {
      action: "order.assigned",
      entityType: "order",
      entityId: id,
      branchId: order.branchId,
      before: { assignedTo: order.assignedTo },
      after: { assignedTo: userId, number: order.number },
    });
  });
  return get(context, id);
}

/** Why a person cannot take a delivery (the error's `reason`, so the screen and logs can say). */
type RiderRefusal = "not_active_staff" | "no_deliver_permission" | "not_in_branch";

function riderRefusal(
  rider: { readonly type: string; readonly isActive: boolean } | undefined,
  access: Awaited<ReturnType<typeof loadAccess>> | null,
  branchId: string,
): RiderRefusal | null {
  if (!rider || !access) return "not_active_staff";
  if (!access.permissions.has("order.deliver")) return "no_deliver_permission";
  if (access.branchIds !== "all" && !access.branchIds.has(branchId)) return "not_in_branch";
  return null;
}

/** Active staff who may deliver for the branch; returns their name. */
export async function assertRider(tx: Tx, userId: string, branchId: string): Promise<string> {
  const rider = await authRepository.findUser(tx, userId);
  const access =
    rider && rider.type === "staff" && rider.isActive ? await loadAccess(rider, tx) : null;
  const reason = riderRefusal(rider, access, branchId);
  if (reason !== null || !rider) {
    throw ruleError(BUSINESS_RULES.RIDER_INVALID, "This person cannot deliver for this branch", {
      reason: reason ?? "not_active_staff",
    });
  }
  return rider.name;
}

export async function dispatch(context: AuthedContext, id: string): Promise<OrderDto> {
  const sent = await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    // ONL-28 (D-209): an order on a planned trip goes out with its trip, bags scanned.
    if (current.tripId && (await tripClose.isLive(tx, current.tripId))) {
      throw ruleError(
        BUSINESS_RULES.RIDER_TRIP_INVALID,
        "This order is on a rider trip: hand the trip over instead",
        { tripId: current.tripId },
      );
    }
    return dispatchLocked(tx, context, current);
  });
  await tellDispatched(sent);
  return get(context, id);
}

export interface Dispatched {
  readonly order: OrderRow;
  readonly code: string | null;
  readonly riderName: string;
}

/** Sends a locked, visible order out with its rider (ONL-08, ONL-15, ONL-32, CLD-03). */
export async function dispatchLocked(
  tx: Tx,
  context: AuthedContext,
  current: OrderRow,
): Promise<Dispatched> {
  {
    assertMove(current, "out_for_delivery");
    if (current.fulfilment !== "delivery") {
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        current.fulfilment === "courier"
          ? "A courier parcel goes out when the courier picks it up"
          : "A pickup order is handed over, not sent out",
        {
          status: current.status,
        },
      );
    }
    if (!current.assignedTo) {
      throw ruleError(
        BUSINESS_RULES.RIDER_INVALID,
        "Assign the order to someone who delivers first",
      );
    }
    // ONL-32: a rider carries at most the branch's cash limit.
    const limit = await getSetting("online.riderCashLimitPaisa", current.branchId, tx);
    if (limit > 0) {
      const inHand = await riderCashInHand(tx, current.assignedTo);
      const after = addPaisa(paisa(inHand), paisa(await codDue(tx, current)));
      if (after > limit) {
        throw ruleError(
          BUSINESS_RULES.RIDER_CASH_LIMIT,
          `The rider would carry ${smsMoney(after)}, over the limit of ${smsMoney(limit)}. Hand in the cash first.`,
          { inHandPaisa: inHand, afterPaisa: after, limitPaisa: limit },
        );
      }
    }
    // CLD-03: chilled and frozen goods leave only after a passed cool-box check.
    await assertDispatchReady(tx, current);
    // ONL-15 (D-172): a fresh code for the door when the branch asks for one.
    const code = usesDeliveryCode(await getSetting("online.deliveryProof", current.branchId, tx))
      ? newDeliveryCode()
      : null;
    await moved(
      tx,
      context,
      current,
      "out_for_delivery",
      code ? { deliveryOtpHash: hashDeliveryCode(current.id, code), deliveryOtpAttempts: 0 } : {},
      null,
      "order.dispatched",
    );
    const rider = await authRepository.findUser(tx, current.assignedTo);
    return { order: current, code, riderName: rider?.name ?? "our rider" };
  }
}

/** After the commit: the customer hears the order is on its way. */
export async function tellDispatched(sent: Dispatched): Promise<void> {
  await tellOutForDelivery(sent.order, sent.riderName, sent.code);
}

const usesDeliveryCode = (mode: DeliveryProofMode) => mode === "otp" || mode === "otp_or_photo";

/** ONL-10, ONL-15: "on its way", with the tracking link and (when asked for) the door code. */
async function tellOutForDelivery(order: OrderRow, rider: string, code: string | null) {
  const values = {
    total: smsMoney(await codDue(db, order)),
    rider,
    link: onlinePaymentsLinks.trackUrl(order.id),
  };
  if (code) await tellCustomer(order, "order_delivery_code", { ...values, code });
  else await tellCustomer(order, "order_out_for_delivery", values);
}

/**
 * ONL-15 (D-172): sends the customer a new door code (lost SMS, or five wrong tries). The old
 * code stops working.
 */
export async function resendDeliveryCode(context: AuthedContext, id: string): Promise<OrderDto> {
  const { order, code, rider } = await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    if (current.status !== "out_for_delivery" || current.fulfilment !== "delivery") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "The order is not out for delivery", {
        status: current.status,
      });
    }
    if (!usesDeliveryCode(await getSetting("online.deliveryProof", current.branchId, tx))) {
      throw ruleError(BUSINESS_RULES.DELIVERY_CODE_INVALID, "This branch does not use door codes");
    }
    const fresh = newDeliveryCode();
    await ordersRepository.updateOrder(tx, id, {
      deliveryOtpHash: hashDeliveryCode(id, fresh),
      deliveryOtpAttempts: 0,
    });
    await audit.record(tx, context, {
      action: "order.delivery_code_sent",
      entityType: "order",
      entityId: id,
      branchId: current.branchId,
      after: { number: current.number },
    });
    const assigned = current.assignedTo
      ? await authRepository.findUser(tx, current.assignedTo)
      : undefined;
    return { order: current, code: fresh, rider: assigned };
  });
  await tellOutForDelivery(order, rider?.name ?? "our rider", code);
  return get(context, id);
}

interface DeliveryProofValues {
  readonly deliveryProof: DeliveryProofType | null;
  readonly deliveryProofFileId: string | null;
  readonly deliveredLocation: GeoPoint | null;
}

/**
 * ONL-15 (D-172): what proves our rider's handover, checked before the delivery is written. A
 * wrong code counts in its own transaction, so the count survives the refusal.
 */
async function deliveryProofOf(
  context: AuthedContext,
  id: string,
  body: {
    otp?: string | undefined;
    proofFileId?: string | undefined;
    location?: GeoPoint | undefined;
  },
): Promise<DeliveryProofValues> {
  const order = await visible(context, id);
  const location = body.location ?? null;
  const none = { deliveryProof: null, deliveryProofFileId: null, deliveredLocation: location };
  if (order.fulfilment !== "delivery") return none;
  const mode = await getSetting("online.deliveryProof", order.branchId);
  if (mode === "none") return none;
  if (body.otp !== undefined && usesDeliveryCode(mode)) {
    if (!order.deliveryOtpHash || order.deliveryOtpAttempts >= MAX_CODE_ATTEMPTS) {
      throw ruleError(
        BUSINESS_RULES.DELIVERY_CODE_INVALID,
        order.deliveryOtpHash
          ? "Too many wrong codes: send the customer a new one"
          : "No code was sent for this order: send one",
        { attemptsLeft: 0 },
      );
    }
    if (!deliveryCodeMatches(order.id, body.otp, order.deliveryOtpHash)) {
      const attempts = await db.transaction(async (tx) => {
        const current = await lockVisible(tx, context, id);
        const next = current.deliveryOtpAttempts + 1;
        await ordersRepository.updateOrder(tx, id, { deliveryOtpAttempts: next });
        return next;
      });
      throw ruleError(BUSINESS_RULES.DELIVERY_CODE_INVALID, "That is not the customer's code", {
        attemptsLeft: Math.max(0, MAX_CODE_ATTEMPTS - attempts),
      });
    }
    return { deliveryProof: "otp", deliveryProofFileId: null, deliveredLocation: location };
  }
  if (body.proofFileId !== undefined && (mode === "photo" || mode === "otp_or_photo")) {
    await requireFreeFileFor(body.proofFileId, "delivery_proof", "proofFileId", {
      type: "order",
      id,
    });
    return {
      deliveryProof: "photo",
      deliveryProofFileId: body.proofFileId,
      deliveredLocation: location,
    };
  }
  throw ruleError(
    BUSINESS_RULES.DELIVERY_PROOF_REQUIRED,
    `Proof of delivery is needed: ${DELIVERY_PROOF_MODE_LABELS[mode].toLowerCase()}`,
    { mode },
  );
}

/** ONL-08: delivered (or collected at the shop), with the cash taken. */
export async function deliver(
  context: AuthedContext,
  id: string,
  body: {
    codCollectedPaisa: number;
    note?: string | undefined;
    rejected?: readonly { variantId: string; qtyMilli: number; reason: OrderReturnReason }[];
    otp?: string | undefined;
    proofFileId?: string | undefined;
    location?: GeoPoint | undefined;
    codQrIntentId?: string | undefined;
  },
): Promise<OrderDto> {
  const proof = await deliveryProofOf(context, id, body);
  const order = await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    assertMove(current, "delivered");
    if (current.fulfilment === "courier") {
      // ONL-18 (D-171): the courier's own tracking says when a parcel is delivered.
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        "The courier's tracking marks a parcel delivered",
        { status: current.status },
      );
    }
    if (current.fulfilment === "delivery" && current.status !== "out_for_delivery") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "Send the order out for delivery first", {
        status: current.status,
      });
    }
    // ONL-31: what the customer did not accept comes back first; the cash due follows.
    if (body.rejected && body.rejected.length > 0) {
      await refuseAtDoor(tx, context, current, body.rejected);
    }
    const due = await codDue(tx, current);
    // ONL-30 (D-210): a door QR the customer paid takes its part of the cash due.
    const qr = body.codQrIntentId
      ? await onlinePayments.useOrderQr(tx, {
          intentId: body.codQrIntentId,
          orderId: current.id,
          maxPaisa: due,
        })
      : null;
    const cashDue = Number(subtractPaisa(paisa(due), paisa(qr?.amountPaisa ?? 0)));
    if (body.codCollectedPaisa !== cashDue) {
      throw ruleError(BUSINESS_RULES.COD_MISMATCH, `The cash to collect is ${smsMoney(cashDue)}`, {
        codDuePaisa: cashDue,
        codCollectedPaisa: body.codCollectedPaisa,
        codQrPaisa: qr?.amountPaisa ?? 0,
      });
    }
    const now = new Date();
    if (qr) await doorQrReceived(tx, context, current, qr);
    await moved(
      tx,
      context,
      current,
      "delivered",
      {
        deliveredAt: now,
        codCollectedPaisa: body.codCollectedPaisa,
        codQrPaisa: qr?.amountPaisa ?? 0,
        // Nothing to hand in when the QR took all of it.
        ...(qr && body.codCollectedPaisa === 0 && due > 0 ? { codSettledAt: now } : {}),
        ...proof,
      },
      body.note ?? null,
      "order.delivered",
      {
        codCollectedPaisa: body.codCollectedPaisa,
        codQrPaisa: qr?.amountPaisa ?? 0,
        proof: proof.deliveryProof,
      },
    );
    if (proof.deliveryProofFileId) {
      await attachToOwner(tx, proof.deliveryProofFileId, "order", current.id);
    }
    return current;
  });
  await tellCustomer(order, "order_delivered", { total: smsMoney(order.totalPaisa) });
  return get(context, id);
}

/**
 * ONL-30 (D-210): the QR money reaches the acquirer, not the rider: the cash on delivery
 * receivable is cleared against MFS and QR receipts (settled with the acquirer's payout).
 */
async function doorQrReceived(
  tx: Tx,
  context: AuthedContext,
  order: OrderRow,
  qr: { readonly amountPaisa: number; readonly transactionId: string },
): Promise<void> {
  await posting.post(tx, context, {
    sourceType: "door_qr",
    sourceId: order.id,
    businessDate: businessDateOf(new Date()),
    branchId: order.branchId,
    memo: `Bangla QR at the door: order ${order.number} (${qr.transactionId})`,
    lines: [
      { account: "mfs_clearing", debitPaisa: qr.amountPaisa },
      { account: "cod_receivable", creditPaisa: qr.amountPaisa },
    ],
  });
  await audit.record(tx, context, {
    action: "order.door_qr_paid",
    entityType: "order",
    entityId: order.id,
    branchId: order.branchId,
    after: { number: order.number, amountPaisa: qr.amountPaisa, transactionId: qr.transactionId },
  });
}

/**
 * ONL-30 (D-210): the rider shows a dynamic Bangla QR for the cash due (or part of it) while the
 * order is out with them. The customer pays from any MFS or banking app.
 */
export async function createDoorQr(
  context: AuthedContext,
  id: string,
  body: { id: string; amountPaisa?: number | undefined },
) {
  const order = await visible(context, id);
  if (order.status !== "out_for_delivery") {
    throw conflictError(CONFLICT_REASONS.INVALID_STATE, "The order is not out for delivery", {
      status: order.status,
    });
  }
  assertOwnDelivery(context, order);
  if (!(await getSetting("online.doorBanglaQr", order.branchId))) {
    throw ruleError(BUSINESS_RULES.FEATURE_DISABLED, "Bangla QR at the door is switched off here", {
      feature: "online.doorBanglaQr",
    });
  }
  const due = await codDue(db, order);
  const amount = body.amountPaisa ?? due;
  if (amount <= 0 || amount > due) {
    throw ruleError(BUSINESS_RULES.COD_MISMATCH, `The cash to collect is ${smsMoney(due)}`, {
      codDuePaisa: due,
      amountPaisa: amount,
    });
  }
  return onlinePayments.createOrderQr(context, {
    id: body.id,
    branchId: order.branchId,
    orderId: order.id,
    orderNumber: order.number,
    amountPaisa: amount,
  });
}

/** The order's own rider, or a manager. */
export function assertOwnDelivery(context: AuthedContext, order: OrderRow): void {
  const manager = context.actor.isOwner || context.actor.permissions.has("order.manage");
  if (!manager && order.assignedTo !== context.actor.id) {
    throw forbidden("Only the order's rider can do this");
  }
}

/** ONL-30: the door QR's state, for the rider's screen to poll. */
export async function doorQr(context: AuthedContext, id: string, intentId: string) {
  const order = await visible(context, id);
  assertOwnDelivery(context, order);
  const intent = await onlinePaymentsRepository.findIntent(db, intentId);
  if (!intent || intent.orderId !== order.id || intent.purpose !== "order_cod") {
    throw notFound("QR payment");
  }
  return onlinePayments.get(context, intentId);
}

/** ONL-30: without the acquirer's callback, the rider confirms with the customer's transaction id. */
export async function confirmDoorQr(
  context: AuthedContext,
  id: string,
  intentId: string,
  transactionId: string,
) {
  await doorQr(context, id, intentId);
  return onlinePayments.confirmQr(context, intentId, transactionId);
}

/** Goods that cannot go back on the shelf. */
const NOT_RESALEABLE: readonly OrderReturnReason[] = ["damaged", "expired", "quality"];

/**
 * ONL-31: a partial return of the order's sale for the products refused at the door, through the
 * same `writeReturn()` as the counter. The cash on delivery not yet taken is reduced by their
 * value (refund channel `cod`); nothing is paid out. Refusing everything is a return of the order.
 */
async function refuseAtDoor(
  tx: Tx,
  context: AuthedContext,
  order: OrderRow,
  rejected: readonly { variantId: string; qtyMilli: number; reason: OrderReturnReason }[],
): Promise<void> {
  if (!order.saleId || !order.saleSoldAt) {
    throw new AppError("INTERNAL", "a packed order without its sale");
  }
  const items = await returnsRepository.lockItems(tx, order.saleId, order.saleSoldAt);
  const lines: { saleItemId: string; qtyMilli: number; restock: boolean; serialNos: string[] }[] =
    [];
  for (const [index, refusal] of rejected.entries()) {
    let left = refusal.qtyMilli;
    for (const item of items) {
      if (item.variantId !== refusal.variantId || item.isReward || left === 0) continue;
      const open = item.qtyMilli - item.returnedMilli;
      if (open <= 0) continue;
      const take = Math.min(open, left);
      lines.push({
        saleItemId: item.id,
        qtyMilli: take,
        restock: !NOT_RESALEABLE.includes(refusal.reason),
        serialNos: [],
      });
      left -= take;
    }
    if (left > 0) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: `rejected.${index}.qtyMilli`, message: "More than was delivered" },
      ]);
    }
  }
  const refusedAll = items
    .filter((item) => !item.isReward)
    .every(
      (item) =>
        item.qtyMilli - item.returnedMilli <=
        lines
          .filter((line) => line.saleItemId === item.id)
          .reduce((sum, line) => sum + line.qtyMilli, 0),
    );
  if (refusedAll) {
    throw ruleError(
      BUSINESS_RULES.ORDER_NOT_BILLABLE,
      "Nothing would be delivered: take the whole order back instead",
    );
  }
  await writeReturn(tx, context, {
    branchId: order.branchId,
    saleId: order.saleId,
    soldAt: order.saleSoldAt,
    body: {
      id: newId(),
      lines,
      reason: `Refused at the door (order ${order.number}): ${[
        ...new Set(rejected.map((refusal) => ORDER_RETURN_REASON_LABELS[refusal.reason])),
      ].join(", ")}`,
      approvalId: null,
    },
    counter: {
      terminalId: await ordersRepository.onlineTerminalOf(tx, order.branchId, newId),
      shift: null,
    },
    codDuePaisa: await codDue(tx, order),
  });
}

/**
 * ONL-31: the rider asks for the order to be taken back (customer refused, not at home …), with a
 * reason code. The branch's managers are alerted; a manager then takes it back (`takeBack`).
 */
export async function requestReturn(
  context: AuthedContext,
  id: string,
  body: { reason: OrderReturnReason; note?: string | undefined },
): Promise<OrderDto> {
  await db.transaction(async (tx) => {
    const order = await lockVisible(tx, context, id);
    if (order.status !== "out_for_delivery") {
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        "Only an order out for delivery can be sent back by the rider",
        { status: order.status },
      );
    }
    if (order.assignedTo !== context.actor.id && !context.actor.permissions.has("order.manage")) {
      throw forbidden("Only the rider with this order can ask to bring it back");
    }
    const now = new Date();
    await ordersRepository.updateOrder(tx, id, {
      returnRequestReason: body.reason,
      returnRequestNote: body.note ?? null,
      returnRequestedAt: now,
      returnRequestedBy: context.actor.id,
    });
    await ordersRepository.addEvent(tx, {
      id: newId(),
      orderId: id,
      status: order.status,
      note: `Return requested: ${ORDER_RETURN_REASON_LABELS[body.reason]}${
        body.note ? ` — ${body.note}` : ""
      }`,
      actorId: context.actor.id,
    });
    await notify(tx, {
      audience: { roleKey: "manager" },
      branchId: order.branchId,
      type: "order.return_requested",
      title: `Order ${order.number} is coming back: ${ORDER_RETURN_REASON_LABELS[body.reason]}`,
      link: `/online-orders/${id}`,
      data: { orderId: id, reason: body.reason },
      key: `order.return_requested:${id}`,
    });
    await audit.record(tx, context, {
      action: "order.return_requested",
      entityType: "order",
      entityId: id,
      branchId: order.branchId,
      after: { number: order.number, reason: body.reason, note: body.note ?? null },
    });
  });
  return get(context, id);
}

/** Before packing: nothing was billed, so the order just stops (its stock is offered again). */
export async function cancel(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<OrderDto> {
  await db.transaction(async (tx) => {
    const order = await lockVisible(tx, context, id);
    assertMove(order, "cancelled");
    if (order.saleId) {
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        "A packed order is returned, not cancelled",
        {
          status: order.status,
        },
      );
    }
    await moved(
      tx,
      context,
      order,
      "cancelled",
      { cancelledAt: new Date(), cancelReason: reason },
      reason,
      "order.cancelled",
    );
    // ONL-14 (D-170): money paid online goes back through its gateway.
    await onlinePayments.refundOrder(tx, context, order.id, reason);
  });
  return get(context, id);
}

/**
 * After packing: the sale is returned in full. Cash on delivery not yet taken is no longer due;
 * cash already taken goes back from the returning cashier's open shift.
 */
export async function takeBack(
  context: AuthedContext,
  id: string,
  body: { reason: string; restock: boolean; reasonCode?: OrderReturnReason | undefined },
): Promise<OrderDto> {
  await db.transaction(async (tx) => {
    const order = await lockVisible(tx, context, id);
    assertMove(order, "returned");
    if (!order.saleId || !order.saleSoldAt) {
      throw new AppError("INTERNAL", "a packed order without its sale");
    }
    // ONL-18 (D-171): a parcel still with the courier cannot come back into stock yet.
    if (order.fulfilment === "courier" && order.status !== "delivered") {
      const parcel = (await courierBookings.ofOrders(tx, [order.id])).get(order.id);
      if (parcel && !["returned", "cancelled", "failed"].includes(parcel.status)) {
        throw conflictError(
          CONFLICT_REASONS.INVALID_STATE,
          "The parcel is still with the courier: cancel the booking or wait for its return",
          { status: order.status, courierStatus: parcel.status },
        );
      }
    }
    const items = await returnsRepository.lockItems(tx, order.saleId, order.saleSoldAt);
    const lines = items
      .filter((item) => item.qtyMilli > item.returnedMilli)
      .map((item) => ({
        saleItemId: item.id,
        qtyMilli: item.qtyMilli - item.returnedMilli,
        restock: body.restock,
        serialNos: [],
      }));
    const collected = order.codCollectedPaisa !== null && order.codCollectedPaisa > 0;
    let shift: Awaited<ReturnType<typeof lockOpenShiftOf>> | null = null;
    if (collected) shift = await lockOpenShiftOf(tx, context.actor.id);
    if (lines.length > 0) {
      await writeReturn(tx, context, {
        branchId: order.branchId,
        saleId: order.saleId,
        soldAt: order.saleSoldAt,
        body: {
          id: newId(),
          lines,
          reason: `Online order ${order.number} back (${
            ORDER_RETURN_REASON_LABELS[body.reasonCode ?? "other"]
          }): ${body.reason}`,
          approvalId: null,
        },
        counter: {
          terminalId:
            shift?.terminalId ??
            (await ordersRepository.onlineTerminalOf(tx, order.branchId, newId)),
          shift,
        },
        codDuePaisa: collected ? 0 : await codDue(tx, order),
      });
    }
    await moved(tx, context, order, "returned", {}, body.reason, "order.returned");
  });
  return get(context, id);
}

/**
 * ONL-08: who can be given a delivery at the branch: active staff with `order.deliver` who work
 * there (the same check as `assign`), with how many orders each has out now.
 */
export async function riders(context: AuthedContext, branchId: string): Promise<OrderRiderDto[]> {
  assertBranchInScope(context, branchId);
  const candidates = await ordersRepository.deliveryCandidates(db);
  const result: OrderRiderDto[] = [];
  for (const candidate of candidates) {
    const user = await authRepository.findUser(db, candidate.id);
    if (!user) continue;
    const access = await loadAccess(user);
    if (!access.permissions.has("order.deliver")) continue;
    if (access.branchIds !== "all" && !access.branchIds.has(branchId)) continue;
    result.push({
      id: candidate.id,
      name: candidate.name,
      phone: candidate.phone,
      outForDelivery: candidate.out_for_delivery,
    });
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Cash on delivery

export async function codHeld(
  context: AuthedContext,
  query: { branchId?: string | undefined; assignedTo?: string | undefined },
): Promise<CodHeldDto[]> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const scope = context.actor.branchIds;
  const rows = await ordersRepository.codHeld(db, {
    branchIds: query.branchId ? [query.branchId] : scope === "all" ? "all" : [...scope],
    assignedTo: query.assignedTo,
  });
  return rows.map((row) => ({
    orderId: row.id,
    number: row.number,
    branchId: row.branch_id,
    assignedTo: row.assigned_to ? { id: row.assigned_to, name: row.assigned_name ?? "" } : null,
    codCollectedPaisa: Number(row.cod),
    deliveredAt: row.delivered_at ? new Date(row.delivered_at).toISOString() : null,
  }));
}

/**
 * ONL-08 / ONL-32: one rider's cash goes into the cashier's open shift and "to collect" is
 * cleared. The cashier counts what is handed over: the drawer takes what was counted, and a
 * difference is the rider's variance (short → shrinkage, over → other income, as at shift close),
 * kept in `cod_deposits` for the variance report.
 */
export async function settleCod(
  context: AuthedContext,
  body: { id: string; orderIds: readonly string[]; countedPaisa?: number | undefined },
): Promise<CodSettlementDto> {
  return db.transaction(async (tx) => {
    const shift = await lockOpenShiftOf(tx, context.actor.id, context.terminalId);
    const settled: { id: string; number: string; codCollectedPaisa: number }[] = [];
    /** Handed in by this call (orders already in this shift are listed, not counted again). */
    const fresh: { codCollectedPaisa: number }[] = [];
    const riders = new Set<string | null>();
    for (const orderId of body.orderIds) {
      const order = await ordersRepository.lockOrder(tx, orderId);
      if (!order || !isBranchVisible(context, order.branchId)) throw notFound("Order");
      riders.add(order.assignedTo);
      if (order.codSettledShiftId) {
        if (order.codSettledShiftId === shift.id) {
          settled.push({
            id: order.id,
            number: order.number,
            codCollectedPaisa: order.codCollectedPaisa ?? 0,
          });
          continue;
        }
        throw conflictError(
          CONFLICT_REASONS.INVALID_STATE,
          `Order ${order.number} was handed in already`,
          {
            status: order.status,
          },
        );
      }
      if (order.branchId !== shift.branchId) {
        throw ruleError(
          BUSINESS_RULES.SHIFT_NOT_OPEN,
          `Order ${order.number} belongs to another branch`,
        );
      }
      if (order.fulfilment === "courier") {
        // ONL-18, INT-03 (D-171): a courier pays its cash in with its remittance.
        throw conflictError(
          CONFLICT_REASONS.INVALID_STATE,
          `Order ${order.number}'s cash comes with the courier's remittance`,
          { status: order.status },
        );
      }
      if (order.status !== "delivered" || (order.codCollectedPaisa ?? 0) <= 0) {
        throw conflictError(
          CONFLICT_REASONS.INVALID_STATE,
          `Order ${order.number} has no cash to hand in`,
          {
            status: order.status,
          },
        );
      }
      await ordersRepository.updateOrder(tx, order.id, {
        codSettledShiftId: shift.id,
        codSettledAt: new Date(),
      });
      settled.push({
        id: order.id,
        number: order.number,
        codCollectedPaisa: order.codCollectedPaisa ?? 0,
      });
      fresh.push({ codCollectedPaisa: order.codCollectedPaisa ?? 0 });
    }
    if (riders.size > 1) {
      throw ruleError(BUSINESS_RULES.COD_RIDERS_MIXED, "Hand in one rider's cash at a time");
    }
    const riderId = [...riders][0] ?? null;
    const recorded = await ordersRepository.findDeposit(tx, body.id);
    if (recorded) {
      return {
        id: body.id,
        shiftId: recorded.shiftId,
        orders: settled,
        totalPaisa: recorded.expectedPaisa,
        countedPaisa: recorded.countedPaisa,
        variancePaisa: recorded.variancePaisa,
        rider: await riderRef(tx, recorded.riderId),
      };
    }
    const expected = addPaisa(...fresh.map((row) => paisa(row.codCollectedPaisa)));
    const counted = paisa(body.countedPaisa ?? expected);
    const variance = subtractPaisa(counted, expected);
    if (expected > 0) {
      if (counted > 0) {
        await recordCash(tx, {
          shift,
          type: "cod",
          amountPaisa: counted,
          refType: "cod_settlement",
          refId: body.id,
          createdBy: context.actor.id,
        });
      }
      const businessDate = businessDateOf(new Date());
      await posting.post(tx, context, {
        sourceType: "cod_settlement",
        sourceId: body.id,
        businessDate,
        branchId: shift.branchId,
        memo: `Cash on delivery handed in: ${settled.map((row) => row.number).join(", ")}`.slice(
          0,
          500,
        ),
        lines: [
          ...(counted > 0 ? [{ account: "cash_tills" as const, debitPaisa: counted }] : []),
          { account: "cod_receivable", creditPaisa: expected },
          ...(variance > 0
            ? [{ account: "other_income" as const, creditPaisa: variance }]
            : variance < 0
              ? [{ account: "shrinkage" as const, debitPaisa: -variance }]
              : []),
        ],
      });
      await ordersRepository.insertDeposit(tx, {
        id: body.id,
        branchId: shift.branchId,
        shiftId: shift.id,
        riderId,
        businessDate,
        orderCount: fresh.length,
        expectedPaisa: expected,
        countedPaisa: counted,
        variancePaisa: variance,
        createdBy: context.actor.id,
      });
      if (variance !== 0) {
        await notify(tx, {
          audience: { roleKey: "manager" },
          branchId: shift.branchId,
          type: "order.cod_variance",
          title: `Cash on delivery ${variance < 0 ? "short" : "over"} by ${smsMoney(Math.abs(variance))}`,
          link: "/online-orders/cod-deposits",
          data: { depositId: body.id, riderId, variancePaisa: variance },
          key: `order.cod_variance:${body.id}`,
        });
      }
      await audit.record(tx, context, {
        action: "order.cod_settled",
        entityType: "order",
        entityId: null,
        branchId: shift.branchId,
        after: {
          settlementId: body.id,
          shiftId: shift.id,
          riderId,
          totalPaisa: expected,
          countedPaisa: counted,
          variancePaisa: variance,
          orders: settled.map((row) => row.number),
        },
      });
    }
    return {
      id: body.id,
      shiftId: shift.id,
      orders: settled,
      totalPaisa: expected,
      countedPaisa: counted,
      variancePaisa: variance,
      rider: await riderRef(tx, riderId),
    };
  });
}

async function riderRef(database: DbOrTx, riderId: string | null) {
  if (!riderId) return null;
  const user = await authRepository.findUser(database, riderId);
  return user ? { id: user.id, name: user.name } : null;
}

/** ONL-32: the deposits of a period with each rider's totals (variance report). */
export async function codDeposits(
  context: AuthedContext,
  query: {
    branchId?: string | undefined;
    riderId?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
    withVariance?: boolean | undefined;
    page: number;
    pageSize: number;
  },
): Promise<{ report: CodDepositReportDto; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const scope = context.actor.branchIds;
  const filters = {
    branchIds: query.branchId ? [query.branchId] : scope === "all" ? ("all" as const) : [...scope],
    riderId: query.riderId,
    from: query.from,
    to: query.to,
    withVariance: query.withVariance,
  };
  const [{ rows, total }, totals] = await Promise.all([
    ordersRepository.listDeposits(db, filters, {
      limit: query.pageSize,
      offset: (query.page - 1) * query.pageSize,
    }),
    ordersRepository.depositTotals(db, filters),
  ]);
  return {
    report: {
      deposits: rows.map((row) => ({
        id: row.id,
        branch: { id: row.branch_id, code: row.branch_code, name: row.branch_name },
        rider: row.rider_id ? { id: row.rider_id, name: row.rider_name ?? "" } : null,
        cashier: { id: row.created_by, name: row.cashier_name ?? "" },
        shiftId: row.shift_id,
        businessDate: row.business_date,
        orderCount: row.order_count,
        expectedPaisa: Number(row.expected_paisa),
        countedPaisa: Number(row.counted_paisa),
        variancePaisa: Number(row.variance_paisa),
        createdAt: new Date(row.created_at).toISOString(),
      })),
      riders: totals.map((row) => ({
        rider: row.rider_id ? { id: row.rider_id, name: row.rider_name ?? "" } : null,
        deposits: row.deposits,
        expectedPaisa: Number(row.expected_paisa),
        countedPaisa: Number(row.counted_paisa),
        variancePaisa: Number(row.variance_paisa),
      })),
    },
    total,
  };
}

/**
 * ONL-32: the cash a rider holds: collected and not handed in, plus what orders out with them
 * will collect.
 */
async function riderCashInHand(tx: Tx, riderId: string): Promise<number> {
  const held = await ordersRepository.codHeld(tx, { branchIds: "all", assignedTo: riderId });
  const heldPaisa = addPaisa(...held.map((row) => paisa(Number(row.cod))));
  const out = await ordersRepository.outWithRider(tx, riderId);
  let outPaisa = paisa(0);
  for (const order of out) outPaisa = addPaisa(outPaisa, paisa(await codDue(tx, order)));
  return addPaisa(heldPaisa, outPaisa);
}

// ---------------------------------------------------------------------------------------------
// ONL-12: orders keyed by staff

/** The customer a staff order is for: the one chosen, or the caller by phone (made if new). */
async function customerForStaffOrder(
  tx: Tx,
  context: AuthedContext,
  body: {
    customerId?: string | undefined;
    customer?: { phone: string; name: string | null } | undefined;
  },
) {
  if (body.customerId) {
    let customer = await findCustomer(tx, body.customerId);
    for (let hop = 0; customer?.mergedIntoId && hop < 5; hop += 1) {
      customer = await findCustomer(tx, customer.mergedIntoId);
    }
    if (!customer || !customer.isActive) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "customerId", message: "This customer does not exist or is deactivated" },
      ]);
    }
    return customer;
  }
  const caller = body.customer;
  if (!caller) throw new AppError("INTERNAL", "a staff order without a customer");
  const known = await customersRepository.findByPhone(tx, caller.phone);
  if (known) {
    if (!known.isActive && !known.mergedIntoId) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "customer.phone", message: "This customer is deactivated" },
      ]);
    }
    return customerForStaffOrder(tx, context, { customerId: known.mergedIntoId ?? known.id });
  }
  const code = await customersRepository.nextCode(tx);
  const created = await customersRepository.insertCustomer(tx, {
    id: newId(),
    code,
    ...namedAs(caller.name, caller.phone),
    phone: caller.phone,
    createdBy: context.actor.id,
    updatedBy: context.actor.id,
  });
  await audit.record(tx, context, {
    action: "customer.created",
    entityType: "customer",
    entityId: created.id,
    after: { code, name: caller.name, phone: maskPhone(caller.phone), via: "phone_order" },
  });
  return created;
}

export async function createStaffOrder(
  context: AuthedContext,
  body: CheckoutInput & {
    id: string;
    source: "phone" | "whatsapp" | "facebook";
    conversationId?: string | undefined;
    customerId?: string | undefined;
    customer?: { phone: string; name: string | null } | undefined;
    lines: readonly { variantId: string; qtyMilli: number }[];
  },
): Promise<{ order: OrderDto; created: boolean }> {
  assertBranchInScope(context, body.branchId);
  const existing = await ordersRepository.findOrder(db, body.id);
  if (existing) {
    if (existing.enteredBy !== context.actor.id) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "Another order has this id");
    }
    return { order: await orderDto(existing), created: false };
  }
  const now = new Date();
  await db.transaction(async (tx) => {
    if (body.slotId) await storeRepository.lockSlot(tx, body.slotId);
    const customer = await customerForStaffOrder(tx, context, body);
    const { quote, priced, zone, slot } = await evaluate(tx, context, customer.id, body, now);
    if (!quote.canPlace || !priced) {
      throw ruleError(BUSINESS_RULES.CHECKOUT_BLOCKED, "This order cannot be placed as it is", {
        problems: quote.problems,
      });
    }
    const number = await issueNumber(tx, {
      branchId: body.branchId,
      docType: "online_order",
      businessDate: businessDateOf(now),
    });
    await placeOrder(tx, {
      id: body.id,
      number,
      input: body,
      customer,
      priced,
      quote,
      zone,
      slot,
      now,
      enteredBy: context.actor.id,
      source: body.source,
      substitutions: new Map(
        body.lines.flatMap((line) =>
          line.substitution ? [[line.variantId, line.substitution] as const] : [],
        ),
      ),
    });
    await audit.record(tx, context, {
      action: "order.placed",
      entityType: "order",
      entityId: body.id,
      branchId: body.branchId,
      after: { number, totalPaisa: quote.totalPaisa, source: body.source, customerId: customer.id },
    });
    if (body.conversationId) {
      await whatsappInbox.attachOrder(tx, context, {
        conversationId: body.conversationId,
        orderId: body.id,
        customerId: customer.id,
      });
    }
  });
  const order = await ordersRepository.findOrder(db, body.id);
  if (!order) throw notFound("Order");
  if (body.conversationId) {
    // ONL-26 (D-208): the customer hears about it in the chat they ordered in.
    await whatsappInbox.orderPlaced(context, {
      conversationId: body.conversationId,
      orderId: order.id,
      number: order.number,
      totalPaisa: Number(order.totalPaisa),
    });
  }
  if (order.paymentMethod === "online" && order.onlinePayBy) {
    // ONL-14 (D-170), PAY-12 (D-204): the caller gets the pay link by WhatsApp or SMS.
    await payLinks.deliver(order, {}, now);
  }
  return { order: await orderDto(order), created: true };
}

/**
 * ONL-24 (D-207): a replacement for an approved order problem, placed in the caller's
 * transaction — same customer, branch, address and way of fulfilment, no delivery fee or zone
 * minimum. Its sale spends `creditPaisa` of the store credit the problem's return gave first;
 * anything more is cash on delivery.
 */
export async function placeReplacement(
  tx: Tx,
  context: AuthedContext,
  input: {
    readonly original: OrderRow;
    readonly lines: readonly { readonly variantId: string; readonly qtyMilli: number }[];
    readonly slotId?: string | undefined;
    readonly slotDate?: string | undefined;
    readonly creditPaisa: number;
  },
): Promise<{ id: string; number: string }> {
  const { original } = input;
  const now = new Date();
  if (input.slotId) await storeRepository.lockSlot(tx, input.slotId);
  const customer = await customerForStaffOrder(tx, context, { customerId: original.customerId });
  const body: CheckoutInput = {
    branchId: original.branchId,
    fulfilment: original.fulfilment,
    address: (original.address as StoreAddress | null) ?? undefined,
    slotId: input.slotId,
    slotDate: input.slotDate,
    paymentMethod: "cod",
    couponCodes: [],
    pointsToRedeem: 0,
    note: `Replacement for order ${original.number}`,
    contactName: original.contactName,
    lines: input.lines,
    replacement: true,
  };
  const { quote, priced, zone, slot } = await evaluate(tx, context, customer.id, body, now);
  if (!quote.canPlace || !priced) {
    throw ruleError(BUSINESS_RULES.CHECKOUT_BLOCKED, "The replacement cannot be placed as it is", {
      problems: quote.problems,
    });
  }
  const id = newId();
  const number = await issueNumber(tx, {
    branchId: original.branchId,
    docType: "online_order",
    businessDate: businessDateOf(now),
  });
  await placeOrder(tx, {
    id,
    number,
    input: body,
    customer,
    priced,
    quote,
    zone,
    slot,
    now,
    enteredBy: context.actor.id,
    source: original.source,
  });
  await ordersRepository.updateOrder(tx, id, {
    replacementOfId: original.id,
    replacementCreditPaisa: input.creditPaisa,
  });
  await audit.record(tx, context, {
    action: "order.placed",
    entityType: "order",
    entityId: id,
    branchId: original.branchId,
    after: { number, totalPaisa: quote.totalPaisa, replacementOf: original.number },
  });
  return { id, number };
}

// ---------------------------------------------------------------------------------------------
// ONL-09: the customer's own orders

export async function cancelByCustomer(
  context: AuthedContext,
  customerId: string,
  id: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const order = await ordersRepository.lockOrder(tx, id);
    if (!order || order.customerId !== customerId) throw notFound("Order");
    // Once the shop has started on it, the customer calls the shop instead.
    if (order.status !== "placed") {
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        "The shop is already preparing this order; call the shop to change it",
        { status: order.status },
      );
    }
    await moved(
      tx,
      context,
      order,
      "cancelled",
      { cancelledAt: new Date(), cancelReason: "Cancelled by the customer" },
      "Cancelled by the customer",
      "order.cancelled",
    );
    await onlinePayments.refundOrder(tx, context, order.id, "Cancelled by the customer");
  });
}

/**
 * ONL-14 (D-170): orders to be paid online still unpaid at their pay-by time are cancelled (run
 * by the payment-intent expiry job after the attempts were asked about one last time).
 */
export async function cancelUnpaidOnline(now = new Date()): Promise<{ cancelled: number }> {
  const due = await ordersRepository.unpaidOnlineDue(db, now);
  let cancelled = 0;
  for (const id of due) {
    const done = await db.transaction(async (tx) => {
      const order = await ordersRepository.lockOrder(tx, id);
      if (order?.status !== "placed" || order.paymentMethod !== "online") return false;
      if (!order.onlinePayBy || order.onlinePayBy > now) return false;
      const status = onlinePayments.onlinePaymentOf(
        order,
        await onlinePaymentsRepository.lockIntentsOfOrder(tx, order.id),
        now,
      )?.status;
      if (status === "paid" || status === "held") return false;
      const reason = "Not paid online in time";
      await ordersRepository.updateOrder(tx, order.id, {
        status: "cancelled",
        cancelledAt: now,
        cancelReason: reason,
      });
      await ordersRepository.addEvent(tx, {
        id: newId(),
        orderId: order.id,
        status: "cancelled",
        note: reason,
        actorId: null,
      });
      const context = systemContext(`order-unpaid:${order.id}`);
      await audit.record(tx, context, {
        action: "order.cancelled",
        entityType: "order",
        entityId: order.id,
        branchId: order.branchId,
        before: { status: order.status },
        after: { status: "cancelled", number: order.number },
        reason,
      });
      await onlinePayments.refundOrder(tx, context, order.id, reason);
      return true;
    });
    if (done) cancelled += 1;
  }
  return { cancelled };
}

// ---------------------------------------------------------------------------------------------
// ONL-20: proactive delay notices

function dhakaTime(at: Date, now: Date): string {
  const sameDay = businessDateOf(at) === businessDateOf(now);
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Dhaka",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(at);
  return sameDay ? time : `${businessDateOf(at)} ${time}`;
}

/**
 * Open orders past their expected time by more than the branch's grace get a new expected time,
 * an SMS to the customer and an alert to the branch's managers, once per order. Run by the
 * `order-delays` job every five minutes.
 */
export async function notifyDelays(now = new Date()): Promise<{ late: number }> {
  const announced = await db.transaction(async (tx) => {
    const candidates = await ordersRepository.lateOrders(tx, now);
    const late: { order: OrderRow; eta: Date }[] = [];
    for (const id of candidates) {
      const order = await ordersRepository.findOrder(tx, id);
      if (!order?.etaAt) continue;
      const grace = await getSetting("online.delayGraceMinutes", order.branchId, tx);
      if (order.etaAt.getTime() + grace * 60_000 > now.getTime()) continue;
      const extend = await getSetting("online.delayExtendMinutes", order.branchId, tx);
      const eta = new Date(now.getTime() + extend * 60_000);
      await ordersRepository.updateOrder(tx, id, { etaAt: eta, delayNotifiedAt: now });
      await ordersRepository.addEvent(tx, {
        id: newId(),
        orderId: id,
        status: order.status,
        note: `Running late; now expected by ${dhakaTime(eta, now)}`,
        actorId: null,
      });
      await notify(tx, {
        audience: { roleKey: "manager" },
        branchId: order.branchId,
        type: "order.delayed",
        title: `Order ${order.number} is running late`,
        link: `/online-orders/${id}`,
        data: { orderId: id, previousEta: order.etaAt.toISOString(), eta: eta.toISOString() },
        key: `order.delayed:${id}`,
      });
      late.push({ order, eta });
    }
    return late;
  });
  for (const { order, eta } of announced) {
    await tellCustomer(order, "order_delayed", { eta: dhakaTime(eta, now) });
  }
  return { late: announced.length };
}

// ---------------------------------------------------------------------------------------------
// ONL-33: Digital Commerce Guideline timers

const NOT_HANDED_OVER: readonly OrderStatus[] = ["placed", "confirmed", "picking", "packed"];
const STILL_OPEN: readonly OrderStatus[] = [...NOT_HANDED_OVER, "out_for_delivery"];

function guidelineOverdue(order: OrderRow, now: Date): ("handover" | "delivery")[] {
  const overdue: ("handover" | "delivery")[] = [];
  if (order.handoverBy && order.handoverBy < now && NOT_HANDED_OVER.includes(order.status)) {
    overdue.push("handover");
  }
  if (order.deliverBy && order.deliverBy < now && STILL_OPEN.includes(order.status)) {
    overdue.push("delivery");
  }
  return overdue;
}

/**
 * Alerts the branch (and the owner for a missed delivery deadline) once per order and deadline
 * when an order breaks the guideline timers. Run by the `order-guideline-timers` job hourly.
 */
export async function checkGuidelineTimers(
  now = new Date(),
): Promise<{ handover: number; delivery: number }> {
  const rows = await ordersRepository.pastGuidelineDeadline(db, now);
  const result = { handover: 0, delivery: 0 };
  for (const order of rows) {
    for (const kind of guidelineOverdue(order, now)) {
      const title =
        kind === "handover"
          ? `Order ${order.number} was not handed to delivery in time`
          : `Order ${order.number} is past its delivery deadline`;
      const audiences = kind === "handover" ? ["manager"] : ["manager", "owner"];
      for (const roleKey of audiences) {
        const created = await notify(db, {
          audience: { roleKey },
          branchId: order.branchId,
          type: `order.${kind}_overdue`,
          title,
          link: `/online-orders/${order.id}`,
          data: {
            orderId: order.id,
            deadline: (kind === "handover" ? order.handoverBy : order.deliverBy)?.toISOString(),
          },
          key: `order.${kind}_overdue:${order.id}`,
        });
        if (created && roleKey === "manager") result[kind] += 1;
      }
    }
  }
  return result;
}
