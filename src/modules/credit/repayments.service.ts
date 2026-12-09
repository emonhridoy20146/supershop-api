/**
 * CRD-19 (D-201): credit customers pay their dues from far away — from the statement link sent by
 * SMS (no sign-in: the link is the credential) or from the app. They pay by a gateway or a Bangla
 * QR (`payment_intents`, purpose `credit_repayment`; booked when the provider confirms it), or
 * send a bank transfer claim that staff verify against the bank statement.
 */
import {
  addPaisa,
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  formatBDT,
  paisa,
  subtractPaisa,
  type CreditRepaymentAttemptDto,
  type CreditRepaymentPageDto,
  type CreditRepaymentSource,
  type CreditTransferClaimDto,
  type createCreditTransferClaimBodySchema,
  type creditTransferClaimListQuerySchema,
  type startCreditRepaymentBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, inArray, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { db } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { creditTransferClaims } from "../../db/schema";
import { conflictError, duplicateError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import { systemContext, type AuthedContext, type RequestContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import * as storeCredit from "../customers/store-credit.service";
import { attachToOwner, fileRef, requireFreeFileFor } from "../files/files.service";
import { assertBranchInScope } from "../inventory/scope";
import { listBranchScope } from "../purchasing/common";
import { notify } from "../notifications/notify";
import * as intentsRepository from "../online-payments/online-payments.repository";
import type { IntentRow } from "../online-payments/online-payments.repository";
import { repaymentProvidersOf, startCreditRepayment } from "../online-payments/intents.service";
import { getSetting } from "../org/settings.service";
import { shopName } from "../sms/sms.service";
import { customerOfStatementLink } from "./credit-notify.service";
import * as ledgerRepository from "./credit-ledger.repository";
import { autoDebitOf } from "./mandates.service";
import { bookRemotePayment, lockOwed, repaymentBranchOf } from "./remote-payments";
import * as repository from "./repayments.repository";
import type { ClaimListed } from "./repayments.repository";
import { maskReference } from "../customers/sealed";

/** Attempts and claims shown on the pay page. */
const PAGE_HISTORY = 5;
const CLAIM_OWNER = "credit_transfer_claim";

function attemptDto(intent: IntentRow): CreditRepaymentAttemptDto {
  const settled = intent.status === "paid" || intent.status === "partially_refunded";
  return {
    id: intent.id,
    provider: intent.provider,
    status: intent.status,
    amountPaisa: intent.amountPaisa,
    appliedPaisa: intent.appliedPaisa,
    returnedPaisa: settled || intent.status === "refunded" ? intent.refundedPaisa : 0,
    reference: intent.reference,
    redirectUrl: intent.status === "pending" ? intent.redirectUrl : null,
    qrPayload: intent.status === "pending" ? intent.qrPayload : null,
    failureReason: intent.failureReason,
    expiresAt: intent.expiresAt.toISOString(),
    paidAt: intent.paidAt?.toISOString() ?? null,
    createdAt: intent.createdAt.toISOString(),
  };
}

async function claimDto(row: ClaimListed): Promise<CreditTransferClaimDto> {
  const { claim } = row;
  return {
    id: claim.id,
    customer: { id: claim.customerId, code: row.customerCode, name: row.customerName },
    branch: { id: claim.branchId, name: row.branchName },
    source: claim.source,
    amountPaisa: claim.amountPaisa,
    bankName: claim.bankName,
    reference: claim.reference,
    transferredOn: claim.transferredOn,
    slip: await fileRef(claim.slipFileId),
    note: claim.note,
    status: claim.status,
    decidedBy: claim.decidedBy ? { id: claim.decidedBy, name: row.decidedByName ?? "" } : null,
    decidedAt: claim.decidedAt?.toISOString() ?? null,
    decisionNote: claim.decisionNote,
    payment:
      claim.customerPaymentId && row.paymentNumber
        ? { id: claim.customerPaymentId, number: row.paymentNumber }
        : null,
    createdAt: claim.createdAt.toISOString(),
  };
}

/** What the customer owes and how much of it is past due. */
async function duesOf(customerId: string): Promise<{ balance: number; overdue: number }> {
  const account = await ledgerRepository.findAccount(db, customerId);
  if (!account) return { balance: 0, overdue: 0 };
  const today = businessDateOf(new Date());
  const items = await ledgerRepository.openItems(db, customerId);
  const overdue = items
    .filter((item) => item.dueDate < today)
    .map((item) =>
      subtractPaisa(
        subtractPaisa(paisa(item.amountPaisa), paisa(item.paidPaisa)),
        paisa(item.creditedPaisa),
      ),
    );
  return { balance: account.balancePaisa, overdue: addPaisa(...overdue) };
}

async function pageOf(customerId: string): Promise<CreditRepaymentPageDto> {
  const [customer, dues, enabled, min, bankAccount, branchId, attempts, claims] = await Promise.all(
    [
      repository.customerFacts(db, customerId),
      duesOf(customerId),
      getSetting("credit.remoteRepayment"),
      getSetting("credit.repaymentMinPaisa"),
      getSetting("credit.repaymentBankAccount"),
      repaymentBranchOf(db, customerId),
      intentsRepository.repaymentsOf(db, customerId, PAGE_HISTORY),
      repository.claimsOf(db, customerId, PAGE_HISTORY),
    ],
  );
  if (!customer) throw notFound("Customer");
  const open = enabled && dues.balance > 0 && branchId !== null;
  return {
    shop: await shopName(),
    customer: { code: customer.code, name: customer.name },
    balancePaisa: dues.balance,
    overduePaisa: dues.overdue,
    minPaisa: Math.min(min, dues.balance),
    providers: open && branchId ? await repaymentProvidersOf(branchId) : [],
    bankAccount: open ? bankAccount : null,
    attempts: attempts.map(attemptDto),
    claims: (await Promise.all(claims.map(claimDto))).map(
      ({ customer: _customer, decidedBy: _decidedBy, ...claim }) => claim,
    ),
    autoDebit: await autoDebitOf(customerId, branchId),
  };
}

/** Remote repayment is on, the customer owes something and has a branch to book it at. */
async function repaymentTerms(
  customerId: string,
): Promise<{ owed: number; min: number; branchId: string }> {
  if (!(await getSetting("credit.remoteRepayment"))) {
    throw ruleError(BUSINESS_RULES.CREDIT_REPAYMENT_INVALID, "Dues cannot be paid online");
  }
  const [{ balance }, min, branchId] = await Promise.all([
    duesOf(customerId),
    getSetting("credit.repaymentMinPaisa"),
    repaymentBranchOf(db, customerId),
  ]);
  if (balance <= 0 || branchId === null) {
    throw ruleError(BUSINESS_RULES.CREDIT_REPAYMENT_INVALID, "Nothing is owed");
  }
  return { owed: balance, min: Math.min(min, balance), branchId };
}

function assertAmount(amount: number, terms: { owed: number; min: number }): void {
  if (amount > terms.owed || amount < terms.min) {
    throw ruleError(
      BUSINESS_RULES.CREDIT_REPAYMENT_INVALID,
      `Pay between ${formatBDT(paisa(terms.min))} and ${formatBDT(paisa(terms.owed))}`,
      { minPaisa: terms.min, owedPaisa: terms.owed },
    );
  }
}

async function start(
  customerId: string,
  body: z.output<typeof startCreditRepaymentBodySchema>,
): Promise<CreditRepaymentPageDto> {
  const existing = await intentsRepository.findIntent(db, body.id);
  if (!existing) {
    const terms = await repaymentTerms(customerId);
    const amount = body.amountPaisa ?? terms.owed;
    assertAmount(amount, terms);
    const customer = await repository.customerFacts(db, customerId);
    if (!customer) throw notFound("Customer");
    await startCreditRepayment({
      id: body.id,
      customerId,
      branchId: terms.branchId,
      provider: body.provider,
      amountPaisa: amount,
      customer: { name: customer.name, phone: customer.phone ?? "" },
      description: `Dues of ${customer.code}`,
    });
  } else if (existing.customerId !== customerId || existing.purpose !== "credit_repayment") {
    throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "This id was used for another payment");
  }
  return pageOf(customerId);
}

async function createClaim(
  context: RequestContext,
  customerId: string,
  source: CreditRepaymentSource,
  body: z.output<typeof createCreditTransferClaimBodySchema>,
): Promise<{ page: CreditRepaymentPageDto; created: boolean }> {
  const existing = await repository.findClaim(db, body.id);
  if (existing) {
    const { claim } = existing;
    if (claim.customerId !== customerId || claim.amountPaisa !== body.amountPaisa) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different claim has this id");
    }
    return { page: await pageOf(customerId), created: false };
  }
  const terms = await repaymentTerms(customerId);
  if (!(await getSetting("credit.repaymentBankAccount"))) {
    throw ruleError(BUSINESS_RULES.CREDIT_REPAYMENT_INVALID, "Bank transfers are not taken");
  }
  assertAmount(body.amountPaisa, terms);
  const owner = { type: CLAIM_OWNER, id: body.id };
  if (body.slipFileId) {
    const file = await requireFreeFileFor(body.slipFileId, "transfer_slip", "slipFileId", owner);
    // Only the customer's own upload (the statement link cannot upload).
    if (file.uploadedBy === null || file.uploadedBy !== context.actor?.id) {
      throw duplicateError("slipFileId", "Upload the receipt from your own account");
    }
  }
  try {
    await db.transaction(async (tx) => {
      await repository.insertClaim(tx, {
        id: body.id,
        customerId,
        branchId: terms.branchId,
        source,
        amountPaisa: body.amountPaisa,
        bankName: body.bankName,
        reference: body.reference,
        transferredOn: body.transferredOn,
        slipFileId: body.slipFileId,
        note: body.note,
      });
      if (body.slipFileId) await attachToOwner(tx, body.slipFileId, owner.type, owner.id);
      await audit.record(tx, context, {
        action: "credit_transfer_claim.created",
        entityType: CLAIM_OWNER,
        entityId: body.id,
        branchId: terms.branchId,
        after: {
          customerId,
          source,
          amountPaisa: body.amountPaisa,
          // CUS-12 (D-244): the bank and reference are sealed on the claim, not copied here.
          reference: maskReference(body.reference),
          transferredOn: body.transferredOn,
        },
      });
      await notify(tx, {
        audience: { roleKey: "manager" },
        branchId: terms.branchId,
        type: "credit.transfer_claim",
        title: `Bank transfer of ${formatBDT(paisa(body.amountPaisa))} to verify`,
        link: `/credit/transfer-claims/${body.id}`,
        data: { claimId: body.id, customerId },
        key: `credit.transfer_claim:${body.id}`,
      });
    });
  } catch (error) {
    if (
      isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "credit_transfer_claims_reference_uq") ||
      isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "credit_transfer_claims_reference_hash_uq")
    ) {
      throw duplicateError("reference", "This transfer reference was already sent");
    }
    throw error;
  }
  return { page: await pageOf(customerId), created: true };
}

// PUBLIC: the statement link -------------------------------------------------------------------

export async function statementPage(token: string): Promise<CreditRepaymentPageDto> {
  return pageOf(await customerOfStatementLink(token));
}

export async function startFromStatement(
  token: string,
  body: z.output<typeof startCreditRepaymentBodySchema>,
): Promise<CreditRepaymentPageDto> {
  return start(await customerOfStatementLink(token), body);
}

export async function claimFromStatement(
  token: string,
  body: z.output<typeof createCreditTransferClaimBodySchema>,
  requestId: string,
): Promise<{ page: CreditRepaymentPageDto; created: boolean }> {
  const customerId = await customerOfStatementLink(token);
  return createClaim(systemContext(requestId), customerId, "statement_link", body);
}

/** PUBLIC: where the customer lands after the gateway; the reference is the random attempt id. */
export async function resultOf(reference: string): Promise<CreditRepaymentAttemptDto> {
  const intent = await intentsRepository.findByReference(db, reference.toUpperCase());
  if (!intent || intent.purpose !== "credit_repayment") throw notFound("Payment");
  return attemptDto(intent);
}

// The customer's app --------------------------------------------------------------------------

export function appPage(customerId: string): Promise<CreditRepaymentPageDto> {
  return pageOf(customerId);
}

export function startFromApp(
  customerId: string,
  body: z.output<typeof startCreditRepaymentBodySchema>,
): Promise<CreditRepaymentPageDto> {
  return start(customerId, body);
}

export function claimFromApp(
  context: AuthedContext,
  customerId: string,
  body: z.output<typeof createCreditTransferClaimBodySchema>,
): Promise<{ page: CreditRepaymentPageDto; created: boolean }> {
  return createClaim(context, customerId, "app", body);
}

// Staff: verifying claims ---------------------------------------------------------------------

export async function listClaims(
  context: AuthedContext,
  query: z.output<typeof creditTransferClaimListQuerySchema>,
): Promise<{ rows: CreditTransferClaimDto[]; total: number }> {
  const scope = listBranchScope(context, undefined);
  const where: SQL | undefined = and(
    scope === "all" ? undefined : inArray(creditTransferClaims.branchId, [...scope]),
    query.status ? eq(creditTransferClaims.status, query.status) : undefined,
    query.customerId ? eq(creditTransferClaims.customerId, query.customerId) : undefined,
  );
  const column =
    query.sort.field === "amountPaisa"
      ? creditTransferClaims.amountPaisa
      : creditTransferClaims.createdAt;
  const direction = query.sort.direction === "asc" ? asc : desc;
  const result = await repository.listClaims(db, where, direction(column), pageWindow(query));
  return { rows: await Promise.all(result.rows.map(claimDto)), total: result.total };
}

export async function getClaim(
  context: AuthedContext,
  id: string,
): Promise<CreditTransferClaimDto> {
  const row = await repository.findClaim(db, id);
  if (!row) throw notFound("Transfer claim");
  assertBranchInScope(context, row.claim.branchId);
  return claimDto(row);
}

async function lockPending(tx: Parameters<typeof lockOwed>[0], context: AuthedContext, id: string) {
  const claim = await repository.lockClaim(tx, id);
  if (!claim) throw notFound("Transfer claim");
  assertBranchInScope(context, claim.branchId);
  if (claim.status !== "pending") {
    throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This claim was already decided", {
      status: claim.status,
    });
  }
  return claim;
}

/**
 * The money is in the bank: it is booked against the dues (oldest bills first). If less is owed
 * by now, the rest goes to the customer's wallet.
 */
export async function verifyClaim(
  context: AuthedContext,
  id: string,
  note: string | null,
  now = new Date(),
): Promise<CreditTransferClaimDto> {
  await db.transaction(async (tx) => {
    const claim = await lockPending(tx, context, id);
    const owed = await lockOwed(tx, claim.customerId);
    const applied = Math.min(claim.amountPaisa, owed);
    if (applied <= 0) {
      throw ruleError(
        BUSINESS_RULES.CREDIT_REPAYMENT_INVALID,
        "Nothing is owed now; reject the claim and return the money",
      );
    }
    const paymentId = newId();
    await bookRemotePayment(tx, context, {
      id: paymentId,
      customerId: claim.customerId,
      branchId: claim.branchId,
      method: "bank",
      amountPaisa: applied,
      reference: claim.reference,
      notes: `Bank transfer from ${claim.bankName} on ${claim.transferredOn}`,
      debitAccount: "bank",
      intentId: null,
      verifiedBy: context.actor.id,
      now,
    });
    const excess = subtractPaisa(paisa(claim.amountPaisa), paisa(applied));
    if (excess > 0) {
      const businessDate = businessDateOf(now);
      await posting.post(tx, context, {
        sourceType: CLAIM_OWNER,
        sourceId: claim.id,
        businessDate,
        branchId: claim.branchId,
        memo: `Bank transfer ${claim.reference}: more than was owed, kept in the wallet`,
        lines: [
          { account: "bank", debitPaisa: excess },
          { account: "store_credit", creditPaisa: excess },
        ],
      });
      await storeCredit.post(tx, {
        customerId: claim.customerId,
        branchId: claim.branchId,
        type: "refund",
        amountPaisa: excess,
        businessDate,
        refType: CLAIM_OWNER,
        refId: claim.id,
        note: `More than was owed, bank transfer ${claim.reference}`,
        createdBy: context.actor.id,
      });
    }
    await repository.decideClaim(tx, id, {
      status: "verified",
      decidedBy: context.actor.id,
      decidedAt: now,
      decisionNote: note,
      customerPaymentId: paymentId,
    });
    await audit.record(tx, context, {
      action: "credit_transfer_claim.verified",
      entityType: CLAIM_OWNER,
      entityId: id,
      branchId: claim.branchId,
      after: { paymentId, appliedPaisa: applied, walletPaisa: excess },
    });
  });
  return getClaim(context, id);
}

export async function rejectClaim(
  context: AuthedContext,
  id: string,
  reason: string,
  now = new Date(),
): Promise<CreditTransferClaimDto> {
  await db.transaction(async (tx) => {
    const claim = await lockPending(tx, context, id);
    await repository.decideClaim(tx, id, {
      status: "rejected",
      decidedBy: context.actor.id,
      decidedAt: now,
      decisionNote: reason,
      customerPaymentId: null,
    });
    await audit.record(tx, context, {
      action: "credit_transfer_claim.rejected",
      entityType: CLAIM_OWNER,
      entityId: id,
      branchId: claim.branchId,
      reason,
    });
  });
  return getClaim(context, id);
}
