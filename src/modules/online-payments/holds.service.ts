/**
 * ONL-23 (D-206): pre-authorised order payments. The customer's payment is held at checkout
 * (`intents.startPayment`); at packing what the picked order comes to is taken from the hold
 * (`captureForOrder`, before the sale is written) and whatever is not taken is released. Holds no
 * longer wanted — order cancelled, not needed, or past `payments.authorizationHoldHours` — are
 * released by the payment job (`releaseDue`).
 */
import {
  BUSINESS_RULES,
  paisa,
  PAYMENT_GATEWAY_LABELS,
  subtractPaisa,
  type Paisa,
  type PaymentGateway,
} from "@supershop/shared";
import { db } from "../../db/client";
import { ruleError } from "../../lib/errors";
import { logger } from "../../lib/logger";
import { systemContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { gatewayOf, GatewayUnavailableError, type HeldPayment } from "../integrations/payments";
import { notify } from "../notifications/notify";
import type { OrderRow } from "../orders/orders.repository";
import * as ordersRepository from "../orders/orders.repository";
import { getSetting } from "../org/settings.service";
import { settle } from "./intents.service";
import * as repository from "./online-payments.repository";
import type { IntentRow } from "./online-payments.repository";

const RELEASE_BATCH = 100;
const MS_PER_HOUR = 3_600_000;
const FAILURE_REASON_MAX = 200;

function heldPayment(intent: IntentRow): HeldPayment {
  return {
    reference: intent.reference,
    providerPaymentId: intent.providerPaymentId,
    transactionId: intent.transactionId ?? "",
    authorizedPaisa: intent.authorizedPaisa ?? intent.amountPaisa,
  };
}

function providerFor(intent: IntentRow) {
  const provider = gatewayOf(intent.provider as PaymentGateway);
  const authorizations = provider?.authorizations;
  if (!authorizations) {
    throw ruleError(
      BUSINESS_RULES.PAYMENT_PROVIDER_UNAVAILABLE,
      `${PAYMENT_GATEWAY_LABELS[intent.provider as PaymentGateway]} is not set up to take held payments`,
    );
  }
  return authorizations;
}

/** The hold could not be taken: nothing is held any more, and the order waits for its payment. */
async function captureFailed(intent: IntentRow, reason: string, now: Date): Promise<never> {
  await db.transaction(async (tx) => {
    const row = await repository.lockIntent(tx, intent.id);
    if (row?.status !== "authorized") return;
    await repository.updateIntent(tx, row.id, {
      status: "failed",
      failureReason: `The hold could not be taken: ${reason}`.slice(0, FAILURE_REASON_MAX),
      closedAt: now,
      voidedAt: now,
    });
    await audit.record(tx, systemContext(`payment-capture:${row.id}`), {
      action: "payment_intent.failed",
      entityType: "payment_intent",
      entityId: row.id,
      branchId: row.branchId,
      after: { reason, capture: true },
    });
  });
  throw ruleError(
    BUSINESS_RULES.ORDER_PAYMENT_PENDING,
    `The held payment could not be taken (${reason}). Send the pay link again, or collect on delivery.`,
    { intentId: intent.id },
  );
}

/** Takes one hold: `amountPaisa`, or the whole hold where the gateway cannot take part of it. */
async function captureOne(intent: IntentRow, wantedPaisa: number, now: Date): Promise<number> {
  const authorizations = providerFor(intent);
  const held = heldPayment(intent);
  const amount = authorizations.partialCapture ? wantedPaisa : held.authorizedPaisa;
  let check;
  try {
    check = await authorizations.capture(held, amount);
  } catch (error) {
    if (!(error instanceof GatewayUnavailableError)) throw error;
    logger.warn({ intentId: intent.id, reason: error.message }, "hold not taken");
    throw ruleError(
      BUSINESS_RULES.PAYMENT_PROVIDER_UNAVAILABLE,
      `${PAYMENT_GATEWAY_LABELS[intent.provider as PaymentGateway]} is not answering; pack again in a moment`,
    );
  }
  if (check.status === "failed") return captureFailed(intent, check.reason, now);
  if (check.status !== "paid") {
    throw ruleError(
      BUSINESS_RULES.PAYMENT_PROVIDER_UNAVAILABLE,
      "The gateway has not confirmed the payment yet; pack again in a moment",
    );
  }
  await settle(intent.id, check, "provider_query", now);
  return check.amountPaisa;
}

/**
 * Packing: takes what the order comes to (`duePaisa`) from its holds, oldest first. Called
 * before the packing transaction, as a gateway call never runs inside one; what is taken
 * becomes the order's prepayment, which packing then uses (anything over the holds is cash on
 * delivery). Holds not needed are released after packing.
 */
export async function captureForOrder(
  order: OrderRow,
  duePaisa: number,
  now = new Date(),
): Promise<void> {
  const holds = (await repository.intentsOfOrders(db, [order.id]))
    .filter((intent) => intent.status === "authorized")
    .sort((a, b) => (a.authorizedAt?.getTime() ?? 0) - (b.authorizedAt?.getTime() ?? 0));
  await holds.reduce<Promise<Paisa>>(
    async (pending, intent) => {
      const left = await pending;
      if (left <= 0) return left;
      const held = intent.authorizedPaisa ?? intent.amountPaisa;
      const taken = await captureOne(intent, Math.min(left, held), now);
      return subtractPaisa(left, paisa(Math.min(left, taken)));
    },
    Promise.resolve(paisa(duePaisa)),
  );
}

/** True when the order has a hold to take at packing. */
export async function hasHolds(orderId: string): Promise<boolean> {
  const intents = await repository.intentsOfOrders(db, [orderId]);
  return intents.some((intent) => intent.status === "authorized");
}

async function lapse(id: string, now: Date): Promise<void> {
  await db.transaction(async (tx) => {
    const row = await repository.lockIntent(tx, id);
    if (row?.status !== "authorized") return;
    await repository.updateIntent(tx, row.id, {
      status: "expired",
      closedAt: now,
      failureReason: "The hold lapsed before packing",
    });
    const order = row.orderId ? await ordersRepository.lockOrder(tx, row.orderId) : undefined;
    if (!order || order.status === "cancelled" || order.saleId) return;
    await notify(tx, {
      audience: { roleKey: "manager" },
      branchId: order.branchId,
      type: "order.payment_hold_lapsed",
      title: `Order ${order.number}: the payment hold lapsed — send the pay link again`,
      link: `/online-orders/${order.id}`,
      data: { orderId: order.id, intentId: row.id },
      key: `order.payment_hold_lapsed:${row.id}`,
    });
  });
}

async function release(intent: IntentRow, now: Date): Promise<boolean> {
  try {
    await providerFor(intent).release(heldPayment(intent));
  } catch (error) {
    logger.warn(
      { intentId: intent.id, reason: error instanceof Error ? error.message : "error" },
      "hold not released; retried on the next run",
    );
    return false;
  }
  await db.transaction(async (tx) => {
    const row = await repository.lockIntent(tx, intent.id);
    if (!row || row.voidedAt) return;
    await repository.updateIntent(tx, row.id, { voidedAt: now });
    await audit.record(tx, systemContext(`payment-release:${row.id}`), {
      action: "payment_intent.voided",
      entityType: "payment_intent",
      entityId: row.id,
      branchId: row.branchId,
      after: { authorizedPaisa: row.authorizedPaisa, status: row.status },
    });
  });
  return true;
}

/** The payment job: lapses holds past their time, then releases every hold not wanted. */
export async function releaseDue(now = new Date()): Promise<{ lapsed: number; released: number }> {
  const hours = await getSetting("payments.authorizationHoldHours");
  const lapsed = await repository.lapsedHolds(
    db,
    new Date(now.getTime() - hours * MS_PER_HOUR),
    RELEASE_BATCH,
  );
  await Promise.all(lapsed.map((row) => lapse(row.id, now)));
  const due = await repository.holdsToRelease(db, RELEASE_BATCH);
  const results = await Promise.all(due.map((intent) => release(intent, now)));
  return { lapsed: lapsed.length, released: results.filter(Boolean).length };
}
