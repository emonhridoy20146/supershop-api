/**
 * Gateway refunds (task 7.8, INT-01, ONL-14, D-170). A refund is decided inside the transaction
 * that causes it (`intents.service.requestRefund`) and sent here, after commit, by the refunds
 * job: claimed one at a time, sent, and retried with growing gaps while the gateway is down or
 * refuses. When the gateway confirms, the money leaves "online order prepayments" for "gateway
 * receipts" (it comes out of the next settlement). After the last try the branch is told and
 * staff may retry.
 */
import {
  businessDateOf,
  CONFLICT_REASONS,
  formatBDT,
  paisa,
  type PaymentRefundDto,
  type paymentRefundListQuerySchema,
  type refundPaymentIntentBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, gte, inArray, lt, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { db } from "../../db/client";
import { paymentRefunds } from "../../db/schema";
import { conflictError, notFound } from "../../lib/errors";
import { logger } from "../../lib/logger";
import { pageWindow } from "../../lib/pagination";
import { systemContext, type AuthedContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, isBranchVisible } from "../inventory/scope";
import { gatewayOf, GatewayUnavailableError, type RefundResult } from "../integrations/payments";
import { notify } from "../notifications/notify";
import * as ordersRepository from "../orders/orders.repository";
import * as intents from "./intents.service";
import * as repository from "./online-payments.repository";
import { refundIntent } from "./online-payments.repository";

const MS_PER_MINUTE = 60_000;
/** Minutes before each retry; after the last the refund is marked failed for staff. */
const RETRY_MINUTES: readonly number[] = [1, 5, 15, 60, 240, 720];
/** A refund the gateway is still processing is asked about this often. */
const PROCESSING_MINUTES = 10;
const BATCH = 50;
const ERROR_MAX = 300;

function scopeOf(context: AuthedContext): SQL | undefined {
  const scope = context.actor.branchIds;
  if (scope === "all") return undefined;
  return scope.size === 0
    ? eq(paymentRefunds.id, "00000000-0000-0000-0000-000000000000")
    : inArray(paymentRefunds.branchId, [...scope]);
}

export async function get(context: AuthedContext, id: string): Promise<PaymentRefundDto> {
  const { rows } = await repository.listRefunds(
    db,
    and(eq(paymentRefunds.id, id), scopeOf(context)),
    [],
    { limit: 1, offset: 0 },
  );
  const [row] = rows;
  if (!row) throw notFound("Refund");
  return intents.refundDto(row);
}

const SORT_COLUMNS = {
  amountPaisa: paymentRefunds.amountPaisa,
  createdAt: paymentRefunds.createdAt,
} as const;

export async function list(
  context: AuthedContext,
  query: z.output<typeof paymentRefundListQuerySchema>,
): Promise<{ rows: PaymentRefundDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const where = and(
    scopeOf(context),
    query.branchId ? eq(paymentRefunds.branchId, query.branchId) : undefined,
    query.provider ? eq(refundIntent.provider, query.provider) : undefined,
    query.status ? eq(paymentRefunds.status, query.status) : undefined,
    query.reason ? eq(paymentRefunds.reason, query.reason) : undefined,
    query.intentId ? eq(paymentRefunds.intentId, query.intentId) : undefined,
    query.from
      ? gte(paymentRefunds.createdAt, new Date(`${query.from}T00:00:00+06:00`))
      : undefined,
    query.to ? lt(paymentRefunds.createdAt, new Date(`${query.to}T24:00:00+06:00`)) : undefined,
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const { rows, total } = await repository.listRefunds(
    db,
    where,
    [by(SORT_COLUMNS[query.sort.field])],
    pageWindow(query),
  );
  return { rows: rows.map(intents.refundDto), total };
}

/** Staff refund unused money of an online payment (e.g. paid twice and not caught). */
export async function refundManually(
  context: AuthedContext,
  intentId: string,
  body: z.output<typeof refundPaymentIntentBodySchema>,
): Promise<{ refund: PaymentRefundDto; created: boolean }> {
  const existing = await repository.findRefund(db, body.id);
  if (existing) {
    if (existing.intentId !== intentId || existing.amountPaisa !== body.amountPaisa) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "This id was used for another refund");
    }
    return { refund: await get(context, body.id), created: false };
  }
  await db.transaction(async (tx) => {
    const intent = await repository.lockIntent(tx, intentId);
    if (!intent || !isBranchVisible(context, intent.branchId)) throw notFound("Payment");
    await intents.requestRefund(tx, context, {
      intent,
      amountPaisa: body.amountPaisa,
      reason: "manual",
      note: body.reason,
      refundId: body.id,
    });
  });
  return { refund: await get(context, body.id), created: true };
}

/** A failed refund is tried again from the start. */
export async function retry(context: AuthedContext, id: string): Promise<PaymentRefundDto> {
  await db.transaction(async (tx) => {
    const refund = await repository.lockRefund(tx, id);
    if (!refund || !isBranchVisible(context, refund.branchId)) throw notFound("Refund");
    if (refund.status !== "failed") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "Only a failed refund is retried", {
        status: refund.status,
      });
    }
    await repository.updateRefund(tx, id, {
      status: "requested",
      attempts: 0,
      nextAttemptAt: new Date(),
    });
    await audit.record(tx, context, {
      action: "payment_refund.requested",
      entityType: "payment_refund",
      entityId: id,
      branchId: refund.branchId,
      after: { retry: true },
    });
  });
  return get(context, id);
}

/** The refunds job: sends what is due, asks about what is processing. */
export async function processDue(now = new Date()): Promise<{
  succeeded: number;
  processing: number;
  failed: number;
}> {
  const due = await repository.dueRefunds(db, now, BATCH);
  const tally = { succeeded: 0, processing: 0, failed: 0 };
  // One at a time: each claim, gateway call and result is its own short transaction.
  for (const { id } of due) {
    const outcome = await processOne(id, now);
    if (outcome) tally[outcome] += 1;
  }
  return tally;
}

async function processOne(
  id: string,
  now: Date,
): Promise<"succeeded" | "processing" | "failed" | null> {
  const claimed = await db.transaction(async (tx) => {
    const refund = await repository.lockRefund(tx, id);
    if (!refund || refund.nextAttemptAt > now) return null;
    if (refund.status !== "requested" && refund.status !== "processing") return null;
    const intent = await repository.findIntent(tx, refund.intentId);
    if (!intent) return null;
    const attempts = refund.attempts + 1;
    // Claimed: another worker waits until this attempt's answer is in.
    await repository.updateRefund(tx, id, {
      attempts,
      nextAttemptAt: new Date(now.getTime() + PROCESSING_MINUTES * MS_PER_MINUTE),
    });
    return { refund: { ...refund, attempts }, intent };
  });
  if (!claimed) return null;
  const { refund, intent } = claimed;
  const gateway = intent.provider === "bangla_qr" ? null : gatewayOf(intent.provider);
  let result: RefundResult;
  if (!gateway || !intent.transactionId || !intent.paidAt) {
    result = { status: "failed", error: "The gateway is not set up on this server" };
  } else {
    const input = {
      refundId: refund.id,
      providerPaymentId: intent.providerPaymentId,
      transactionId: intent.transactionId,
      amountPaisa: refund.amountPaisa,
      originalAmountPaisa: intent.amountPaisa,
      paidAt: intent.paidAt,
      reason: refund.note ?? refund.reason,
    };
    try {
      result =
        refund.status === "processing" && refund.providerRef
          ? await gateway.refundStatus({ ...input, providerRef: refund.providerRef })
          : await gateway.refund(input);
    } catch (error) {
      const reason = error instanceof GatewayUnavailableError ? error.message : "unexpected error";
      result = { status: "failed", error: reason };
      if (!(error instanceof GatewayUnavailableError)) {
        logger.error({ refundId: id, err: error }, "gateway refund threw");
      }
    }
  }
  return db.transaction(async (tx) => {
    const current = await repository.lockRefund(tx, id);
    if (!current || current.status === "succeeded") return null;
    const context = systemContext(`payment-refund:${id}`);
    if (result.status === "processing") {
      await repository.updateRefund(tx, id, {
        status: "processing",
        providerRef: result.providerRef ?? current.providerRef,
        lastError: null,
      });
      return "processing";
    }
    if (result.status === "succeeded") {
      await repository.updateRefund(tx, id, {
        status: "succeeded",
        providerRef: result.providerRef ?? current.providerRef,
        lastError: null,
        completedAt: now,
      });
      await posting.post(tx, context, {
        sourceType: "payment_refund",
        sourceId: id,
        businessDate: businessDateOf(now),
        branchId: current.branchId,
        memo: `Refund of online payment ${intent.reference} (${intent.provider})`,
        lines: [
          { account: "order_prepayments", debitPaisa: current.amountPaisa },
          { account: "gateway_clearing", creditPaisa: current.amountPaisa },
        ],
      });
      await audit.record(tx, context, {
        action: "payment_refund.succeeded",
        entityType: "payment_refund",
        entityId: id,
        branchId: current.branchId,
        after: { amountPaisa: current.amountPaisa, providerRef: result.providerRef },
      });
      if (intent.orderId) {
        const order = await ordersRepository.findOrder(tx, intent.orderId);
        if (order) {
          await ordersRepository.addEvent(tx, {
            id: refund.id,
            orderId: order.id,
            status: order.status,
            note: `Refunded ${formatBDT(paisa(current.amountPaisa))} to the customer's ${intent.provider} payment`,
            actorId: null,
          });
        }
      }
      return "succeeded";
    }
    const error = result.error.slice(0, ERROR_MAX);
    const wait = RETRY_MINUTES[current.attempts - 1];
    if (wait !== undefined) {
      await repository.updateRefund(tx, id, {
        status: "requested",
        lastError: error,
        nextAttemptAt: new Date(now.getTime() + wait * MS_PER_MINUTE),
      });
      return null;
    }
    await repository.updateRefund(tx, id, { status: "failed", lastError: error });
    await audit.record(tx, context, {
      action: "payment_refund.failed",
      entityType: "payment_refund",
      entityId: id,
      branchId: current.branchId,
      after: { error, attempts: current.attempts },
    });
    await notify(tx, {
      audience: { roleKey: "manager" },
      branchId: current.branchId,
      type: "payment_refund.failed",
      title: `A refund of ${formatBDT(paisa(current.amountPaisa))} through ${intent.provider} failed`,
      link: `/payments/online?refund=${id}`,
      data: { refundId: id, intentId: intent.id },
      key: `payment_refund.failed:${id}:${String(current.attempts)}`,
    });
    return "failed";
  });
}
