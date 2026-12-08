/**
 * PAY-07 gateway settlements (task 7.8, D-170). The accountant keys or imports what a gateway (or
 * the Bangla QR acquirer) paid into the bank: one line per transaction, with the gateway's charge.
 * Each line is matched to our paid payments and gateway refunds by transaction id; the draft shows
 * what matched, what differs and what is not ours. Posting moves the money from the gateway's
 * receipts account to the bank, books the charges, marks the matched payments and refunds settled
 * (a transaction is settled once), and — only when told to — books unexplained lines to other
 * income or gateway charges. The reconciliation report shows what is still waiting to be paid out.
 */
import {
  addPaisa,
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  formatBDT,
  paisa,
  subtractPaisa,
  type GatewayReconciliationDto,
  type GatewaySettlementDto,
  type PaymentIntentProvider,
  type SettlementLineMatch,
  type SystemAccountKey,
  type createGatewaySettlementBodySchema,
  type gatewaySettlementListQuerySchema,
  type postGatewaySettlementBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, gte, lte } from "drizzle-orm";
import type { z } from "zod";
import { db } from "../../db/client";
import { paymentSettlements } from "../../db/schema";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import type { PostingLine } from "../accounting/posting.service";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { getSetting } from "../org/settings.service";
import * as cashAccountsRepository from "../payments/cash-accounts.repository";
import * as repository from "./online-payments.repository";
import type { IntentRow, RefundRow } from "./online-payments.repository";
import * as disputesRepository from "./disputes.repository";
import type { DisputeRow } from "./disputes.repository";

const MS_PER_DAY = 86_400_000;

/** Where the provider's receipts wait for its payout. */
function clearingOf(provider: PaymentIntentProvider): SystemAccountKey {
  return provider === "bangla_qr" ? "mfs_clearing" : "gateway_clearing";
}

interface LineInput {
  readonly transactionId: string;
  readonly amountPaisa: number;
  readonly feePaisa: number;
  readonly subMerchantId: string | null;
}

interface MatchedLine extends LineInput {
  readonly match: SettlementLineMatch;
  readonly intent: IntentRow | null;
  readonly refund: RefundRow | null;
  readonly dispute: DisputeRow | null;
  readonly expectedPaisa: number | null;
  readonly branchId: string | null;
}

/** PAY-11 (D-203): the acquirer credited another outlet than the QR was made for. */
function otherOutlet(line: LineInput, intent: IntentRow): boolean {
  return (
    line.subMerchantId !== null &&
    intent.subMerchantId !== null &&
    line.subMerchantId.toUpperCase() !== intent.subMerchantId.toUpperCase()
  );
}

function paymentMatch(line: LineInput, intent: IntentRow | undefined) {
  if (!intent || intent.paidAt === null) return "unmatched" as const;
  if (intent.settlementId !== null) return "duplicate" as const;
  if (intent.amountPaisa !== line.amountPaisa) return "amount_mismatch" as const;
  return otherOutlet(line, intent) ? ("outlet_mismatch" as const) : ("payment" as const);
}

/** PAY-11 (D-203): the acquirer's debit for a lost dispute, by its case reference. */
function disputeMatch(line: { amountPaisa: number }, dispute: DisputeRow) {
  if (dispute.settlementId !== null) return "duplicate" as const;
  return dispute.lostPaisa === -line.amountPaisa
    ? ("dispute" as const)
    : ("amount_mismatch" as const);
}

function refundMatch(line: { amountPaisa: number }, refund: RefundRow | undefined) {
  if (!refund) return "unmatched" as const;
  if (refund.settlementId !== null) return "duplicate" as const;
  return refund.amountPaisa === -line.amountPaisa
    ? ("refund" as const)
    : ("amount_mismatch" as const);
}

async function matchLines(
  provider: PaymentIntentProvider,
  lines: readonly LineInput[],
): Promise<MatchedLine[]> {
  const ids = lines.map((line) => line.transactionId.toUpperCase());
  const [intents, refunds, disputes] = await Promise.all([
    repository.intentsByTransaction(db, provider, ids),
    repository.refundsByProviderRef(db, provider, ids),
    disputesRepository.lostByCase(db, provider, ids),
  ]);
  const disputeOf = new Map(disputes.map((row) => [row.caseReference.toUpperCase(), row]));
  const intentOf = new Map(intents.map((row) => [(row.transactionId ?? "").toUpperCase(), row]));
  const refundOf = new Map(
    refunds.map((row) => [(row.refund.providerRef ?? "").toUpperCase(), row.refund]),
  );
  return lines.map((line) => {
    const key = line.transactionId.toUpperCase();
    if (line.amountPaisa > 0) {
      const intent = intentOf.get(key);
      const match = paymentMatch(line, intent);
      return {
        ...line,
        transactionId: key,
        match,
        intent: intent ?? null,
        refund: null,
        dispute: null,
        expectedPaisa: match === "amount_mismatch" && intent ? intent.amountPaisa : null,
        branchId: intent?.branchId ?? null,
      };
    }
    const refund = refundOf.get(key);
    const dispute = disputeOf.get(key);
    if (!refund && dispute) {
      const match = disputeMatch(line, dispute);
      return {
        ...line,
        transactionId: key,
        match,
        intent: null,
        refund: null,
        dispute,
        expectedPaisa: match === "amount_mismatch" ? -(dispute.lostPaisa ?? 0) : null,
        branchId: dispute.branchId,
      };
    }
    const match = refundMatch(line, refund);
    return {
      ...line,
      transactionId: key,
      match,
      intent: null,
      refund: refund ?? null,
      dispute: null,
      expectedPaisa: match === "amount_mismatch" && refund ? -refund.amountPaisa : null,
      branchId: refund?.branchId ?? null,
    };
  });
}

const isMatched = (line: { match: SettlementLineMatch }) =>
  line.match === "payment" || line.match === "refund" || line.match === "dispute";

export async function get(id: string): Promise<GatewaySettlementDto> {
  const { rows } = await repository.listSettlements(db, eq(paymentSettlements.id, id), [], {
    limit: 1,
    offset: 0,
  });
  const [row] = rows;
  if (!row) throw notFound("Settlement");
  const lines = await repository.settlementLines(db, id);
  const settlement = row.settlement;
  return {
    id: settlement.id,
    provider: settlement.provider,
    settledOn: settlement.settledOn,
    reference: settlement.reference,
    cashAccount: { id: settlement.cashAccountId, name: row.cashAccountName },
    status: settlement.status,
    grossPaisa: settlement.grossPaisa,
    feePaisa: settlement.feePaisa,
    netPaisa: settlement.netPaisa,
    matchedLines: settlement.matchedLines,
    exceptionLines: settlement.exceptionLines,
    note: settlement.note,
    journalEntryId: settlement.journalEntryId,
    createdBy: { id: settlement.createdBy, name: row.createdByName },
    postedBy: settlement.postedBy
      ? { id: settlement.postedBy, name: row.postedByName ?? "" }
      : null,
    createdAt: settlement.createdAt.toISOString(),
    postedAt: settlement.postedAt?.toISOString() ?? null,
    lines: lines.map(({ line, branchCode, branchName }) => ({
      id: line.id,
      lineNo: line.lineNo,
      transactionId: line.transactionId,
      amountPaisa: line.amountPaisa,
      feePaisa: line.feePaisa,
      match: line.match,
      intentId: line.intentId,
      refundId: line.refundId,
      expectedPaisa: line.expectedPaisa,
      subMerchantId: line.subMerchantId,
      disputeId: line.disputeId,
      branch: line.branchId
        ? { id: line.branchId, code: branchCode ?? "", name: branchName ?? "" }
        : null,
    })),
  };
}

const SORT_COLUMNS = {
  settledOn: paymentSettlements.settledOn,
  createdAt: paymentSettlements.createdAt,
  netPaisa: paymentSettlements.netPaisa,
} as const;

export async function list(
  query: z.output<typeof gatewaySettlementListQuerySchema>,
): Promise<{ rows: GatewaySettlementDto[]; total: number }> {
  const where = and(
    query.provider ? eq(paymentSettlements.provider, query.provider) : undefined,
    query.status ? eq(paymentSettlements.status, query.status) : undefined,
    query.from ? gte(paymentSettlements.settledOn, query.from) : undefined,
    query.to ? lte(paymentSettlements.settledOn, query.to) : undefined,
    query.q ? eq(paymentSettlements.reference, query.q.trim()) : undefined,
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const { rows, total } = await repository.listSettlements(
    db,
    where,
    [by(SORT_COLUMNS[query.sort.field])],
    pageWindow(query),
  );
  // Each settlement's lines are read on their own (a page holds at most a few dozen).
  const settlements = await Promise.all(rows.map((row) => get(row.settlement.id)));
  return { rows: settlements, total };
}

export async function create(
  context: AuthedContext,
  body: z.output<typeof createGatewaySettlementBodySchema>,
): Promise<{ settlement: GatewaySettlementDto; created: boolean }> {
  const existing = await repository.findSettlement(db, body.id);
  if (existing) {
    if (existing.provider !== body.provider || existing.reference !== body.reference) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "This id was used for another settlement");
    }
    return { settlement: await get(body.id), created: false };
  }
  if (await repository.findSettlementByReference(db, body.provider, body.reference)) {
    throw conflictError(CONFLICT_REASONS.DUPLICATE, "This settlement was entered already", {
      reference: body.reference,
    });
  }
  const account = await cashAccountsRepository.findAccount(db, body.cashAccountId);
  if (!account || account.type !== "bank" || !account.isActive) {
    throw ruleError(BUSINESS_RULES.SETTLEMENT_MISMATCH, "Choose an active bank account", {
      cashAccountId: body.cashAccountId,
    });
  }
  const central = await getSetting("payments.banglaQrSettlementAccountId");
  if (body.provider === "bangla_qr" && central !== null && central !== body.cashAccountId) {
    throw ruleError(
      BUSINESS_RULES.SETTLEMENT_MISMATCH,
      "Bangla QR takings are settled into the central settlement account",
      { cashAccountId: body.cashAccountId, settlementAccountId: central },
    );
  }
  const gross = addPaisa(...body.lines.map((line) => paisa(line.amountPaisa)));
  const fee = addPaisa(...body.lines.map((line) => paisa(line.feePaisa)));
  if (gross - fee !== body.netPaisa) {
    throw ruleError(
      BUSINESS_RULES.SETTLEMENT_MISMATCH,
      `The lines come to ${formatBDT(paisa(gross - fee))} after charges, not ${formatBDT(paisa(body.netPaisa))}`,
      { grossPaisa: gross, feePaisa: fee, netPaisa: body.netPaisa },
    );
  }
  const lines = await matchLines(body.provider, body.lines);
  const matched = lines.filter(isMatched).length;
  await db.transaction(async (tx) => {
    await repository.insertSettlement(
      tx,
      {
        id: body.id,
        provider: body.provider,
        settledOn: body.settledOn,
        reference: body.reference,
        cashAccountId: body.cashAccountId,
        grossPaisa: gross,
        feePaisa: fee,
        netPaisa: body.netPaisa,
        matchedLines: matched,
        exceptionLines: lines.length - matched,
        note: body.note,
        createdBy: context.actor.id,
      },
      lines.map((line, index) => ({
        id: newId(),
        settlementId: body.id,
        lineNo: index + 1,
        transactionId: line.transactionId,
        amountPaisa: line.amountPaisa,
        feePaisa: line.feePaisa,
        match: line.match,
        intentId: line.intent?.id ?? null,
        refundId: line.refund?.id ?? null,
        expectedPaisa: line.expectedPaisa,
        branchId: line.branchId,
        subMerchantId: line.subMerchantId,
        disputeId: line.dispute?.id ?? null,
      })),
    );
    await audit.record(tx, context, {
      action: "payment_settlement.created",
      entityType: "payment_settlement",
      entityId: body.id,
      branchId: null,
      after: {
        provider: body.provider,
        reference: body.reference,
        netPaisa: body.netPaisa,
        lines: lines.length,
        exceptions: lines.length - matched,
      },
    });
  });
  return { settlement: await get(body.id), created: true };
}

/** Lines of a posting for one settlement line (exceptions only when accepted). */
function linePostings(line: MatchedLine, clearing: SystemAccountKey): PostingLine[] {
  const memo = `Settlement line ${line.transactionId}`;
  const fee: PostingLine[] =
    line.feePaisa > 0
      ? [{ account: "gateway_fees", debitPaisa: line.feePaisa, branchId: line.branchId, memo }]
      : [];
  if (isMatched(line)) {
    const money: PostingLine =
      line.amountPaisa > 0
        ? { account: clearing, creditPaisa: line.amountPaisa, branchId: line.branchId, memo }
        : { account: clearing, debitPaisa: -line.amountPaisa, branchId: line.branchId, memo };
    return [money, ...fee];
  }
  const money: PostingLine =
    line.amountPaisa > 0
      ? { account: "other_income", creditPaisa: line.amountPaisa, branchId: null, memo }
      : { account: "gateway_fees", debitPaisa: -line.amountPaisa, branchId: null, memo };
  return [money, ...fee];
}

export async function post(
  context: AuthedContext,
  id: string,
  body: z.output<typeof postGatewaySettlementBodySchema>,
  now = new Date(),
): Promise<GatewaySettlementDto> {
  await db.transaction(async (tx) => {
    const settlement = await repository.lockSettlement(tx, id);
    if (!settlement) throw notFound("Settlement");
    if (settlement.status !== "draft") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "Only a draft settlement is posted", {
        status: settlement.status,
      });
    }
    const stored = await repository.settlementLines(tx, id);
    // Matched again now: a payment may have been settled by another settlement since.
    const lines = await matchLines(
      settlement.provider,
      stored.map(({ line }) => line),
    );
    const exceptions = lines.filter((line) => !isMatched(line));
    if (exceptions.length > 0 && !body.acceptExceptions) {
      throw ruleError(
        BUSINESS_RULES.SETTLEMENT_MISMATCH,
        `${String(exceptions.length)} lines do not match our payments; check them or accept them as exceptions`,
        { lines: exceptions.map((line) => line.transactionId) },
      );
    }
    const account = await cashAccountsRepository.findAccount(tx, settlement.cashAccountId);
    if (!account) throw notFound("Bank account");
    const clearing = clearingOf(settlement.provider);
    const journalEntryId = await posting.post(tx, context, {
      sourceType: "payment_settlement",
      sourceId: id,
      businessDate:
        businessDateOf(now) < settlement.settledOn ? businessDateOf(now) : settlement.settledOn,
      branchId: account.branchId,
      memo: `${settlement.provider} settlement ${settlement.reference}`,
      lines: [
        ...(settlement.netPaisa >= 0
          ? [{ account: { id: account.ledgerAccountId }, debitPaisa: settlement.netPaisa }]
          : [{ account: { id: account.ledgerAccountId }, creditPaisa: -settlement.netPaisa }]),
        ...lines.flatMap((line) => linePostings(line, clearing)),
      ],
    });
    await repository.markSettled(
      tx,
      id,
      lines.filter((line) => line.match === "payment").flatMap((line) => line.intent?.id ?? []),
      lines.filter((line) => line.match === "refund").flatMap((line) => line.refund?.id ?? []),
    );
    await disputesRepository.markSettled(
      tx,
      id,
      lines.filter((line) => line.match === "dispute").flatMap((line) => line.dispute?.id ?? []),
    );
    await repository.updateSettlement(tx, id, {
      status: "posted",
      journalEntryId,
      postedBy: context.actor.id,
      postedAt: now,
      matchedLines: lines.length - exceptions.length,
      exceptionLines: exceptions.length,
      note: body.note ?? settlement.note,
    });
    await audit.record(tx, context, {
      action: "payment_settlement.posted",
      entityType: "payment_settlement",
      entityId: id,
      branchId: null,
      after: { netPaisa: settlement.netPaisa, exceptions: exceptions.length },
      ...(body.note ? { reason: body.note } : {}),
    });
  });
  return get(id);
}

export async function cancel(context: AuthedContext, id: string): Promise<GatewaySettlementDto> {
  await db.transaction(async (tx) => {
    const settlement = await repository.lockSettlement(tx, id);
    if (!settlement) throw notFound("Settlement");
    if (settlement.status !== "draft") {
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        "A posted settlement is corrected with a journal, not cancelled",
        { status: settlement.status },
      );
    }
    await repository.updateSettlement(tx, id, { status: "cancelled", cancelledAt: new Date() });
    await audit.record(tx, context, {
      action: "payment_settlement.cancelled",
      entityType: "payment_settlement",
      entityId: id,
      branchId: null,
    });
  });
  return get(id);
}

/** PAY-07: per provider in the period — paid, refunded, settled, charges, and still to come. */
export async function reconciliation(
  query: { from: string; to: string },
  now = new Date(),
): Promise<GatewayReconciliationDto> {
  const days = await getSetting("payments.gatewaySettlementDays");
  const from = new Date(`${query.from}T00:00:00+06:00`);
  const to = new Date(`${query.to}T24:00:00+06:00`);
  const { paid, refunded, settled } = await repository.reconciliation(
    db,
    from,
    to,
    new Date(now.getTime() - days * MS_PER_DAY),
  );
  const providers = [
    ...new Set([
      ...paid.map((row) => row.provider),
      ...refunded.map((row) => row.provider),
      ...settled.map((row) => row.provider),
    ]),
  ].sort();
  return {
    from: query.from,
    to: query.to,
    providers: providers.map((provider) => {
      const p = paid.find((row) => row.provider === provider);
      const r = refunded.find((row) => row.provider === provider);
      const s = settled.find((row) => row.provider === provider);
      return {
        provider,
        paidPaisa: Number(p?.paidPaisa ?? 0),
        refundedPaisa: Number(r?.refundedPaisa ?? 0),
        settledGrossPaisa: Number(s?.grossPaisa ?? 0),
        feePaisa: Number(s?.feePaisa ?? 0),
        unsettledPaisa: subtractPaisa(
          paisa(Number(p?.unsettledPaisa ?? 0)),
          paisa(Number(r?.unsettledPaisa ?? 0)),
        ),
        unsettledCount: p?.unsettledCount ?? 0,
        overdueCount: p?.overdueCount ?? 0,
      };
    }),
  };
}
