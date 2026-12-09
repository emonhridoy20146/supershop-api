/**
 * The customer's cart and checkout (ONL-02…04, ONL-11, PRC-07). The cart keeps SKUs and
 * quantities only; every price, offer, coupon, point and fee is worked out here with the shared
 * pricing engine (channel `online`), at the branch the order goes to. Placing the order checks
 * the branch is online, each line is sold online and in stock (after the safety buffer and what
 * open orders hold), the address is in one of the branch's zones and meets its minimum, the slot
 * is open and has room, points and coupons are valid, and credit is allowed — then writes the
 * order (prices fixed), its first event and the audit row in one transaction and empties the cart.
 * The order becomes a sale when it is packed (5.5).
 */
import {
  COURIER_BLOCK_REASON_LABELS,
  courierBlockReasons,
  commerceDeadlines,
  type SubstitutionPreference,
  type DeliverySpeed,
  addBusinessDays,
  addPaisa,
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  maskPhone,
  paisa,
  priceCart,
  subtractPaisa,
  type CartPayment,
  type CheckoutProblem,
  type PricingResult,
  type StoreAddress,
  type StoreCartDto,
  type StoreOrderDto,
  type OrderSource,
  type StoreQuoteDto,
  type StoreSlotDto,
  type StoreZoneDto,
  type OrderOnlinePaymentDto,
  type OrderFulfilment,
  type OrderPaymentMethod,
  type SaleType,
} from "@supershop/shared";
import { courierFactsOf } from "../catalog/courier-safe";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { findSession } from "../auth/session.repository";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { findCustomer } from "../customers/customers.repository";
import { issueNumber } from "../org/number-series.service";
import { getSetting } from "../org/settings.service";
import * as snapshot from "../pos/snapshot.service";
import { rewardVariantIds } from "../sales/sales.service";
import {
  branchOffer,
  isOnline,
  deliveryCharge,
  deliveryVatOf,
  slotStart,
  mediaUrl,
  shelfPrice,
  slots as openSlots,
  zoneDto,
  zoneServing,
} from "./catalog.service";
import * as storeRepository from "./store.repository";
import * as onlinePayments from "../online-payments/intents.service";
import * as couriers from "../couriers/bookings.service";
import { trackUrl } from "../online-payments/pay-links";
import { riderForCustomer } from "../orders/rider.service";
import { reportableOf } from "../orders/problem-window";

const MS_PER_MINUTE = 60_000;

const CART_DAYS = 30;

/** The customer behind a storefront session (customer users only). */
export async function customerOf(context: AuthedContext, database: DbOrTx = db): Promise<string> {
  const customerId =
    context.actor.type === "customer"
      ? await storeRepository.customerIdOfUser(database, context.actor.id)
      : null;
  if (!customerId) throw new AppError("FORBIDDEN", "Sign in as a customer to shop online");
  return customerId;
}

// ---------------------------------------------------------------------------------------------
// Cart

async function cartDto(customerId: string): Promise<StoreCartDto> {
  const found = await storeRepository.findCart(db, customerId);
  if (!found) return { branchId: null, lines: [], subtotalPaisa: 0, updatedAt: null };
  const { cart, lines } = found;
  const variantIds = lines.map((line) => line.variantId);
  const [offer, facts] = await Promise.all([
    branchOffer(db, cart.branchId, variantIds),
    storeRepository.variantFacts(db, variantIds),
  ]);
  const dtoLines = lines.map((line) => {
    const item = offer.items.get(line.variantId);
    const fact = facts.get(line.variantId);
    const stock = offer.stock.get(line.variantId);
    const unit = item ? shelfPrice(item) : 0;
    return {
      variantId: line.variantId,
      // 10.4: the app opens the product and steps loose goods by their sale type.
      productId: fact?.productId ?? "",
      slug: fact?.slug ?? "",
      saleType: (fact?.saleType ?? "piece") as SaleType,
      productName: fact?.productName ?? "",
      variantName: item?.name ?? "",
      unitCode: item?.unitCode ?? "",
      imageUrl: fact?.restrictedClass === "tobacco" ? null : mediaUrl(fact?.imageKey ?? null),
      qtyMilli: line.qtyMilli,
      unitPricePaisa: unit,
      lineTotalPaisa: Number(
        // Display only: the quote prices the cart with the engine.
        (BigInt(unit) * BigInt(line.qtyMilli)) / 1000n,
      ),
      stock: { state: stock?.state ?? "out", availableMilli: stock?.availableMilli ?? null },
      available:
        Boolean(item && fact?.isOnline && !item.saleBlockedReason) &&
        (stock?.availableQty ?? 0) >= line.qtyMilli,
      substitution: line.substitution,
    };
  });
  return {
    branchId: cart.branchId,
    lines: dtoLines,
    subtotalPaisa: addPaisa(...dtoLines.map((line) => paisa(line.lineTotalPaisa))),
    updatedAt: cart.updatedAt.toISOString(),
  };
}

export async function getCart(context: AuthedContext): Promise<StoreCartDto> {
  return cartDto(await customerOf(context));
}

export async function putCart(
  context: AuthedContext,
  body: {
    branchId: string;
    lines: readonly {
      variantId: string;
      qtyMilli: number;
      substitution?: SubstitutionPreference | undefined;
    }[];
  },
): Promise<StoreCartDto> {
  const customerId = await customerOf(context);
  if (!(await isOnline(body.branchId))) throw notFound("Branch");
  const facts = await storeRepository.variantFacts(
    db,
    body.lines.map((line) => line.variantId),
  );
  const unknown = body.lines.findIndex((line) => !facts.get(line.variantId)?.isOnline);
  if (unknown >= 0) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: `lines.${unknown}.variantId`, message: "This product is not sold online" },
    ]);
  }
  await db.transaction((tx) =>
    storeRepository.replaceCart(tx, {
      customerId,
      branchId: body.branchId,
      lines: body.lines,
      newId,
      expiresAt: new Date(Date.now() + CART_DAYS * 86_400_000),
    }),
  );
  return cartDto(customerId);
}

// ---------------------------------------------------------------------------------------------
// Quote and checkout

export interface CheckoutInput {
  readonly branchId: string;
  readonly fulfilment: OrderFulfilment;
  readonly address?: StoreAddress | undefined;
  readonly slotId?: string | undefined;
  readonly slotDate?: string | undefined;
  readonly paymentMethod: OrderPaymentMethod;
  readonly couponCodes: readonly string[];
  readonly pointsToRedeem: number;
  readonly note?: string | undefined;
  readonly contactName?: string | undefined;
  /** Staff orders (ONL-12) give their lines; a customer's checkout uses the cart. */
  readonly lines?: readonly {
    readonly variantId: string;
    readonly qtyMilli: number;
    readonly substitution?: SubstitutionPreference | undefined;
  }[];
  /** ONL-19 */
  readonly substitutionPreference?: SubstitutionPreference | undefined;
  /** ONL-21 (default scheduled) */
  readonly speed?: DeliverySpeed | undefined;
  /** ONL-24 (D-207): a replacement for an order problem — no delivery fee, no zone minimum. */
  readonly replacement?: boolean;
}

interface Evaluation {
  readonly quote: StoreQuoteDto;
  readonly priced: PricingResult | null;
  readonly zone: StoreZoneDto | null;
  readonly slot: StoreSlotDto | null;
}

type Problem = StoreQuoteDto["problems"][number];

const COURIER_CHARGE_NAME = "Courier delivery";

/**
 * ONL-18, INT-03 (D-171): a courier parcel needs a courier the branch offers and this server is
 * set up for, and the district; the fee is the branch's inside or outside-district rate.
 */
async function courierFeeOf(
  database: DbOrTx,
  input: CheckoutInput,
  add: (code: CheckoutProblem, message: string) => void,
): Promise<number | null> {
  if ((await couriers.couriersOf(input.branchId, database)).length === 0) {
    add("courier_unavailable", "This branch does not send parcels by courier");
    return null;
  }
  const district = input.address?.district;
  if (!district) {
    add("courier_unavailable", "Choose the district the parcel goes to");
    return null;
  }
  const home = await getSetting("online.courierHomeDistrict", input.branchId, database);
  return getSetting(
    district === home ? "online.courierFeeInsidePaisa" : "online.courierFeeOutsidePaisa",
    input.branchId,
    database,
  );
}

export async function evaluate(
  database: DbOrTx,
  context: AuthedContext,
  customerId: string,
  input: CheckoutInput,
  now: Date,
): Promise<Evaluation> {
  const problems: Problem[] = [];
  const speed: DeliverySpeed =
    input.fulfilment === "delivery" ? (input.speed ?? "scheduled") : "scheduled";
  const add = (code: CheckoutProblem, message: string, variantId?: string) =>
    problems.push(variantId ? { code, message, variantId } : { code, message });
  const empty = (): Evaluation => ({
    quote: {
      branchId: input.branchId,
      lines: [],
      zone: null,
      slot: null,
      subtotalPaisa: 0,
      discountPaisa: 0,
      deliveryFeePaisa: 0,
      pointsRedeemed: 0,
      pointsValuePaisa: 0,
      vatPaisa: 0,
      totalPaisa: 0,
      savings: { promotionPaisa: 0, couponPaisa: 0 },
      pointsEarned: 0,
      problems,
      canPlace: false,
    },
    priced: null,
    zone: null,
    slot: null,
  });

  if (!(await isOnline(input.branchId, database))) {
    add("branch_offline", "This branch does not take online orders");
    return empty();
  }
  // ONL-14 (D-170): paying online needs a gateway the branch offers and this server has.
  if (
    input.paymentMethod === "online" &&
    (await onlinePayments.gatewaysOf(input.branchId, database)).length === 0
  ) {
    add("online_payment_unavailable", "This branch does not take online payment");
  }
  const lines =
    input.lines?.map((line) => ({ id: newId(), ...line })) ??
    (await storeRepository.findCart(database, customerId))?.lines ??
    [];
  if (lines.length === 0) {
    add("empty_cart", "Your cart is empty");
    return empty();
  }

  // Lines: sold online here and in stock (ONL-04).
  const variantIds = lines.map((line) => line.variantId);
  const [offer, facts] = await Promise.all([
    branchOffer(database, input.branchId, variantIds, now),
    storeRepository.variantFacts(database, variantIds),
  ]);
  for (const line of lines) {
    const item = offer.items.get(line.variantId);
    const name = facts.get(line.variantId)?.productName ?? "A product";
    if (!item || !facts.get(line.variantId)?.isOnline || item.saleBlockedReason) {
      add("unavailable", `${name} is not sold online at this branch`, line.variantId);
      continue;
    }
    const available = offer.stock.get(line.variantId)?.availableQty ?? 0;
    if (available < line.qtyMilli) {
      add(
        "out_of_stock",
        available > 0 ? `Only part of ${name} is available` : `${name} is out of stock`,
        line.variantId,
      );
    }
  }

  // Where it goes (ONL-03, ONL-18) and when (ONL-02, ONL-20).
  let zone: StoreZoneDto | null = null;
  let courierFee: number | null = null;
  if (input.fulfilment === "delivery") {
    const zones = (await storeRepository.zonesOf(database, [input.branchId])).map(zoneDto);
    zone = input.address ? zoneServing(zones, input.address) : null;
    if (!zone) add("zone_not_served", "This branch does not deliver to that area");
  } else if (input.fulfilment === "courier") {
    courierFee = await courierFeeOf(database, input, add);
    // CAT-23 (D-190): no liquid, glass, chilled or frozen items by courier, unless allowed.
    const allowed = await getSetting("online.courierAllowedHazards", input.branchId, database);
    lines.forEach((line) => {
      const fact = facts.get(line.variantId);
      if (!fact) return;
      const reasons = courierBlockReasons(courierFactsOf(fact), allowed);
      if (reasons.length > 0) {
        add(
          "courier_unsafe",
          `${fact.productName} cannot go by courier (${reasons
            .map((reason) => COURIER_BLOCK_REASON_LABELS[reason].toLowerCase())
            .join(", ")}); choose delivery or pickup, or remove it`,
          line.variantId,
        );
      }
    });
  } else if (!(await getSetting("online.pickupEnabled", input.branchId, database))) {
    add("pickup_unavailable", "This branch does not offer pickup");
  }
  let slot: StoreSlotDto | null = null;
  const open = await openSlots(input.branchId, undefined, now, database);
  const branchSlots = await storeRepository.slotsOf(database, input.branchId);
  if (input.slotId && input.slotDate) {
    slot = open.find((row) => row.slotId === input.slotId && row.date === input.slotDate) ?? null;
    if (!slot) add("slot_closed", "That delivery slot is closed or does not exist");
    else if (slot.remaining <= 0) add("slot_full", "That delivery slot is full");
  } else if (input.fulfilment === "delivery" && speed === "scheduled" && branchSlots.length > 0) {
    add("slot_required", "Choose a delivery slot");
  }

  // ONL-21: express and next-day delivery where the zone offers them; ONL-20: when to expect it.
  let feePaisa = zone?.feePaisa ?? 0;
  let etaAt: Date | null = null;
  if (input.fulfilment === "delivery" && zone) {
    if (speed === "express") {
      if (!zone.express) add("speed_unavailable", "Express delivery is not offered in this area");
      else {
        feePaisa = addPaisa(paisa(zone.feePaisa), paisa(zone.express.surchargePaisa));
        etaAt = new Date(now.getTime() + zone.express.minutes * 60_000);
      }
    } else if (speed === "next_day") {
      if (!zone.nextDay) add("speed_unavailable", "Next-day delivery is not offered in this area");
      // Tomorrow, by the evening (21:00 Asia/Dhaka).
      else etaAt = slotStart(addBusinessDays(businessDateOf(now), 1), "21:00");
    } else if (slot) {
      etaAt = slotStart(slot.date, slot.endTime);
    }
  }

  // Prices, offers, coupons, points, fee — the engine (channel online).
  const promotions = await snapshot.pricingPromotions(database, {
    branchId: input.branchId,
    now,
    until: now,
    customerId,
  });
  const { items, limitPeriods } = await snapshot.pricingItems(database, {
    branchId: input.branchId,
    variantIds: [...new Set([...variantIds, ...rewardVariantIds(promotions)])],
    today: businessDateOf(now),
    withStock: false,
  });
  const customer = await snapshot.pricingCustomer(database, {
    customerId,
    branchId: input.branchId,
    today: businessDateOf(now),
    limitPeriods,
  });
  if (!customer) throw new AppError("FORBIDDEN", "Your customer account is not active");
  const coupons = await snapshot.pricingCoupons(database, input.couponCodes, customerId);
  const rules = await snapshot.pricingRules(database, {
    branchId: input.branchId,
    // Orders take no manual discounts, whoever keys them.
    userId: context.actor.type === "customer" ? context.actor.id : null,
  });
  if (input.replacement) feePaisa = 0;
  const charges =
    zone && !input.replacement ? [await deliveryCharge(zone.id, feePaisa, database)] : [];
  if (courierFee !== null && !input.replacement) {
    charges.push(await deliveryCharge(input.branchId, courierFee, database, COURIER_CHARGE_NAME));
  }
  const priceWith = (payments: CartPayment[]): PricingResult =>
    priceCart(
      {
        branchId: input.branchId,
        channel: "online",
        at: now.toISOString(),
        customerId,
        lines: lines.map((line) => ({
          id: line.id,
          variantId: line.variantId,
          qtyMilli: line.qtyMilli,
        })),
        charges,
        couponCodes: input.couponCodes,
        payments,
      },
      { items, promotions, coupons, customer },
      rules,
    );
  let priced: PricingResult;
  try {
    const points: CartPayment[] =
      input.pointsToRedeem > 0 ? [{ method: "points", points: input.pointsToRedeem }] : [];
    priced = priceWith(points);
    if (input.paymentMethod === "credit") {
      // ONL-11: the rest goes on the customer's approved credit account.
      const due = priced.totals.balanceDuePaisa;
      priced = priceWith(due > 0 ? [...points, { method: "credit", amountPaisa: due }] : points);
    }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    add("pricing", error.message);
    return { ...empty(), zone, slot };
  }
  for (const issue of priced.issues) {
    // Warnings inform; errors block, and approvals cannot be given online.
    if (issue.severity === "warning") continue;
    const credit = issue.code.startsWith("CREDIT");
    add(
      credit ? "credit_not_allowed" : "pricing",
      issue.message,
      issue.lineId ? lines.find((line) => line.id === issue.lineId)?.variantId : undefined,
    );
  }
  const itemsNet = subtractPaisa(paisa(priced.totals.netPaisa), paisa(priced.totals.chargesPaisa));
  if (zone && !input.replacement && itemsNet < zone.minOrderPaisa) {
    add("below_minimum", `Orders to ${zone.name} must be at least the zone's minimum`);
  }

  const pointsValue = priced.totals.pointsRedeemedValuePaisa;
  return {
    quote: {
      branchId: input.branchId,
      lines: priced.lines.map((line) => ({
        variantId: line.variantId,
        name: line.name,
        qtyMilli: line.qtyMilli,
        unitPricePaisa: line.unitPricePaisa,
        grossPaisa: line.grossPaisa,
        discountPaisa: addPaisa(paisa(line.lineDiscountPaisa), paisa(line.billDiscountPaisa)),
        netPaisa: line.netPaisa,
      })),
      zone,
      slot,
      subtotalPaisa: priced.totals.subtotalPaisa,
      discountPaisa: priced.totals.discountPaisa,
      deliveryFeePaisa: priced.totals.chargesPaisa,
      pointsRedeemed: priced.totals.pointsRedeemed,
      pointsValuePaisa: pointsValue,
      vatPaisa: priced.totals.vatPaisa,
      totalPaisa: subtractPaisa(paisa(priced.totals.netPaisa), paisa(pointsValue)),
      savings: {
        promotionPaisa: priced.savings.promotionPaisa,
        couponPaisa: priced.savings.couponPaisa,
      },
      pointsEarned: priced.points.earned,
      speed,
      etaAt: etaAt?.toISOString() ?? null,
      deliveryVatPaisa: addPaisa(
        ...priced.charges
          .filter((charge) => charge.type === "delivery")
          .map((charge) => paisa(charge.vatPaisa)),
      ),
      deliveryVatRateBp:
        priced.charges.find((charge) => charge.type === "delivery" && charge.vatPaisa > 0)
          ?.vatRateBp ?? 0,
      problems,
      canPlace: problems.length === 0,
    },
    priced,
    zone,
    slot,
  };
}

export async function quote(context: AuthedContext, input: CheckoutInput): Promise<StoreQuoteDto> {
  const customerId = await customerOf(context);
  return (await evaluate(db, context, customerId, input, new Date())).quote;
}

function orderDto(
  found: NonNullable<Awaited<ReturnType<typeof storeRepository.findOrder>>>,
  branch: { id: string; code: string; name: string },
  names: Map<string, string>,
  slot: { startTime: string; endTime: string } | null,
  deliveryVat: { deliveryVatRateBp: number; deliveryVatPaisa: number },
  onlinePayment: OrderOnlinePaymentDto | null,
  rider: NonNullable<StoreOrderDto["rider"]> | null,
  problems: Awaited<ReturnType<typeof reportableOf>> = null,
): StoreOrderDto {
  const { order, items } = found;
  return {
    id: order.id,
    number: order.number,
    status: order.status,
    branch,
    fulfilment: order.fulfilment,
    paymentMethod: order.paymentMethod,
    onlinePayment,
    address: (order.address as StoreAddress | null) ?? null,
    slotDate: order.slotDate,
    slot,
    items: items.map((item) => ({
      id: item.id,
      variantId: item.variantId,
      name: names.get(item.variantId) ?? "",
      qtyMilli: item.qtyMilli,
      unitPricePaisa: item.unitPricePaisa,
      lineTotalPaisa: item.lineTotalPaisa,
      substitution: item.substitution ?? order.substitutionPreference,
      substitute: item.substituteVariantId
        ? { variantId: item.substituteVariantId, name: names.get(item.substituteVariantId) ?? "" }
        : null,
      deliveredQtyMilli: problems?.lines.get(item.id)?.delivered ?? null,
      reportableQtyMilli: problems?.lines.get(item.id)?.reportable ?? 0,
      fresh: problems?.lines.get(item.id)?.fresh ?? false,
    })),
    substitutionPreference: order.substitutionPreference,
    speed: order.speed,
    etaAt: order.etaAt?.toISOString() ?? null,
    ...deliveryVat,
    subtotalPaisa: order.subtotalPaisa,
    discountPaisa: order.discountPaisa,
    deliveryFeePaisa: order.deliveryFeePaisa,
    pointsValuePaisa: order.pointsValuePaisa,
    totalPaisa: order.totalPaisa,
    note: order.note,
    placedAt: order.placedAt.toISOString(),
    rider,
    trackingUrl: trackUrl(order.id),
    scheduleId: order.scheduleId,
    problemWindow: problems?.window ?? null,
    deliveredAt: order.deliveredAt?.toISOString() ?? null,
  };
}

export async function orderOf(customerId: string, orderId: string): Promise<StoreOrderDto> {
  const found = await storeRepository.findOrder(db, orderId);
  // Another customer's order is "not found" (docs/06 §3).
  if (!found || found.order.customerId !== customerId) throw notFound("Order");
  const [branch] = (await storeRepository.activeBranches(db)).filter(
    (row) => row.id === found.order.branchId,
  );
  const facts = await storeRepository.variantFacts(db, [
    ...new Set(
      found.items.flatMap((item) =>
        item.substituteVariantId ? [item.variantId, item.substituteVariantId] : [item.variantId],
      ),
    ),
  ]);
  const slotRow = found.order.slotId
    ? await storeRepository.findSlot(db, found.order.slotId)
    : undefined;
  return orderDto(
    found,
    branch
      ? { id: branch.id, code: branch.code, name: branch.name }
      : { id: found.order.branchId, code: "", name: "" },
    new Map([...facts.entries()].map(([id, fact]) => [id, fact.productName])),
    slotRow
      ? { startTime: slotRow.startTime.slice(0, 5), endTime: slotRow.endTime.slice(0, 5) }
      : null,
    await deliveryVatOf(found.order),
    (await onlinePayments.onlinePaymentsOf(db, [found.order])).get(found.order.id) ?? null,
    await riderForCustomer(found.order),
    await reportableOf(db, found.order, found.items, new Date()),
  );
}

/** ONL-02: places the order. Idempotent on `id`. */
export async function checkout(
  context: AuthedContext,
  body: CheckoutInput & { id: string },
): Promise<{ order: StoreOrderDto; created: boolean }> {
  const customerId = await customerOf(context);
  const existing = await storeRepository.findOrder(db, body.id);
  if (existing) {
    if (existing.order.customerId !== customerId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "Another order has this id");
    }
    return { order: await orderOf(customerId, body.id), created: false };
  }
  const now = new Date();
  // ONL-25: the customer's own orders come from the web storefront or the app (mobile session).
  const session = await findSession(db, context.actor.sessionId);
  const source = session?.client === "mobile" ? "app" : "web";
  await db.transaction(async (tx) => {
    if (body.slotId) await storeRepository.lockSlot(tx, body.slotId);
    const {
      quote: result,
      priced,
      zone,
      slot,
    } = await evaluate(tx, context, customerId, body, now);
    if (!result.canPlace || !priced) {
      throw ruleError(BUSINESS_RULES.CHECKOUT_BLOCKED, "This order cannot be placed as it is", {
        problems: result.problems,
      });
    }
    const customer = await findCustomer(tx, customerId);
    if (!customer) throw notFound("Customer");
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
      quote: result,
      zone,
      slot,
      now,
      enteredBy: null,
      source,
      substitutions: new Map(
        ((await storeRepository.findCart(tx, customerId))?.lines ?? []).flatMap((line) =>
          line.substitution ? [[line.variantId, line.substitution] as const] : [],
        ),
      ),
    });
    await storeRepository.clearCart(tx, customerId);
    await audit.record(tx, context, {
      action: "order.placed",
      entityType: "order",
      entityId: body.id,
      branchId: body.branchId,
      after: {
        number,
        totalPaisa: result.totalPaisa,
        fulfilment: body.fulfilment,
        paymentMethod: body.paymentMethod,
        contact: maskPhone(customer.phone ?? ""),
      },
    });
  });
  return { order: await orderOf(customerId, body.id), created: true };
}

/** Writes the order, its lines and its first event (used by checkout and, in 5.5, staff entry). */
export async function placeOrder(
  tx: Tx,
  input: {
    id: string;
    number: string;
    input: CheckoutInput;
    customer: { id: string; name: string; phone: string | null };
    priced: PricingResult;
    quote: StoreQuoteDto;
    zone: StoreZoneDto | null;
    slot: StoreSlotDto | null;
    now: Date;
    enteredBy: string | null;
    source?: OrderSource;
    /** ONL-17 (D-172): the schedule that placed it. */
    scheduleId?: string;
    /** ONL-19: the products' own choices, by variant (from the cart or the staff lines). */
    substitutions?: ReadonlyMap<string, SubstitutionPreference>;
  },
): Promise<void> {
  const { priced, quote: result } = input;
  await storeRepository.insertOrder(
    tx,
    {
      id: input.id,
      number: input.number,
      branchId: input.input.branchId,
      customerId: input.customer.id,
      contactName: input.input.contactName ?? input.customer.name,
      contactPhone: input.customer.phone ?? "",
      fulfilment: input.input.fulfilment,
      address: input.input.fulfilment === "pickup" ? null : { ...input.input.address },
      zoneId: input.zone?.id ?? null,
      slotId: input.slot?.slotId ?? null,
      slotDate: input.slot?.date ?? null,
      status: "placed",
      source: input.source ?? "web",
      paymentMethod: input.input.paymentMethod,
      substitutionPreference: input.input.substitutionPreference ?? "call_me",
      speed: result.speed ?? "scheduled",
      etaAt: result.etaAt ? new Date(result.etaAt) : null,
      ...(input.input.fulfilment === "pickup"
        ? {}
        : commerceDeadlines(input.now, {
            handoverHours: await getSetting("online.handoverHours", undefined, tx),
            // Zones are the branch's own area; courier parcels go out of it (ONL-18, D-171).
            deliveryDays: await getSetting(
              input.input.fulfilment === "courier"
                ? "online.deliveryDaysOther"
                : "online.deliveryDaysLocal",
              undefined,
              tx,
            ),
          })),
      subtotalPaisa: priced.totals.subtotalPaisa,
      discountPaisa: priced.totals.discountPaisa,
      deliveryFeePaisa: priced.totals.chargesPaisa,
      pointsRedeemed: priced.totals.pointsRedeemed,
      pointsValuePaisa: result.pointsValuePaisa,
      totalPaisa: result.totalPaisa,
      couponCode: input.input.couponCodes[0] ?? null,
      note: input.input.note ?? null,
      placedAt: input.now,
      // ONL-14 (D-170): unpaid after this, the order is cancelled.
      onlinePayBy:
        input.input.paymentMethod === "online"
          ? new Date(
              input.now.getTime() +
                (await getSetting("payments.onlinePaymentMinutes", input.input.branchId, tx)) *
                  MS_PER_MINUTE,
            )
          : null,
      enteredBy: input.enteredBy,
      scheduleId: input.scheduleId ?? null,
    },
    priced.lines.map((line, index) => ({
      id: newId(),
      orderId: input.id,
      lineNo: index + 1,
      variantId: line.variantId,
      qtyMilli: line.qtyMilli,
      unitPricePaisa: line.unitPricePaisa,
      lineTotalPaisa: line.grossPaisa,
      substitution: input.substitutions?.get(line.variantId) ?? null,
    })),
    { id: newId(), orderId: input.id, status: "placed", actorId: input.enteredBy, at: input.now },
  );
}

// ---------------------------------------------------------------------------------------------
// ONL-09: order history and reorder

export async function myOrders(
  context: AuthedContext,
  query: { page: number; pageSize: number },
): Promise<{ rows: StoreOrderDto[]; total: number }> {
  const customerId = await customerOf(context);
  const { ids, total } = await storeRepository.ordersOfCustomer(db, customerId, {
    limit: query.pageSize,
    offset: (query.page - 1) * query.pageSize,
  });
  const rows: StoreOrderDto[] = [];
  for (const id of ids) rows.push(await orderOf(customerId, id));
  return { rows, total };
}

/** Puts an earlier order's products back in the cart (what is still sold online). */
export async function reorder(context: AuthedContext, orderId: string): Promise<StoreCartDto> {
  const customerId = await customerOf(context);
  const found = await storeRepository.findOrder(db, orderId);
  if (!found || found.order.customerId !== customerId) throw notFound("Order");
  const facts = await storeRepository.variantFacts(db, [
    ...new Set(
      found.items.flatMap((item) =>
        item.substituteVariantId ? [item.variantId, item.substituteVariantId] : [item.variantId],
      ),
    ),
  ]);
  const lines = new Map<string, number>();
  for (const item of found.items) {
    if (!facts.get(item.variantId)?.isOnline) continue;
    lines.set(item.variantId, (lines.get(item.variantId) ?? 0) + item.qtyMilli);
  }
  return putCart(context, {
    branchId: found.order.branchId,
    lines: [...lines].map(([variantId, qtyMilli]) => ({ variantId, qtyMilli })),
  });
}
