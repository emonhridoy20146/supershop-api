/**
 * PAY-11 (D-203): payment disputes (chargebacks). Accounts record what the acquirer reports
 * against a paid payment, answer with evidence before the deadline, and record the outcome.
 * Lost: the money the acquirer takes back is booked as a loss against the provider's receipts
 * account (Dr payment disputes lost / Cr receipts), so the acquirer's debit line in a later
 * settlement matches it and clears the receipts account. Won: nothing is booked.
 */
import {
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  formatBDT,
  paisa,
  PAYMENT_INTENT_PROVIDER_LABELS,
  type PaymentDisputeDto,
  type openPaymentDisputeBodySchema,
  type paymentDisputeListQuerySchema,
  type resolvePaymentDisputeBodySchema,
  type respondPaymentDisputeBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, gte, inArray, lt, lte } from "drizzle-orm";
import type { z } from "zod";
import { db } from "../../db/client";
import { paymentDisputes } from "../../db/schema";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { attachToOwner, filesOwnedBy, requireFreeFileFor } from "../files/files.service";
import { assertBranchInScope, isBranchVisible } from "../inventory/scope";
import { notify } from "../notifications/notify";
import { listBranchScope } from "../purchasing/common";
import * as repository from "./disputes.repository";
import type { DisputeListed } from "./disputes.repository";
import * as intentsRepository from "./online-payments.repository";

const OWNER_TYPE = "payment_dispute";
const LIVE = new Set(["open", "responded"]);

function toDto(
  row: DisputeListed,
  evidence: PaymentDisputeDto["evidence"],
  today: string,
): PaymentDisputeDto {
  const { dispute } = row;
  const person = (id: string | null, name: string | null) => (id ? { id, name: name ?? "" } : null);
  return {
    id: dispute.id,
    provider: dispute.provider,
    caseReference: dispute.caseReference,
    reason: dispute.reason,
    status: dispute.status,
    branch: { id: dispute.branchId, code: row.branchCode, name: row.branchName },
    payment: {
      intentId: dispute.intentId,
      reference: row.intentReference,
      transactionId: row.intentTransactionId,
      amountPaisa: row.intentAmountPaisa,
      paidAt: row.intentPaidAt?.toISOString() ?? null,
    },
    amountPaisa: dispute.amountPaisa,
    lostPaisa: dispute.lostPaisa,
    openedOn: dispute.openedOn,
    respondBy: dispute.respondBy,
    overdue: LIVE.has(dispute.status) && dispute.respondBy < today,
    note: dispute.note,
    response: dispute.response,
    evidence,
    resolutionNote: dispute.resolutionNote,
    journalEntryId: dispute.journalEntryId,
    settlementId: dispute.settlementId,
    createdBy: { id: dispute.createdBy, name: row.createdByName },
    respondedBy: person(dispute.respondedBy, row.respondedByName),
    resolvedBy: person(dispute.resolvedBy, row.resolvedByName),
    createdAt: dispute.createdAt.toISOString(),
    respondedAt: dispute.respondedAt?.toISOString() ?? null,
    resolvedAt: dispute.resolvedAt?.toISOString() ?? null,
  };
}

export async function get(
  context: AuthedContext,
  id: string,
  now = new Date(),
): Promise<PaymentDisputeDto> {
  const row = await repository.findListed(db, id);
  if (!row || !isBranchVisible(context, row.dispute.branchId)) throw notFound("Dispute");
  return toDto(row, await filesOwnedBy(OWNER_TYPE, id), businessDateOf(now));
}

const SORT_COLUMNS = {
  openedOn: paymentDisputes.openedOn,
  respondBy: paymentDisputes.respondBy,
  amountPaisa: paymentDisputes.amountPaisa,
} as const;

export async function list(
  context: AuthedContext,
  query: z.output<typeof paymentDisputeListQuerySchema>,
  now = new Date(),
): Promise<{ rows: PaymentDisputeDto[]; total: number }> {
  const scope = listBranchScope(context, query.branchId);
  const today = businessDateOf(now);
  const where = and(
    scope === "all" ? undefined : inArray(paymentDisputes.branchId, scope),
    query.status ? eq(paymentDisputes.status, query.status) : undefined,
    query.provider ? eq(paymentDisputes.provider, query.provider) : undefined,
    query.intentId ? eq(paymentDisputes.intentId, query.intentId) : undefined,
    query.overdue
      ? and(
          inArray(paymentDisputes.status, ["open", "responded"]),
          lt(paymentDisputes.respondBy, today),
        )
      : undefined,
    query.from ? gte(paymentDisputes.openedOn, query.from) : undefined,
    query.to ? lte(paymentDisputes.openedOn, query.to) : undefined,
    query.q ? eq(paymentDisputes.caseReference, query.q.trim()) : undefined,
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const { rows, total } = await repository.listDisputes(
    db,
    where,
    by(SORT_COLUMNS[query.sort.field]),
    pageWindow(query),
  );
  const dtos = await Promise.all(
    rows.map(async (row) => toDto(row, await filesOwnedBy(OWNER_TYPE, row.dispute.id), today)),
  );
  return { rows: dtos, total };
}

export async function open(
  context: AuthedContext,
  body: z.output<typeof openPaymentDisputeBodySchema>,
  now = new Date(),
): Promise<{ dispute: PaymentDisputeDto; created: boolean }> {
  const existing = await repository.findDispute(db, body.id);
  if (existing) {
    if (existing.intentId !== body.intentId || existing.caseReference !== body.caseReference) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "This id was used for another dispute");
    }
    return { dispute: await get(context, body.id, now), created: false };
  }
  if (body.openedOn > businessDateOf(now)) {
    throw ruleError(BUSINESS_RULES.PAYMENT_DISPUTE_INVALID, "A dispute cannot open in the future");
  }
  await db.transaction(async (tx) => {
    const intent = await intentsRepository.lockIntent(tx, body.intentId);
    if (!intent || !isBranchVisible(context, intent.branchId)) throw notFound("Payment");
    assertBranchInScope(context, intent.branchId);
    if (intent.paidAt === null || intent.transactionId === null) {
      throw ruleError(BUSINESS_RULES.PAYMENT_DISPUTE_INVALID, "Only a paid payment is disputed", {
        status: intent.status,
      });
    }
    if (await repository.findByCase(tx, intent.provider, body.caseReference)) {
      throw conflictError(CONFLICT_REASONS.DUPLICATE, "This case was recorded already", {
        caseReference: body.caseReference,
      });
    }
    const left =
      intent.amountPaisa - intent.refundedPaisa - (await repository.heldOn(tx, intent.id));
    if (body.amountPaisa > left) {
      throw ruleError(
        BUSINESS_RULES.PAYMENT_DISPUTE_INVALID,
        `At most ${formatBDT(paisa(Math.max(left, 0)))} of this payment can still be disputed`,
        { leftPaisa: Math.max(left, 0) },
      );
    }
    await repository.insertDispute(tx, {
      id: body.id,
      provider: intent.provider,
      intentId: intent.id,
      branchId: intent.branchId,
      caseReference: body.caseReference,
      reason: body.reason,
      amountPaisa: body.amountPaisa,
      openedOn: body.openedOn,
      respondBy: body.respondBy,
      note: body.note,
      createdBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "payment_dispute.opened",
      entityType: "payment_dispute",
      entityId: body.id,
      branchId: intent.branchId,
      after: {
        intentId: intent.id,
        caseReference: body.caseReference,
        reason: body.reason,
        amountPaisa: body.amountPaisa,
        respondBy: body.respondBy,
      },
    });
    await notify(tx, {
      audience: { roleKey: "accountant" },
      branchId: intent.branchId,
      type: "payment.dispute",
      title: `${PAYMENT_INTENT_PROVIDER_LABELS[intent.provider]} dispute of ${formatBDT(paisa(body.amountPaisa))}: answer by ${body.respondBy}`,
      link: `/payments/disputes/${body.id}`,
      data: { disputeId: body.id, intentId: intent.id },
      key: `payment.dispute:${body.id}`,
    });
  });
  return { dispute: await get(context, body.id, now), created: true };
}

async function lockLive(
  context: AuthedContext,
  tx: Parameters<typeof repository.lockDispute>[0],
  id: string,
) {
  const dispute = await repository.lockDispute(tx, id);
  if (!dispute || !isBranchVisible(context, dispute.branchId)) throw notFound("Dispute");
  assertBranchInScope(context, dispute.branchId);
  if (!LIVE.has(dispute.status)) {
    throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This dispute is closed", {
      status: dispute.status,
    });
  }
  return dispute;
}

/** The shop's answer to the acquirer, with evidence; can be sent again until it is closed. */
export async function respond(
  context: AuthedContext,
  id: string,
  body: z.output<typeof respondPaymentDisputeBodySchema>,
  now = new Date(),
): Promise<PaymentDisputeDto> {
  const owner = { type: OWNER_TYPE, id };
  await Promise.all(
    body.evidenceFileIds.map((fileId, index) =>
      requireFreeFileFor(fileId, "dispute_evidence", `evidenceFileIds.${index}`, owner),
    ),
  );
  await db.transaction(async (tx) => {
    const dispute = await lockLive(context, tx, id);
    await repository.updateDispute(tx, id, {
      status: "responded",
      response: body.response,
      respondedBy: context.actor.id,
      respondedAt: now,
    });
    await Promise.all(
      body.evidenceFileIds.map((fileId) => attachToOwner(tx, fileId, owner.type, id)),
    );
    await audit.record(tx, context, {
      action: "payment_dispute.responded",
      entityType: "payment_dispute",
      entityId: id,
      branchId: dispute.branchId,
      before: { status: dispute.status },
      after: { status: "responded", evidence: body.evidenceFileIds.length },
    });
  });
  return get(context, id, now);
}

/** Won: closed. Lost: the money taken back is booked as a loss. */
export async function resolve(
  context: AuthedContext,
  id: string,
  body: z.output<typeof resolvePaymentDisputeBodySchema>,
  now = new Date(),
): Promise<PaymentDisputeDto> {
  await db.transaction(async (tx) => {
    const dispute = await lockLive(context, tx, id);
    if (body.outcome === "won") {
      await repository.updateDispute(tx, id, {
        status: "won",
        resolutionNote: body.note,
        resolvedBy: context.actor.id,
        resolvedAt: now,
      });
    } else {
      const lost = body.lostPaisa ?? dispute.amountPaisa;
      if (lost > dispute.amountPaisa) {
        throw ruleError(
          BUSINESS_RULES.PAYMENT_DISPUTE_INVALID,
          `The acquirer cannot take back more than the ${formatBDT(paisa(dispute.amountPaisa))} disputed`,
        );
      }
      const clearing = dispute.provider === "bangla_qr" ? "mfs_clearing" : "gateway_clearing";
      const memo = `${PAYMENT_INTENT_PROVIDER_LABELS[dispute.provider]} dispute ${dispute.caseReference} lost`;
      const journalEntryId = await posting.post(tx, context, {
        sourceType: "payment_dispute",
        sourceId: id,
        businessDate: businessDateOf(now),
        branchId: dispute.branchId,
        memo,
        lines: [
          { account: "payment_dispute_losses", debitPaisa: lost, memo },
          { account: clearing, creditPaisa: lost, memo },
        ],
      });
      await repository.updateDispute(tx, id, {
        status: "lost",
        lostPaisa: lost,
        journalEntryId,
        resolutionNote: body.note,
        resolvedBy: context.actor.id,
        resolvedAt: now,
      });
    }
    await audit.record(tx, context, {
      action: body.outcome === "won" ? "payment_dispute.won" : "payment_dispute.lost",
      entityType: "payment_dispute",
      entityId: id,
      branchId: dispute.branchId,
      before: { status: dispute.status },
      after: {
        status: body.outcome,
        ...(body.outcome === "lost" ? { lostPaisa: body.lostPaisa ?? dispute.amountPaisa } : {}),
      },
      reason: body.note,
    });
  });
  return get(context, id, now);
}
