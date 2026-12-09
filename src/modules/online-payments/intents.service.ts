/**
 * Payment intents (task 7.8, INT-01, INT-02, ONL-14, POS-25, D-170).
 *
 * POS: the counter asks for a dynamic Bangla QR for the bill's amount; the customer's app pays it;
 * the acquirer's signed callback (or the cashier, with the transaction id the app shows) marks it
 * paid; the bill then takes it as its `bangla_qr` payment — once, at this branch, for exactly
 * that amount.
 *
 * Online orders: an order to be paid online waits in `placed` until paid. The customer opens the
 * signed pay link, picks a gateway and pays there; whatever the browser says, only the gateway's
 * own answer (execute / verify / validate) marks the attempt paid. A paid attempt is posted
 * (gateway receipts ↔ online order prepayments); packing uses it as the sale's `online` payment;
 * anything not used — the order was cancelled, billed for less, paid twice, paid late or for the
 * wrong amount — goes back through the gateway (refunds, `refunds.service.ts`).
 */
import { isEnabled } from "../platform/feature-flags.service";
import { randomBytes } from "node:crypto";
import {
  addPaisa,
  BUSINESS_RULES,
  buildEmvQr,
  type BanglaQrMerchant,
  businessDateOf,
  CONFLICT_REASONS,
  PAYMENT_GATEWAY_LABELS,
  PAYMENT_INTENT_PROVIDER_LABELS,
  formatBDT,
  paisa,
  subtractPaisa,
  type CollectionMethod,
  type OrderOnlinePaymentDto,
  type PaymentIntentProvider,
  type PaymentGateway,
  type PaymentIntentDto,
  type PaymentIntentStatus,
  type PaymentRefundDto,
  type PaymentRefundReason,
  type PublicOrderPaymentDto,
  type createQrIntentBodySchema,
  type paymentIntentListQuerySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { paymentIntents, paymentRefunds } from "../../db/schema";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { logger } from "../../lib/logger";
import { pageWindow } from "../../lib/pagination";
import { systemContext, type AuthedContext, type RequestContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, isBranchVisible } from "../inventory/scope";
import {
  configuredGateways,
  gatewayOf,
  GatewayUnavailableError,
  type PaymentCheck,
} from "../integrations/payments";
import { notify } from "../notifications/notify";
import { bookRemotePayment, lockOwed } from "../credit/remote-payments";
import * as storeCredit from "../customers/store-credit.service";
import * as ordersRepository from "../orders/orders.repository";
import type { OrderRow } from "../orders/orders.repository";
import * as terminalsRepository from "../org/terminals.repository";
import { assertMethodsEnabled, getSetting } from "../org/settings.service";
import { shopName } from "../sms/sms.service";
import * as disputesRepository from "./disputes.repository";
import * as repository from "./online-payments.repository";
import type { IntentRow, RefundRow } from "./online-payments.repository";
import { holdAmountOf } from "./hold-amount";
import { notifyUrl, payUrl, readPayToken, repaymentResultUrl, returnUrl } from "./pay-links";

/** Crockford base 32: no I, L, O or U, so a reference read aloud is not misheard. */
const REFERENCE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const REFERENCE_LENGTH = 13;
const MS_PER_MINUTE = 60_000;
const EXPIRY_BATCH = 200;
/** Refunds shown with the payments of one page. */
const REFUNDS_PER_PAGE = 1000;
/** An order paid online without a pay-by time (never expected) gets this long. */
const DEFAULT_PAY_MINUTES = 30;
const FAILURE_REASON_MAX = 200;
/** States in which the money arrived (whatever happened to it since). */
const PAID_STATES: ReadonlySet<PaymentIntentStatus> = new Set([
  "paid",
  "partially_refunded",
  "refunded",
]);
const OPEN_STATES: ReadonlySet<PaymentIntentStatus> = new Set(["created", "pending"]);

/** `P` + 13 random base-32 characters: fits Nagad's 20-character order id and the QR's 25. */
export function newReference(): string {
  const bytes = randomBytes(REFERENCE_LENGTH);
  return `P${[...bytes].map((byte) => REFERENCE_ALPHABET.charAt(byte % REFERENCE_ALPHABET.length)).join("")}`;
}

export function isPaid(intent: Pick<IntentRow, "status">): boolean {
  return PAID_STATES.has(intent.status);
}

/** Money of a paid attempt neither used by a sale nor refunded. */
export function unappliedOf(intent: IntentRow): number {
  if (!isPaid(intent)) return 0;
  return subtractPaisa(
    paisa(intent.amountPaisa),
    addPaisa(paisa(intent.appliedPaisa), paisa(intent.refundedPaisa)),
  );
}

// DTOs -------------------------------------------------------------------------------------------

type RefundListed = Awaited<ReturnType<typeof repository.listRefunds>>["rows"][number];

export function refundDto(row: RefundListed): PaymentRefundDto {
  const refund = row.refund;
  return {
    id: refund.id,
    intentId: refund.intentId,
    provider: row.provider,
    branch: { id: refund.branchId, code: row.branchCode, name: row.branchName },
    order: row.orderId ? { id: row.orderId, number: row.orderNumber ?? "" } : null,
    amountPaisa: refund.amountPaisa,
    reason: refund.reason,
    note: refund.note,
    status: refund.status,
    providerRef: refund.providerRef,
    attempts: refund.attempts,
    lastError: refund.lastError,
    saleReturnId: refund.saleReturnId,
    requestedBy: refund.requestedBy
      ? { id: refund.requestedBy, name: row.requestedByName ?? "" }
      : null,
    createdAt: refund.createdAt.toISOString(),
    completedAt: refund.completedAt?.toISOString() ?? null,
  };
}

async function refundsOfIntents(database: DbOrTx, intentIds: readonly string[]) {
  if (intentIds.length === 0) return new Map<string, PaymentRefundDto[]>();
  const { rows } = await repository.listRefunds(
    database,
    inArray(paymentRefunds.intentId, [...intentIds]),
    [asc(paymentRefunds.createdAt)],
    { limit: REFUNDS_PER_PAGE, offset: 0 },
  );
  return rows.reduce((byIntent, row) => {
    byIntent.set(row.refund.intentId, [
      ...(byIntent.get(row.refund.intentId) ?? []),
      refundDto(row),
    ]);
    return byIntent;
  }, new Map<string, PaymentRefundDto[]>());
}

type IntentListed = Awaited<ReturnType<typeof repository.listIntents>>["rows"][number];

function intentDto(row: IntentListed, refunds: readonly PaymentRefundDto[]): PaymentIntentDto {
  const intent = row.intent;
  return {
    id: intent.id,
    provider: intent.provider,
    purpose: intent.purpose,
    branch: { id: intent.branchId, code: row.branchCode, name: row.branchName },
    terminalId: intent.terminalId,
    order: intent.orderId ? { id: intent.orderId, number: row.orderNumber ?? "" } : null,
    saleId: intent.saleId,
    amountPaisa: intent.amountPaisa,
    appliedPaisa: intent.appliedPaisa,
    refundedPaisa: intent.refundedPaisa,
    authorizedPaisa: intent.authorizedPaisa,
    authorizedAt: intent.authorizedAt?.toISOString() ?? null,
    voidedAt: intent.voidedAt?.toISOString() ?? null,
    status: intent.status,
    reference: intent.reference,
    qrPayload: intent.qrPayload,
    redirectUrl: intent.redirectUrl,
    transactionId: intent.transactionId,
    confirmedVia: intent.confirmedVia,
    confirmedBy: intent.confirmedBy
      ? { id: intent.confirmedBy, name: row.confirmedByName ?? "" }
      : null,
    failureReason: intent.failureReason,
    settlementId: intent.settlementId,
    expiresAt: intent.expiresAt.toISOString(),
    paidAt: intent.paidAt?.toISOString() ?? null,
    createdAt: intent.createdAt.toISOString(),
    refunds,
  };
}

const SORT_COLUMNS = {
  amountPaisa: paymentIntents.amountPaisa,
  paidAt: paymentIntents.paidAt,
  createdAt: paymentIntents.createdAt,
} as const;

function scopeOf(context: AuthedContext): SQL | undefined {
  const scope = context.actor.branchIds;
  if (scope === "all") return undefined;
  return scope.size === 0
    ? eq(paymentIntents.id, "00000000-0000-0000-0000-000000000000")
    : inArray(paymentIntents.branchId, [...scope]);
}

export async function get(context: AuthedContext, id: string): Promise<PaymentIntentDto> {
  const { rows } = await repository.listIntents(
    db,
    and(eq(paymentIntents.id, id), scopeOf(context)),
    [],
    { limit: 1, offset: 0 },
  );
  const [row] = rows;
  if (!row) throw notFound("Payment");
  const refunds = await refundsOfIntents(db, [id]);
  return intentDto(row, refunds.get(id) ?? []);
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof paymentIntentListQuerySchema>,
): Promise<{ rows: PaymentIntentDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const where = and(
    scopeOf(context),
    query.branchId ? eq(paymentIntents.branchId, query.branchId) : undefined,
    query.provider ? eq(paymentIntents.provider, query.provider) : undefined,
    query.purpose ? eq(paymentIntents.purpose, query.purpose) : undefined,
    query.status ? eq(paymentIntents.status, query.status) : undefined,
    query.orderId ? eq(paymentIntents.orderId, query.orderId) : undefined,
    query.customerId ? eq(paymentIntents.customerId, query.customerId) : undefined,
    query.unsettled === "true"
      ? and(isNotNull(paymentIntents.paidAt), isNull(paymentIntents.settlementId))
      : undefined,
    query.unsettled === "false" ? isNotNull(paymentIntents.settlementId) : undefined,
    query.q ? eq(paymentIntents.reference, query.q.trim().toUpperCase()) : undefined,
    query.from
      ? gte(paymentIntents.createdAt, new Date(`${query.from}T00:00:00+06:00`))
      : undefined,
    query.to ? lt(paymentIntents.createdAt, new Date(`${query.to}T24:00:00+06:00`)) : undefined,
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const column = SORT_COLUMNS[query.sort.field];
  const { rows, total } = await repository.listIntents(db, where, [by(column)], pageWindow(query));
  const refunds = await refundsOfIntents(
    db,
    rows.map((row) => row.intent.id),
  );
  return { rows: rows.map((row) => intentDto(row, refunds.get(row.intent.id) ?? [])), total };
}

// Refund requests (inside the caller's transaction) -----------------------------------------------

/**
 * Takes `amountPaisa` of a paid attempt's unused money for a refund through its gateway, written
 * in the caller's transaction and sent by the refunds job after commit.
 */
export async function requestRefund(
  tx: Tx,
  context: RequestContext,
  input: {
    readonly intent: IntentRow;
    readonly amountPaisa: number;
    readonly reason: PaymentRefundReason;
    readonly note: string | null;
    readonly saleReturnId?: string | null;
    readonly refundId?: string;
  },
): Promise<RefundRow["id"]> {
  const { intent } = input;
  if (intent.provider === "bangla_qr") {
    throw ruleError(
      BUSINESS_RULES.PAYMENT_PROVIDER_UNAVAILABLE,
      "Bangla QR payments are refunded by the original method at the counter",
    );
  }
  if (input.amountPaisa <= 0 || input.amountPaisa > unappliedOf(intent)) {
    throw ruleError(
      BUSINESS_RULES.PAYMENT_REFUND_EXCEEDS,
      `At most ${formatBDT(paisa(unappliedOf(intent)))} of this payment can be refunded`,
      { unappliedPaisa: unappliedOf(intent) },
    );
  }
  // PAY-11 (D-203): what a payer disputes (open, or lost) cannot also be refunded.
  const disputed = await disputesRepository.heldOn(tx, intent.id);
  const left = intent.amountPaisa - intent.refundedPaisa - disputed;
  if (disputed > 0 && input.amountPaisa > left) {
    throw ruleError(
      BUSINESS_RULES.PAYMENT_REFUND_EXCEEDS,
      `${formatBDT(paisa(disputed))} of this payment is under dispute; at most ${formatBDT(paisa(Math.max(left, 0)))} can be refunded`,
      { disputedPaisa: disputed },
    );
  }
  const refunded = addPaisa(paisa(intent.refundedPaisa), paisa(input.amountPaisa));
  const status: PaymentIntentStatus =
    refunded === intent.amountPaisa ? "refunded" : "partially_refunded";
  await repository.updateIntent(tx, intent.id, { refundedPaisa: refunded, status });
  const id = input.refundId ?? newId();
  await repository.insertRefund(tx, {
    id,
    intentId: intent.id,
    branchId: intent.branchId,
    amountPaisa: input.amountPaisa,
    reason: input.reason,
    note: input.note,
    saleReturnId: input.saleReturnId ?? null,
    requestedBy: context.actor?.id ?? null,
  });
  await audit.record(tx, context, {
    action: "payment_refund.requested",
    entityType: "payment_refund",
    entityId: id,
    branchId: intent.branchId,
    after: {
      intentId: intent.id,
      provider: intent.provider,
      amountPaisa: input.amountPaisa,
      reason: input.reason,
    },
  });
  // Keep the caller's copy of the row in step (several refunds may come off one attempt).
  Object.assign(intent, { refundedPaisa: refunded, status });
  return id;
}

// Online orders (ONL-14) ------------------------------------------------------------------------

/** Gateways a branch offers: chosen in its settings and set up on this server. */
export async function gatewaysOf(branchId: string, database: DbOrTx = db) {
  const chosen = await getSetting("payments.onlineGateways", branchId, database);
  const ready = new Set(configuredGateways());
  return chosen.filter((gateway) => ready.has(gateway));
}

/** What gateways hold for the order (ONL-23), not yet taken. */
function heldOf(intents: readonly IntentRow[]): number {
  return addPaisa(
    ...intents
      .filter((intent) => intent.status === "authorized")
      .map((intent) => paisa(intent.authorizedPaisa ?? intent.amountPaisa)),
  );
}

function orderStatusOf(
  order: OrderRow,
  intents: readonly IntentRow[],
  now: Date,
): OrderOnlinePaymentDto["status"] {
  const paid = intents.some((intent) => isPaid(intent) && intent.amountPaisa > 0);
  const kept = intents
    .filter(isPaid)
    .reduce((sum, intent) => sum + intent.amountPaisa - intent.refundedPaisa, 0);
  if (order.status === "cancelled") return "cancelled";
  if (paid && (kept >= order.totalPaisa || order.saleId !== null)) return "paid";
  // ONL-23 (D-206): held for at least the order's total; taken at packing.
  if (kept + heldOf(intents) >= order.totalPaisa && heldOf(intents) > 0) return "held";
  if (order.onlinePayBy && order.onlinePayBy <= now) return "expired";
  return "awaiting";
}

/** What an order paid online stands at; null for other orders. */
export function onlinePaymentOf(
  order: OrderRow,
  intents: readonly IntentRow[],
  now = new Date(),
): OrderOnlinePaymentDto | null {
  if (order.paymentMethod !== "online") return null;
  const paid = intents.filter(isPaid);
  const status = orderStatusOf(order, intents, now);
  return {
    status,
    amountPaisa: order.totalPaisa,
    paidPaisa: addPaisa(...paid.map((intent) => paisa(intent.amountPaisa))),
    heldPaisa: heldOf(intents),
    appliedPaisa: addPaisa(...paid.map((intent) => paisa(intent.appliedPaisa))),
    refundedPaisa: addPaisa(...paid.map((intent) => paisa(intent.refundedPaisa))),
    payBy: order.onlinePayBy?.toISOString() ?? null,
    payUrl: status === "awaiting" ? payUrl(order.id) : null,
  };
}

export async function onlinePaymentsOf(
  database: DbOrTx,
  orders: readonly OrderRow[],
): Promise<Map<string, OrderOnlinePaymentDto | null>> {
  const online = orders.filter((order) => order.paymentMethod === "online");
  const intents = await repository.intentsOfOrders(
    database,
    online.map((order) => order.id),
  );
  return new Map(
    orders.map((order) => [
      order.id,
      onlinePaymentOf(
        order,
        intents.filter((intent) => intent.orderId === order.id),
      ),
    ]),
  );
}

/** ONL-14: an order paid online is not confirmed (or picked) until its payment is in. */
export async function assertOrderPaid(tx: Tx, order: OrderRow): Promise<void> {
  if (order.paymentMethod !== "online") return;
  const intents = await repository.lockIntentsOfOrder(tx, order.id);
  const status = orderStatusOf(order, intents, new Date());
  if (status !== "paid" && status !== "held") {
    throw ruleError(
      BUSINESS_RULES.ORDER_PAYMENT_PENDING,
      "This order is to be paid online and is not paid yet",
      { orderId: order.id },
    );
  }
}

/** Paid money of the order not yet used or refunded (locks its attempts). */
export async function prepaidAvailable(tx: Tx, orderId: string): Promise<number> {
  const intents = await repository.lockIntentsOfOrder(tx, orderId);
  return addPaisa(...intents.map((intent) => paisa(unappliedOf(intent))));
}

/**
 * Packing: `amountPaisa` of the prepayment becomes the sale's `online` payment (oldest payment
 * first); whatever is left of the prepayment goes back through the gateway.
 */
export async function applyToSale(
  tx: Tx,
  context: RequestContext,
  input: { readonly orderId: string; readonly saleId: string; readonly amountPaisa: number },
): Promise<void> {
  const intents = (await repository.lockIntentsOfOrder(tx, input.orderId)).filter(isPaid).reverse();
  let left = input.amountPaisa;
  for (const intent of intents) {
    const take = Math.min(left, unappliedOf(intent));
    if (take > 0) {
      const applied = addPaisa(paisa(intent.appliedPaisa), paisa(take));
      await repository.updateIntent(tx, intent.id, { appliedPaisa: applied, saleId: input.saleId });
      Object.assign(intent, { appliedPaisa: applied, saleId: input.saleId });
      left = subtractPaisa(paisa(left), paisa(take));
    }
    const rest = unappliedOf(intent);
    if (rest > 0) {
      await requestRefund(tx, context, {
        intent,
        amountPaisa: rest,
        reason: "order_adjusted",
        note: "The order was billed for less than was paid",
      });
    }
  }
  if (left > 0) throw new AppError("INTERNAL", "the sale took more than the order prepaid");
  // A hold the sale did not need (ONL-23) is released.
  const unused = (await repository.lockIntentsOfOrder(tx, input.orderId)).filter(
    (intent) => intent.status === "authorized",
  );
  await Promise.all(
    unused.map((intent) =>
      repository.updateIntent(tx, intent.id, {
        status: "cancelled",
        closedAt: new Date(),
        failureReason: "Not needed at packing; the hold is released",
      }),
    ),
  );
}

/** Cancelling an order: open attempts stop, paid money goes back. */
export async function refundOrder(
  tx: Tx,
  context: RequestContext,
  orderId: string,
  note: string | null,
): Promise<void> {
  const intents = await repository.lockIntentsOfOrder(tx, orderId);
  for (const intent of intents) {
    // Open attempts stop; a hold (ONL-23) is released by the payment job.
    if (OPEN_STATES.has(intent.status) || intent.status === "authorized") {
      await repository.updateIntent(tx, intent.id, {
        status: "cancelled",
        closedAt: new Date(),
        failureReason: "The order was cancelled",
      });
      continue;
    }
    const rest = unappliedOf(intent);
    if (rest > 0) {
      await requestRefund(tx, context, {
        intent,
        amountPaisa: rest,
        reason: "order_cancelled",
        note,
      });
    }
  }
}

/**
 * A return of an order's sale refunded to the original method: the `online` part goes back
 * through the gateway, from the newest payment first.
 */
export async function refundForReturn(
  tx: Tx,
  context: RequestContext,
  input: { readonly saleId: string; readonly returnId: string; readonly amountPaisa: number },
): Promise<void> {
  const intents = await tx
    .select()
    .from(paymentIntents)
    .where(and(eq(paymentIntents.saleId, input.saleId), eq(paymentIntents.purpose, "online_order")))
    .orderBy(desc(paymentIntents.paidAt))
    .for("update");
  let left = input.amountPaisa;
  for (const intent of intents) {
    const take = Math.min(left, intent.appliedPaisa);
    if (take <= 0) continue;
    const applied = subtractPaisa(paisa(intent.appliedPaisa), paisa(take));
    await repository.updateIntent(tx, intent.id, { appliedPaisa: applied });
    Object.assign(intent, { appliedPaisa: applied });
    await requestRefund(tx, context, {
      intent,
      amountPaisa: take,
      reason: "sale_return",
      note: null,
      saleReturnId: input.returnId,
    });
    left = subtractPaisa(paisa(left), paisa(take));
  }
  if (left > 0) throw new AppError("INTERNAL", "a return refunded more online money than was paid");
}

async function orderOfToken(token: string): Promise<OrderRow> {
  const orderId = readPayToken(token);
  const order = orderId ? await ordersRepository.findOrder(db, orderId) : undefined;
  if (!order || order.paymentMethod !== "online") throw notFound("Payment link");
  return order;
}

async function publicView(order: OrderRow): Promise<PublicOrderPaymentDto> {
  const intents = await repository.intentsOfOrders(db, [order.id]);
  const summary = onlinePaymentOf(order, intents);
  const [latest] = intents;
  const branch = await repository.branchName(db, order.branchId);
  return {
    shop: await shopName(),
    orderNumber: order.number,
    branch,
    status: summary?.status ?? "cancelled",
    amountPaisa: order.totalPaisa,
    paidPaisa: summary?.paidPaisa ?? 0,
    heldPaisa: summary?.heldPaisa ?? 0,
    payBy: summary?.payBy ?? null,
    gateways: summary?.status === "awaiting" ? await gatewaysOf(order.branchId) : [],
    intent: latest
      ? {
          id: latest.id,
          provider: latest.provider,
          status: latest.status,
          redirectUrl: OPEN_STATES.has(latest.status) ? latest.redirectUrl : null,
          failureReason: latest.failureReason,
        }
      : null,
  };
}

/** PUBLIC: the pay page. */
export async function payPage(token: string): Promise<PublicOrderPaymentDto> {
  return publicView(await orderOfToken(token));
}

/**
 * PUBLIC: the customer chooses a gateway. Earlier open attempts are cancelled; the new one is
 * written before the gateway is called, so a reply that never comes still leaves a trace.
 */
export async function startPayment(
  token: string,
  gateway: PaymentGateway,
  now = new Date(),
): Promise<PublicOrderPaymentDto> {
  const found = await orderOfToken(token);
  if (!(await gatewaysOf(found.branchId)).includes(gateway)) {
    throw ruleError(
      BUSINESS_RULES.PAYMENT_PROVIDER_UNAVAILABLE,
      `${PAYMENT_GATEWAY_LABELS[gateway]} is not offered for this order`,
    );
  }
  const provider = gatewayOf(gateway);
  if (!provider) throw ruleError(BUSINESS_RULES.PAYMENT_PROVIDER_UNAVAILABLE, "Not set up");
  // ONL-23 (D-206): where the gateway can hold money, hold now and take what is picked later.
  const hold =
    provider.authorizations !== undefined &&
    (await getSetting("payments.preAuthorise", found.branchId));
  const intent = await db.transaction(async (tx) => {
    const order = await ordersRepository.lockOrder(tx, found.id);
    if (!order) throw notFound("Payment link");
    const intents = await repository.lockIntentsOfOrder(tx, order.id);
    const status = orderStatusOf(order, intents, now);
    if (status !== "awaiting") {
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        status === "paid" || status === "held"
          ? "This order is paid already"
          : "This order can no longer be paid",
        { status },
      );
    }
    for (const open of intents.filter((row) => OPEN_STATES.has(row.status))) {
      await repository.updateIntent(tx, open.id, {
        status: "cancelled",
        closedAt: now,
        failureReason: "Another payment was started",
      });
    }
    const row: typeof paymentIntents.$inferInsert = {
      id: newId(),
      provider: gateway,
      purpose: "online_order",
      branchId: order.branchId,
      orderId: order.id,
      customerId: order.customerId,
      amountPaisa: hold ? await holdAmountOf(tx, order) : order.totalPaisa,
      status: "created",
      reference: newReference(),
      expiresAt: order.onlinePayBy ?? new Date(now.getTime() + DEFAULT_PAY_MINUTES * MS_PER_MINUTE),
    };
    await repository.insertIntent(tx, row);
    await audit.record(tx, systemContext(`order-pay:${order.id}`), {
      action: "payment_intent.created",
      entityType: "payment_intent",
      entityId: row.id ?? "",
      branchId: order.branchId,
      after: { provider: gateway, orderId: order.id, amountPaisa: row.amountPaisa, hold },
    });
    return {
      ...row,
      contactName: order.contactName,
      contactPhone: order.contactPhone,
      number: order.number,
    };
  });
  const id = intent.id ?? "";
  try {
    const checkout = await provider.createCheckout({
      reference: intent.reference,
      amountPaisa: intent.amountPaisa,
      returnUrl: returnUrl(gateway, intent.reference),
      notifyUrl: notifyUrl(gateway),
      customer: { name: intent.contactName, phone: intent.contactPhone },
      description: `Order ${intent.number}`,
      capture: hold ? "later" : "now",
    });
    await db.transaction((tx) =>
      repository.updateIntent(tx, id, {
        status: "pending",
        providerPaymentId: checkout.providerPaymentId,
        redirectUrl: checkout.redirectUrl,
      }),
    );
  } catch (error) {
    const reason =
      error instanceof GatewayUnavailableError ? error.message : "The gateway could not be reached";
    logger.warn({ gateway, intentId: id, reason }, "payment checkout not opened");
    await db.transaction((tx) =>
      repository.updateIntent(tx, id, { status: "failed", failureReason: reason, closedAt: now }),
    );
    throw ruleError(
      BUSINESS_RULES.PAYMENT_PROVIDER_UNAVAILABLE,
      `${PAYMENT_GATEWAY_LABELS[gateway]} is not answering; try again or choose another way to pay`,
    );
  }
  return payPage(token);
}

/**
 * Applies the gateway's own answer to an attempt. Idempotent: an attempt already paid stays as
 * it is. Money that arrives for an order that no longer needs it goes straight back.
 */
export async function settle(
  intentId: string,
  check: PaymentCheck,
  via: "callback" | "provider_query",
  now = new Date(),
): Promise<IntentRow | null> {
  const context = systemContext(`payment:${intentId}`);
  return db.transaction(async (tx) => {
    const intent = await repository.lockIntent(tx, intentId);
    if (!intent || isPaid(intent)) return intent;
    if (check.status === "authorized") {
      if (!OPEN_STATES.has(intent.status)) return intent;
      await heldForOrder(tx, context, intent, check, via, now);
      return intent;
    }
    // A hold is taken only by `capture` (ONL-23); a stray answer about it changes nothing.
    if (intent.status === "authorized" && check.status !== "paid") return intent;
    const captured = intent.status === "authorized";
    if (check.status === "pending") {
      await repository.updateIntent(tx, intent.id, { raw: check.raw });
      return intent;
    }
    if (check.status === "failed") {
      if (!OPEN_STATES.has(intent.status)) return intent;
      await repository.updateIntent(tx, intent.id, {
        status: "failed",
        failureReason: check.reason.slice(0, FAILURE_REASON_MAX),
        raw: check.raw,
        closedAt: now,
      });
      await audit.record(tx, context, {
        action: "payment_intent.failed",
        entityType: "payment_intent",
        entityId: intent.id,
        branchId: intent.branchId,
        after: { reason: check.reason },
      });
      return intent;
    }
    const used = await repository.findByTransaction(tx, intent.provider, check.transactionId);
    if (used && used.id !== intent.id) {
      await repository.updateIntent(tx, intent.id, {
        status: "failed",
        failureReason: "The gateway's transaction is already used by another payment",
        raw: check.raw,
        closedAt: now,
      });
      return intent;
    }
    const asked = intent.amountPaisa;
    const paid: Partial<IntentRow> = {
      status: "paid",
      amountPaisa: check.amountPaisa,
      transactionId: check.transactionId,
      confirmedVia: via,
      paidAt: now,
      closedAt: now,
      raw: check.raw,
      failureReason:
        check.amountPaisa === asked || captured
          ? null
          : `Paid ${formatBDT(paisa(check.amountPaisa))}, asked ${formatBDT(paisa(asked))}`,
      // Taken from a hold: nothing is held any more (the gateway released the rest).
      ...(captured ? { voidedAt: now } : {}),
    };
    await repository.updateIntent(tx, intent.id, paid);
    Object.assign(intent, paid);
    await audit.record(tx, context, {
      action: captured ? "payment_intent.captured" : "payment_intent.paid",
      entityType: "payment_intent",
      entityId: intent.id,
      branchId: intent.branchId,
      after: {
        provider: intent.provider,
        amountPaisa: check.amountPaisa,
        transactionId: check.transactionId,
        via,
      },
    });
    if (intent.purpose === "online_order") {
      await receivedForOrder(tx, context, intent, asked, now, captured);
    }
    if (intent.purpose === "credit_repayment") await receivedForRepayment(tx, context, intent, now);
    return intent;
  });
}

/** Why an order's payment is not needed (and goes back), or null when it is kept. */
function unneededBecause(
  order: OrderRow,
  intent: IntentRow,
  askedPaisa: number,
  otherKeptPaisa: number,
): PaymentRefundReason | null {
  if (order.status !== "placed") return "order_cancelled";
  if (otherKeptPaisa >= order.totalPaisa) return "duplicate";
  if (intent.amountPaisa !== askedPaisa || intent.amountPaisa !== order.totalPaisa) {
    return "wrong_amount";
  }
  return null;
}

/**
 * ONL-23 (D-206): the gateway holds the amount. Nothing is booked (no money moved); the order can
 * be confirmed and picked. A hold the order does not need is released.
 */
async function heldForOrder(
  tx: Tx,
  context: RequestContext,
  intent: IntentRow,
  check: Extract<PaymentCheck, { status: "authorized" }>,
  via: "callback" | "provider_query",
  now: Date,
): Promise<void> {
  const held: Partial<IntentRow> = {
    status: "authorized",
    amountPaisa: check.amountPaisa,
    authorizedPaisa: check.amountPaisa,
    authorizedAt: now,
    transactionId: check.transactionId,
    confirmedVia: via,
    raw: check.raw,
  };
  await repository.updateIntent(tx, intent.id, held);
  Object.assign(intent, held);
  await audit.record(tx, context, {
    action: "payment_intent.authorized",
    entityType: "payment_intent",
    entityId: intent.id,
    branchId: intent.branchId,
    after: { provider: intent.provider, amountPaisa: check.amountPaisa, via },
  });
  const order = intent.orderId ? await ordersRepository.lockOrder(tx, intent.orderId) : undefined;
  if (!order) return;
  const others = (await repository.lockIntentsOfOrder(tx, order.id)).filter(
    (row) => row.id !== intent.id,
  );
  const covered = others.some((row) => isPaid(row) || row.status === "authorized");
  if (order.status !== "placed" || covered || check.amountPaisa < order.totalPaisa) {
    await repository.updateIntent(tx, intent.id, {
      status: "cancelled",
      closedAt: now,
      failureReason: "The order did not need this payment; the hold is released",
    });
    return;
  }
  await ordersRepository.addEvent(tx, {
    id: newId(),
    orderId: order.id,
    status: order.status,
    note: `${formatBDT(paisa(check.amountPaisa))} held by ${PAYMENT_GATEWAY_LABELS[intent.provider as PaymentGateway]}; what is picked is taken at packing`,
    actorId: null,
  });
  await notify(tx, {
    audience: { roleKey: "manager" },
    branchId: order.branchId,
    type: "order.paid",
    title: `Order ${order.number}: payment held online`,
    link: `/online-orders/${order.id}`,
    data: { orderId: order.id, intentId: intent.id },
    key: `order.paid:${order.id}`,
  });
}

/** An order's payment arrived: post it, then keep it, or send it back if it is not needed. */
async function receivedForOrder(
  tx: Tx,
  context: RequestContext,
  intent: IntentRow,
  askedPaisa: number,
  now: Date,
  captured = false,
): Promise<void> {
  await posting.post(tx, context, {
    sourceType: "payment_intent",
    sourceId: intent.id,
    businessDate: businessDateOf(now),
    branchId: intent.branchId,
    memo: `Online payment ${intent.reference} (${intent.provider})`,
    lines: [
      { account: "gateway_clearing", debitPaisa: intent.amountPaisa },
      { account: "order_prepayments", creditPaisa: intent.amountPaisa },
    ],
  });
  const order = intent.orderId ? await ordersRepository.lockOrder(tx, intent.orderId) : undefined;
  if (!order) return;
  const others = (await repository.lockIntentsOfOrder(tx, order.id)).filter(
    (row) => row.id !== intent.id,
  );
  const otherKept = others
    .filter(isPaid)
    .reduce((sum, row) => sum + row.amountPaisa - row.refundedPaisa - row.appliedPaisa, 0);
  // Taken at packing from a hold (ONL-23): kept unless the order was cancelled meanwhile.
  const cancelledMeanwhile = order.status === "cancelled" ? ("order_cancelled" as const) : null;
  const reason = captured
    ? cancelledMeanwhile
    : unneededBecause(order, intent, askedPaisa, otherKept);
  if (captured && !reason) return;
  if (reason) {
    await requestRefund(tx, context, {
      intent,
      amountPaisa: intent.amountPaisa,
      reason,
      note: `Order ${order.number} did not need this payment`,
    });
    return;
  }
  await ordersRepository.addEvent(tx, {
    id: newId(),
    orderId: order.id,
    status: order.status,
    note: `Paid online ${formatBDT(paisa(intent.amountPaisa))} by ${PAYMENT_GATEWAY_LABELS[intent.provider as PaymentGateway]} (${intent.transactionId ?? ""})`,
    actorId: null,
  });
  await notify(tx, {
    audience: { roleKey: "manager" },
    branchId: order.branchId,
    type: "order.paid",
    title: `Order ${order.number} is paid online`,
    link: `/online-orders/${order.id}`,
    data: { orderId: order.id, intentId: intent.id },
    key: `order.paid:${order.id}`,
  });
}

// Credit repayments from far away (CRD-19, D-201) --------------------------------------------------

/** The customer payment method a repayment is booked as. */
const REPAYMENT_METHOD: Readonly<Record<PaymentIntentProvider, CollectionMethod>> = {
  bkash: "bkash",
  nagad: "nagad",
  sslcommerz: "card",
  bangla_qr: "bangla_qr",
};

/**
 * A repayment arrived: what is owed now comes off the dues (oldest bills first); anything more
 * goes back — through the gateway, or for a QR (which cannot be refunded online) to the wallet.
 */
async function receivedForRepayment(
  tx: Tx,
  context: RequestContext,
  intent: IntentRow,
  now: Date,
): Promise<void> {
  const customerId = intent.customerId;
  if (!customerId) throw new AppError("INTERNAL", "a credit repayment without a customer");
  const owed = await lockOwed(tx, customerId);
  const applied = Math.min(intent.amountPaisa, owed);
  const excess = subtractPaisa(paisa(intent.amountPaisa), paisa(applied));
  const clearing = intent.provider === "bangla_qr" ? "mfs_clearing" : "gateway_clearing";
  if (applied > 0) {
    await bookRemotePayment(tx, context, {
      id: newId(),
      customerId,
      branchId: intent.branchId,
      method: REPAYMENT_METHOD[intent.provider],
      amountPaisa: applied,
      reference: intent.transactionId ?? intent.reference,
      notes: `Paid remotely (${intent.reference})`,
      debitAccount: clearing,
      intentId: intent.id,
      verifiedBy: null,
      now,
    });
  }
  if (excess === 0) {
    await repository.updateIntent(tx, intent.id, { appliedPaisa: applied });
    return;
  }
  const businessDate = businessDateOf(now);
  const toWallet = intent.provider === "bangla_qr";
  await posting.post(tx, context, {
    sourceType: "payment_intent",
    sourceId: intent.id,
    businessDate,
    branchId: intent.branchId,
    memo: `Repayment ${intent.reference} paid more than was owed`,
    lines: [
      { account: clearing, debitPaisa: excess },
      // Held until the gateway refund is sent (`payment_refunds` clears it), or kept in the wallet.
      { account: toWallet ? "store_credit" : "order_prepayments", creditPaisa: excess },
    ],
  });
  if (toWallet) {
    await storeCredit.post(tx, {
      customerId,
      branchId: intent.branchId,
      type: "refund",
      amountPaisa: excess,
      businessDate,
      refType: "payment_intent",
      refId: intent.id,
      note: `More than was owed, paid by Bangla QR ${intent.reference}`,
      createdBy: null,
    });
    await repository.updateIntent(tx, intent.id, { appliedPaisa: intent.amountPaisa });
    return;
  }
  await repository.updateIntent(tx, intent.id, { appliedPaisa: applied });
  Object.assign(intent, { appliedPaisa: applied });
  await requestRefund(tx, context, {
    intent,
    amountPaisa: excess,
    reason: "overpaid",
    note: "More than was owed when the payment arrived",
  });
}

/** What a repayment attempt is started with (the customer and the amount are checked by the caller). */
export interface RepaymentStart {
  readonly id: string;
  readonly customerId: string;
  readonly branchId: string;
  readonly provider: PaymentIntentProvider;
  readonly amountPaisa: number;
  readonly customer: { readonly name: string; readonly phone: string };
  readonly description: string;
}

function sameRepayment(intent: IntentRow, start: RepaymentStart): boolean {
  return (
    intent.purpose === "credit_repayment" &&
    intent.customerId === start.customerId &&
    intent.provider === start.provider &&
    intent.amountPaisa === start.amountPaisa
  );
}

/** PAY-11 (D-203): the merchant account fields of a QR, naming the outlet when it has an id. */
function qrMerchantFields(merchant: BanglaQrMerchant) {
  return {
    account: {
      tag: merchant.tag,
      guid: merchant.guid,
      merchantId: merchant.merchantId,
      subMerchantId: merchant.subMerchantId,
    },
    mcc: merchant.mcc,
    merchantName: merchant.merchantName,
    city: merchant.city,
    storeLabel: merchant.subMerchantId,
  };
}

/** The QR of a repayment: the branch's merchant account must be set. */
async function repaymentQr(
  start: RepaymentStart,
  reference: string,
): Promise<{ payload: string; subMerchantId: string | null }> {
  const merchant = await getSetting("payments.banglaQrMerchant", start.branchId);
  if (!merchant) {
    throw ruleError(BUSINESS_RULES.PAYMENT_PROVIDER_UNAVAILABLE, "Bangla QR is not offered here");
  }
  const payload = buildEmvQr({
    ...qrMerchantFields(merchant),
    amountPaisa: paisa(start.amountPaisa),
    billNumber: reference,
    referenceLabel: reference,
  });
  return { payload, subMerchantId: merchant.subMerchantId };
}

/** The providers a customer of this branch can repay with: its gateways, and QR when set up. */
export async function repaymentProvidersOf(branchId: string): Promise<PaymentIntentProvider[]> {
  const [gateways, merchant] = await Promise.all([
    gatewaysOf(branchId),
    getSetting("payments.banglaQrMerchant", branchId),
  ]);
  return merchant ? [...gateways, "bangla_qr"] : gateways;
}

/**
 * Starts a repayment attempt. Earlier open attempts of the customer are cancelled; the new one is
 * written before the gateway is called. A retry with the same id gives the same attempt.
 */
export async function startCreditRepayment(
  start: RepaymentStart,
  now = new Date(),
): Promise<IntentRow> {
  const existing = await repository.findIntent(db, start.id);
  if (existing) {
    if (!sameRepayment(existing, start)) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "This id was used for another payment");
    }
    return existing;
  }
  if (!(await repaymentProvidersOf(start.branchId)).includes(start.provider)) {
    throw ruleError(
      BUSINESS_RULES.PAYMENT_PROVIDER_UNAVAILABLE,
      `${PAYMENT_INTENT_PROVIDER_LABELS[start.provider]} is not offered for paying dues`,
    );
  }
  const reference = newReference();
  const isQr = start.provider === "bangla_qr";
  const qr = isQr ? await repaymentQr(start, reference) : null;
  const minutes = await getSetting("payments.qrIntentMinutes", start.branchId);
  const context = systemContext(`credit-repay:${start.customerId}`);
  await db.transaction(async (tx) => {
    const open = (await repository.lockRepaymentsOf(tx, start.customerId)).filter((row) =>
      OPEN_STATES.has(row.status),
    );
    for (const row of open) {
      await repository.updateIntent(tx, row.id, {
        status: "cancelled",
        closedAt: now,
        failureReason: "Another payment was started",
      });
    }
    await repository.insertIntent(tx, {
      id: start.id,
      provider: start.provider,
      purpose: "credit_repayment",
      branchId: start.branchId,
      customerId: start.customerId,
      amountPaisa: start.amountPaisa,
      status: isQr ? "pending" : "created",
      reference,
      qrPayload: qr?.payload ?? null,
      subMerchantId: qr?.subMerchantId ?? null,
      expiresAt: new Date(now.getTime() + (isQr ? minutes : DEFAULT_PAY_MINUTES) * MS_PER_MINUTE),
    });
    await audit.record(tx, context, {
      action: "payment_intent.created",
      entityType: "payment_intent",
      entityId: start.id,
      branchId: start.branchId,
      after: {
        provider: start.provider,
        purpose: "credit_repayment",
        customerId: start.customerId,
        amountPaisa: start.amountPaisa,
      },
    });
  });
  if (!isQr) await openRepaymentCheckout(start, reference, now);
  const row = await repository.findIntent(db, start.id);
  if (!row) throw notFound("Payment");
  return row;
}

/**
 * CRD-20 (D-202): charges a customer's bKash agreement for their dues. The attempt is written
 * first, then charged; bKash's own answer is applied as for any repayment (booked, or failed).
 * Returns the attempt as it ended.
 */
export async function chargeUnderAgreement(
  charge: RepaymentStart & { readonly mandateId: string; readonly agreementId: string },
  now = new Date(),
): Promise<IntentRow> {
  const gateway = charge.provider as PaymentGateway;
  const reference = newReference();
  await db.transaction(async (tx) => {
    await repository.insertIntent(tx, {
      id: charge.id,
      provider: charge.provider,
      purpose: "credit_repayment",
      branchId: charge.branchId,
      customerId: charge.customerId,
      mandateId: charge.mandateId,
      amountPaisa: charge.amountPaisa,
      status: "created",
      reference,
      expiresAt: new Date(now.getTime() + DEFAULT_PAY_MINUTES * MS_PER_MINUTE),
    });
    await audit.record(tx, systemContext(`auto-debit:${charge.mandateId}`), {
      action: "payment_intent.created",
      entityType: "payment_intent",
      entityId: charge.id,
      branchId: charge.branchId,
      after: {
        provider: charge.provider,
        purpose: "credit_repayment",
        mandateId: charge.mandateId,
        amountPaisa: charge.amountPaisa,
      },
    });
  });
  const agreements = gatewayOf(gateway)?.agreements;
  try {
    if (!agreements) throw new GatewayUnavailableError(gateway, "takes no agreements here");
    const answer = await agreements.charge({
      agreementId: charge.agreementId,
      reference,
      amountPaisa: charge.amountPaisa,
      returnUrl: returnUrl(gateway, reference),
      payerReference: charge.customer.phone || charge.description,
    });
    if (answer.providerPaymentId) {
      await db.transaction((tx) =>
        repository.updateIntent(tx, charge.id, { providerPaymentId: answer.providerPaymentId }),
      );
    }
    await settle(charge.id, answer.check, "provider_query", now);
  } catch (error) {
    if (!(error instanceof GatewayUnavailableError)) throw error;
    logger.warn({ intentId: charge.id, reason: error.message }, "auto-debit charge not made");
    await settle(
      charge.id,
      { status: "failed", reason: error.message, raw: {} },
      "provider_query",
      now,
    );
  }
  const row = await repository.findIntent(db, charge.id);
  if (!row) throw notFound("Payment");
  return row;
}

async function openRepaymentCheckout(
  start: RepaymentStart,
  reference: string,
  now: Date,
): Promise<void> {
  const gateway = start.provider as PaymentGateway;
  const provider = gatewayOf(gateway);
  try {
    if (!provider) throw new GatewayUnavailableError(gateway, "is not set up");
    const checkout = await provider.createCheckout({
      reference,
      amountPaisa: start.amountPaisa,
      returnUrl: returnUrl(gateway, reference),
      notifyUrl: notifyUrl(gateway),
      customer: start.customer,
      description: start.description,
    });
    await db.transaction((tx) =>
      repository.updateIntent(tx, start.id, {
        status: "pending",
        providerPaymentId: checkout.providerPaymentId,
        redirectUrl: checkout.redirectUrl,
      }),
    );
  } catch (error) {
    const reason =
      error instanceof GatewayUnavailableError ? error.message : "The gateway could not be reached";
    logger.warn({ gateway, intentId: start.id, reason }, "repayment checkout not opened");
    await db.transaction((tx) =>
      repository.updateIntent(tx, start.id, {
        status: "failed",
        failureReason: reason,
        closedAt: now,
      }),
    );
    throw ruleError(
      BUSINESS_RULES.PAYMENT_PROVIDER_UNAVAILABLE,
      `${PAYMENT_GATEWAY_LABELS[gateway]} is not answering; try again or choose another way to pay`,
    );
  }
}

/**
 * PUBLIC: the customer comes back from the gateway. Returns where to send them next (the pay
 * page, which shows the result); the gateway is asked itself before anything is marked paid.
 */
export async function handleReturn(
  gateway: PaymentGateway,
  params: Readonly<Record<string, string>>,
): Promise<string> {
  const reference = params.ref ?? params.tran_id ?? params.order_id ?? "";
  const intent = reference ? await repository.findByReference(db, reference) : null;
  if (!intent || intent.provider !== gateway) throw notFound("Payment");
  if (intent.purpose === "credit_repayment") {
    await confirmWithGateway(intent, params, "callback");
    return repaymentResultUrl(intent.reference);
  }
  if (!intent.orderId) throw notFound("Payment");
  await confirmWithGateway(intent, params, "callback");
  return `${payUrl(intent.orderId)}?attempt=${intent.id}`;
}

/** PUBLIC: a gateway's server-to-server notification (SSLCOMMERZ IPN). */
export async function handleNotify(
  gateway: PaymentGateway,
  params: Readonly<Record<string, string>>,
): Promise<{ received: boolean }> {
  const reference = params.tran_id ?? params.ref ?? "";
  const intent = reference ? await repository.findByReference(db, reference) : null;
  if (!intent || intent.provider !== gateway) return { received: false };
  await confirmWithGateway(intent, params, "callback");
  return { received: true };
}

async function confirmWithGateway(
  intent: IntentRow,
  params: Readonly<Record<string, string>>,
  via: "callback" | "provider_query",
): Promise<void> {
  if (isPaid(intent) || intent.provider === "bangla_qr") return;
  const provider = gatewayOf(intent.provider);
  if (!provider) return;
  try {
    const check = await provider.complete({
      reference: intent.reference,
      providerPaymentId: intent.providerPaymentId,
      params,
    });
    await settle(intent.id, check, via);
  } catch (error) {
    if (!(error instanceof GatewayUnavailableError)) throw error;
    // Asked again by the expiry job before the attempt is given up.
    logger.warn({ intentId: intent.id, reason: error.message }, "payment not confirmed yet");
  }
}

// POS: dynamic Bangla QR (POS-25, INT-02) -------------------------------------------------------

function sameQrRequest(intent: IntentRow, body: z.output<typeof createQrIntentBodySchema>) {
  return intent.terminalId === body.terminalId && intent.amountPaisa === body.amountPaisa;
}

export async function createQr(
  context: AuthedContext,
  branchId: string,
  body: z.output<typeof createQrIntentBodySchema>,
  now = new Date(),
): Promise<{ intent: PaymentIntentDto; created: boolean }> {
  assertBranchInScope(context, branchId);
  const existing = await repository.findIntent(db, body.id);
  if (existing) {
    if (existing.branchId !== branchId || !sameQrRequest(existing, body)) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "This id was used for another QR");
    }
    return { intent: await get(context, body.id), created: false };
  }
  if (!(await isEnabled("pos.dynamicBanglaQr", branchId))) {
    throw ruleError(BUSINESS_RULES.FEATURE_DISABLED, "Dynamic Bangla QR is switched off here", {
      feature: "pos.dynamicBanglaQr",
    });
  }
  const merchant = await getSetting("payments.banglaQrMerchant", branchId);
  if (!merchant) {
    throw ruleError(
      BUSINESS_RULES.PAYMENT_PROVIDER_UNAVAILABLE,
      "This branch has no dynamic Bangla QR merchant account",
    );
  }
  await assertMethodsEnabled(branchId, ["bangla_qr"]);
  const terminal = await terminalsRepository.findTerminal(db, body.terminalId);
  if (!terminal || terminal.terminal.branchId !== branchId) throw notFound("Counter");
  const minutes = await getSetting("payments.qrIntentMinutes", branchId);
  const reference = newReference();
  const qrPayload = buildEmvQr({
    ...qrMerchantFields(merchant),
    amountPaisa: paisa(body.amountPaisa),
    billNumber: body.billRef ?? reference,
    referenceLabel: reference,
    terminalLabel: terminal.terminal.code,
  });
  await db.transaction(async (tx) => {
    await repository.insertIntent(tx, {
      id: body.id,
      provider: "bangla_qr",
      purpose: "pos_sale",
      branchId,
      terminalId: body.terminalId,
      amountPaisa: body.amountPaisa,
      status: "pending",
      reference,
      billRef: body.billRef,
      qrPayload,
      subMerchantId: merchant.subMerchantId,
      expiresAt: new Date(now.getTime() + minutes * MS_PER_MINUTE),
      createdBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "payment_intent.created",
      entityType: "payment_intent",
      entityId: body.id,
      branchId,
      after: { provider: "bangla_qr", amountPaisa: body.amountPaisa, reference },
    });
  });
  return { intent: await get(context, body.id), created: true };
}

/**
 * ONL-30 (D-210): a dynamic Bangla QR for an order's cash on delivery, shown by the rider at the
 * door. The caller has checked the order and the amount; one open door QR per order at a time.
 */
export async function createOrderQr(
  context: AuthedContext,
  input: {
    readonly id: string;
    readonly branchId: string;
    readonly orderId: string;
    readonly orderNumber: string;
    readonly amountPaisa: number;
  },
  now = new Date(),
): Promise<{ intent: PaymentIntentDto; created: boolean }> {
  const existing = await repository.findIntent(db, input.id);
  if (existing) {
    if (existing.orderId !== input.orderId || existing.purpose !== "order_cod") {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "This id was used for another QR");
    }
    return { intent: await get(context, input.id), created: false };
  }
  const merchant = await getSetting("payments.banglaQrMerchant", input.branchId);
  if (!merchant) {
    throw ruleError(
      BUSINESS_RULES.PAYMENT_PROVIDER_UNAVAILABLE,
      "This branch has no dynamic Bangla QR merchant account",
    );
  }
  const minutes = await getSetting("payments.qrIntentMinutes", input.branchId);
  const reference = newReference();
  const qrPayload = buildEmvQr({
    ...qrMerchantFields(merchant),
    amountPaisa: paisa(input.amountPaisa),
    billNumber: input.orderNumber,
    referenceLabel: reference,
    terminalLabel: "DOOR",
  });
  await db.transaction(async (tx) => {
    const open = await repository.openOrderQrs(tx, input.orderId);
    await open.reduce<Promise<void>>(async (prev, intent) => {
      await prev;
      await repository.updateIntent(tx, intent.id, {
        status: "cancelled",
        closedAt: now,
        failureReason: "A new QR was shown",
      });
    }, Promise.resolve());
    await repository.insertIntent(tx, {
      id: input.id,
      provider: "bangla_qr",
      purpose: "order_cod",
      branchId: input.branchId,
      orderId: input.orderId,
      amountPaisa: input.amountPaisa,
      status: "pending",
      reference,
      billRef: input.orderNumber,
      qrPayload,
      subMerchantId: merchant.subMerchantId,
      expiresAt: new Date(now.getTime() + minutes * MS_PER_MINUTE),
      createdBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "payment_intent.created",
      entityType: "payment_intent",
      entityId: input.id,
      branchId: input.branchId,
      after: {
        provider: "bangla_qr",
        purpose: "order_cod",
        amountPaisa: input.amountPaisa,
        reference,
        order: input.orderNumber,
      },
    });
  });
  return { intent: await get(context, input.id), created: true };
}

/**
 * ONL-30 (D-210): at delivery, the paid door QR is used for the order (once). Returns its amount
 * and transaction id.
 */
export async function useOrderQr(
  tx: Tx,
  input: { readonly intentId: string; readonly orderId: string; readonly maxPaisa: number },
): Promise<{ amountPaisa: number; transactionId: string }> {
  const intent = await repository.lockIntent(tx, input.intentId);
  const invalid = (message: string) =>
    ruleError(BUSINESS_RULES.PAYMENT_INTENT_INVALID, message, { intentId: input.intentId });
  if (!intent) throw invalid("This QR payment does not exist");
  const problem = [
    {
      when: intent.purpose !== "order_cod" || intent.orderId !== input.orderId,
      message: "This QR is for another order",
    },
    { when: intent.status !== "paid", message: "The customer has not paid this QR yet" },
    { when: intent.appliedPaisa > 0, message: "This QR was used already" },
    { when: intent.amountPaisa > input.maxPaisa, message: "The QR is for more than is due" },
  ].find((check) => check.when);
  if (problem) throw invalid(problem.message);
  await repository.updateIntent(tx, intent.id, { appliedPaisa: intent.amountPaisa });
  return {
    amountPaisa: intent.amountPaisa,
    transactionId: intent.transactionId ?? intent.reference,
  };
}

async function lockVisibleIntent(tx: Tx, context: AuthedContext, id: string): Promise<IntentRow> {
  const intent = await repository.lockIntent(tx, id);
  if (!intent || !isBranchVisible(context, intent.branchId)) throw notFound("Payment");
  return intent;
}

/**
 * The cashier confirms a QR payment with the transaction id the customer's app shows. Where the
 * acquirer calls back, only someone who may verify MFS payments may confirm by hand (D-170).
 */
export async function confirmQr(
  context: AuthedContext,
  id: string,
  transactionId: string,
  now = new Date(),
): Promise<PaymentIntentDto> {
  await db.transaction(async (tx) => {
    const intent = await lockVisibleIntent(tx, context, id);
    if (intent.provider !== "bangla_qr") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "Only a QR payment is confirmed here");
    }
    if (isPaid(intent)) {
      if (intent.transactionId === transactionId) return;
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This QR is paid already");
    }
    if (intent.status !== "pending" && intent.status !== "expired") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This QR was cancelled", {
        status: intent.status,
      });
    }
    const merchant = await getSetting("payments.banglaQrMerchant", intent.branchId, tx);
    if (
      merchant?.callback &&
      !context.actor.isOwner &&
      !context.actor.permissions.has("mfs.verify")
    ) {
      throw new AppError(
        "FORBIDDEN",
        "The acquirer confirms these payments itself; a supervisor confirms one by hand",
      );
    }
    const used = await repository.findByTransaction(tx, "bangla_qr", transactionId);
    if (used) {
      throw ruleError(
        BUSINESS_RULES.PAYMENT_INTENT_INVALID,
        "This transaction id was already used for another payment",
        { intentId: used.id },
      );
    }
    await repository.updateIntent(tx, intent.id, {
      status: "paid",
      transactionId,
      confirmedVia: "manual",
      confirmedBy: context.actor.id,
      paidAt: now,
      closedAt: now,
    });
    await audit.record(tx, context, {
      action: "payment_intent.paid",
      entityType: "payment_intent",
      entityId: intent.id,
      branchId: intent.branchId,
      after: {
        provider: "bangla_qr",
        amountPaisa: intent.amountPaisa,
        transactionId,
        via: "manual",
      },
    });
    if (intent.purpose === "credit_repayment") {
      const paid = { status: "paid" as const, transactionId, paidAt: now };
      await receivedForRepayment(tx, context, { ...intent, ...paid }, now);
    }
  });
  return get(context, id);
}

export async function cancel(
  context: AuthedContext,
  id: string,
  reason: string | null,
  now = new Date(),
): Promise<PaymentIntentDto> {
  await db.transaction(async (tx) => {
    const intent = await lockVisibleIntent(tx, context, id);
    if (intent.status === "cancelled") return;
    if (!OPEN_STATES.has(intent.status)) {
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        isPaid(intent) ? "A paid payment is refunded, not cancelled" : "This payment is closed",
        { status: intent.status },
      );
    }
    await repository.updateIntent(tx, intent.id, {
      status: "cancelled",
      closedAt: now,
      failureReason: reason ?? "Cancelled at the counter",
    });
    await audit.record(tx, context, {
      action: "payment_intent.cancelled",
      entityType: "payment_intent",
      entityId: intent.id,
      branchId: intent.branchId,
      ...(reason ? { reason } : {}),
    });
  });
  return get(context, id);
}

/**
 * WEBHOOK (signature checked by the route): the acquirer says a Bangla QR was paid. Only the
 * reference, amount and transaction id are trusted, and only together with a good signature.
 */
export async function handleQrCallback(input: {
  readonly reference: string;
  readonly amountPaisa: number;
  readonly transactionId: string;
  readonly success: boolean;
}): Promise<{ status: PaymentIntentStatus | "unknown" }> {
  const intent = await repository.findByReference(db, input.reference.toUpperCase());
  if (!intent || intent.provider !== "bangla_qr") return { status: "unknown" };
  if (!input.success) return { status: intent.status };
  if (input.amountPaisa !== intent.amountPaisa) {
    logger.warn({ intentId: intent.id }, "Bangla QR callback amount differs; left for review");
    await db.transaction((tx) =>
      repository.updateIntent(tx, intent.id, {
        failureReason: `The acquirer reported ${formatBDT(paisa(input.amountPaisa))}`,
      }),
    );
    return { status: intent.status };
  }
  const settled = await settle(
    intent.id,
    {
      status: "paid",
      transactionId: input.transactionId.toUpperCase(),
      amountPaisa: input.amountPaisa,
      raw: { reference: input.reference, transactionId: input.transactionId },
    },
    "callback",
  );
  return { status: settled?.status ?? "unknown" };
}

function qrProblem(
  intent: IntentRow,
  input: { readonly branchId: string; readonly amountPaisa: number },
): string | null {
  if (intent.purpose !== "pos_sale" || intent.branchId !== input.branchId) {
    return "This QR payment belongs to another branch";
  }
  if (intent.status !== "paid") return "This QR is not paid yet";
  if (intent.saleId !== null || intent.appliedPaisa > 0) {
    return "This QR payment was used for another bill";
  }
  if (intent.amountPaisa !== input.amountPaisa) {
    return `This QR was paid for ${formatBDT(paisa(intent.amountPaisa))}`;
  }
  return null;
}

/**
 * A bill's `bangla_qr` payment: the QR must be this branch's, paid, unused and for exactly the
 * payment's amount. Returns the transaction id to keep as the payment's reference.
 */
export async function consumeForSale(
  tx: Tx,
  input: {
    readonly intentId: string;
    readonly branchId: string;
    readonly amountPaisa: number;
    readonly saleId: string;
  },
): Promise<string> {
  const intent = await repository.lockIntent(tx, input.intentId);
  if (!intent) {
    throw ruleError(BUSINESS_RULES.PAYMENT_INTENT_INVALID, "This QR payment does not exist", {
      intentId: input.intentId,
    });
  }
  const problem = qrProblem(intent, input);
  if (problem) {
    throw ruleError(BUSINESS_RULES.PAYMENT_INTENT_INVALID, problem, { intentId: input.intentId });
  }
  await repository.updateIntent(tx, intent.id, {
    saleId: input.saleId,
    appliedPaisa: intent.amountPaisa,
  });
  return intent.transactionId ?? intent.reference;
}

// Expiry (job) ----------------------------------------------------------------------------------

/**
 * Every minute: attempts past their time are asked about once more (a customer who paid but
 * never came back is still found paid), then closed as expired.
 */
export async function expireDue(now = new Date()): Promise<{ expired: number; paid: number }> {
  const due = await repository.dueToExpire(db, now, EXPIRY_BATCH);
  let expired = 0;
  let paid = 0;
  for (const intent of due) {
    if (intent.provider !== "bangla_qr" && intent.providerPaymentId) {
      await confirmWithGateway(intent, {}, "provider_query");
    }
    const closed = await db.transaction(async (tx) => {
      const row = await repository.lockIntent(tx, intent.id);
      if (!row) return "gone";
      if (isPaid(row)) return "paid";
      if (!OPEN_STATES.has(row.status)) return "closed";
      await repository.updateIntent(tx, row.id, { status: "expired", closedAt: now });
      await audit.record(tx, systemContext(`payment-expiry:${row.id}`), {
        action: "payment_intent.expired",
        entityType: "payment_intent",
        entityId: row.id,
        branchId: row.branchId,
      });
      return "expired";
    });
    if (closed === "expired") expired += 1;
    if (closed === "paid") paid += 1;
  }
  return { expired, paid };
}
