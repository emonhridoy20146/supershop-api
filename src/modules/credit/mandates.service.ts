/**
 * CRD-20 (D-202): bKash auto-debit of credit dues. The customer sets an agreement up (cap and day
 * of the month) and confirms it at bKash; each month, from that day, the job charges what has
 * fallen due, up to the cap, and tries a failed charge again on the next days
 * (`credit.autoDebitRetries`). The customer or staff cancel it at any time.
 */
import {
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  maskPhone,
  type CreditAutoDebitRunDto,
  type CreditMandateDto,
  type CreditRepaymentSource,
  type OwnCreditMandateDto,
  type createCreditMandateBodySchema,
  type creditMandateListQuerySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, inArray, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { env } from "../../config/env";
import { db } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { creditMandates } from "../../db/schema";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { logger } from "../../lib/logger";
import { pageWindow } from "../../lib/pagination";
import { systemContext, type AuthedContext, type RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope } from "../inventory/scope";
import { gatewayOf, GatewayUnavailableError } from "../integrations/payments";
import { chargeUnderAgreement, gatewaysOf, newReference } from "../online-payments/intents.service";
import { getSetting } from "../org/settings.service";
import { listBranchScope } from "../purchasing/common";
import { customerOfStatementLink } from "./credit-notify.service";
import * as ledgerRepository from "./credit-ledger.repository";
import * as repository from "./mandates.repository";
import type { ChargeRow, MandateListed, MandateRow } from "./mandates.repository";
import { repaymentBranchOf } from "./remote-payments";
import { customerFacts } from "./repayments.repository";

/** `YYYY-MM` is the first seven characters of a `YYYY-MM-DD` date. */
const YEAR_MONTH_LENGTH = 7;
/** The day of the month in a `YYYY-MM-DD` date. */
const DAY_START = 8;
const OWNER = "credit_mandate";

const base = (url: string) => (url.endsWith("/") ? url.slice(0, -1) : url);

function agreementReturnUrl(reference: string): string {
  return `${base(env.PUBLIC_API_URL)}/api/v1/public/auto-debit/bkash/return?ref=${reference}`;
}

/** Where the customer lands after confirming (or not) at bKash. */
export function agreementResultUrl(reference: string): string {
  return `${base(env.PUBLIC_WEB_URL)}/repay/auto-debit?ref=${reference}`;
}

function ownDto(row: MandateRow, charge: ChargeRow | undefined): OwnCreditMandateDto {
  return {
    id: row.id,
    provider: row.provider,
    status: row.status,
    maxPerChargePaisa: row.maxPerChargePaisa,
    dayOfMonth: row.dayOfMonth,
    payer: row.payerMasked,
    redirectUrl: row.status === "pending" ? row.redirectUrl : null,
    activatedAt: row.activatedAt?.toISOString() ?? null,
    cancelledAt: row.cancelledAt?.toISOString() ?? null,
    cancelReason: row.cancelReason,
    failureReason: row.failureReason,
    lastCharge: row.chargePeriod
      ? {
          period: row.chargePeriod,
          attempts: row.chargeAttempts,
          intentId: charge?.id ?? null,
          status: charge?.status ?? null,
          amountPaisa: charge?.amountPaisa ?? null,
        }
      : null,
    createdAt: row.createdAt.toISOString(),
  };
}

async function staffDto(row: MandateListed): Promise<CreditMandateDto> {
  const charges = await repository.lastCharges(db, [row.mandate.id]);
  const { mandate } = row;
  return {
    ...ownDto(mandate, charges.get(mandate.id)),
    customer: { id: mandate.customerId, code: row.customerCode, name: row.customerName },
    cancelledBy: mandate.cancelledBy
      ? { id: mandate.cancelledBy, name: row.cancelledByName ?? "" }
      : null,
  };
}

/** Auto-debit can be set up for customers booked at this branch. */
export async function autoDebitOffered(branchId: string | null): Promise<boolean> {
  if (!branchId || !(await getSetting("credit.autoDebit"))) return false;
  const gateways = await gatewaysOf(branchId);
  return gateways.includes("bkash") && gatewayOf("bkash")?.agreements !== undefined;
}

/** For the pay page: whether it is offered, and the customer's latest agreement. */
export async function autoDebitOf(
  customerId: string,
  branchId: string | null,
): Promise<{ offered: boolean; mandate: OwnCreditMandateDto | null }> {
  const [offered, latest] = await Promise.all([
    autoDebitOffered(branchId),
    repository.latestOf(db, customerId),
  ]);
  if (!latest) return { offered, mandate: null };
  const charges = await repository.lastCharges(db, [latest.id]);
  return { offered, mandate: ownDto(latest, charges.get(latest.id)) };
}

/** Starts an agreement: written as pending, then bKash gives the page to confirm it on. */
export async function createMandate(
  context: RequestContext,
  customerId: string,
  source: CreditRepaymentSource,
  body: z.output<typeof createCreditMandateBodySchema>,
): Promise<{ mandate: OwnCreditMandateDto; created: boolean }> {
  const existing = await repository.findMandate(db, body.id);
  if (existing) {
    if (existing.mandate.customerId !== customerId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different agreement has this id");
    }
    return { mandate: ownDto(existing.mandate, undefined), created: false };
  }
  const branchId = await repaymentBranchOf(db, customerId);
  if (!(await autoDebitOffered(branchId)) || !branchId) {
    throw ruleError(BUSINESS_RULES.CREDIT_AUTO_DEBIT_INVALID, "Auto-debit is not offered");
  }
  if (!(await ledgerRepository.findAccount(db, customerId))) {
    throw ruleError(BUSINESS_RULES.CREDIT_AUTO_DEBIT_INVALID, "There is no credit account");
  }
  const customer = await customerFacts(db, customerId);
  if (!customer) throw notFound("Customer");
  const reference = newReference();
  try {
    await db.transaction(async (tx) => {
      await repository.insertMandate(tx, {
        id: body.id,
        customerId,
        branchId,
        provider: body.provider,
        source,
        maxPerChargePaisa: body.maxPerChargePaisa,
        dayOfMonth: body.dayOfMonth,
        reference,
        createdBy: context.actor?.id ?? null,
      });
      await audit.record(tx, context, {
        action: "credit_mandate.created",
        entityType: OWNER,
        entityId: body.id,
        branchId,
        after: {
          customerId,
          source,
          maxPerChargePaisa: body.maxPerChargePaisa,
          dayOfMonth: body.dayOfMonth,
        },
      });
    });
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "credit_mandates_live_uq")) {
      throw ruleError(
        BUSINESS_RULES.CREDIT_AUTO_DEBIT_INVALID,
        "An auto-debit agreement is already set up; cancel it first",
      );
    }
    throw error;
  }
  await openAgreement(body.id, reference, customer.phone ?? customer.code);
  const row = await repository.findMandate(db, body.id);
  if (!row) throw notFound("Auto-debit agreement");
  return { mandate: ownDto(row.mandate, undefined), created: true };
}

async function openAgreement(id: string, reference: string, payerReference: string) {
  const agreements = gatewayOf("bkash")?.agreements;
  try {
    if (!agreements) throw new GatewayUnavailableError("bKash", "takes no agreements here");
    const opened = await agreements.createAgreement({
      reference,
      returnUrl: agreementReturnUrl(reference),
      payerReference,
    });
    await db.transaction((tx) =>
      repository.updateMandate(tx, id, {
        providerPaymentId: opened.providerPaymentId,
        redirectUrl: opened.redirectUrl,
      }),
    );
  } catch (error) {
    if (!(error instanceof GatewayUnavailableError)) throw error;
    logger.warn({ mandateId: id, reason: error.message }, "auto-debit agreement not opened");
    await db.transaction((tx) =>
      repository.updateMandate(tx, id, { status: "failed", failureReason: error.message }),
    );
    throw ruleError(
      BUSINESS_RULES.CREDIT_AUTO_DEBIT_INVALID,
      "bKash is not answering; try again later",
    );
  }
}

/**
 * PUBLIC: the customer comes back from bKash. bKash itself is asked (execute) before the agreement
 * is active. Returns where to send the customer.
 */
export async function handleAgreementReturn(
  params: Readonly<Record<string, string>>,
): Promise<string> {
  const reference = (params.ref ?? "").toUpperCase();
  const found = reference ? await repository.findByReference(db, reference) : undefined;
  if (!found) throw notFound("Auto-debit agreement");
  const agreements = gatewayOf("bkash")?.agreements;
  if (found.status !== "pending" || !agreements) return agreementResultUrl(found.reference);
  const answer = await agreements.completeAgreement({
    reference: found.reference,
    providerPaymentId: found.providerPaymentId,
    params,
  });
  if (answer.status === "pending") return agreementResultUrl(found.reference);
  const context = systemContext(`auto-debit:${found.id}`);
  await db.transaction(async (tx) => {
    const row = await repository.lockMandate(tx, found.id);
    if (row?.status !== "pending") return;
    if (answer.status === "active") {
      await repository.updateMandate(tx, row.id, {
        status: "active",
        agreementId: answer.agreementId,
        payerMasked: answer.payer ? maskPhone(answer.payer) : null,
        activatedAt: new Date(),
        raw: answer.raw,
      });
    } else {
      await repository.updateMandate(tx, row.id, {
        status: "failed",
        failureReason: answer.reason,
        raw: answer.raw,
      });
    }
    await audit.record(tx, context, {
      action: answer.status === "active" ? "credit_mandate.activated" : "credit_mandate.failed",
      entityType: OWNER,
      entityId: row.id,
      branchId: row.branchId,
    });
  });
  return agreementResultUrl(found.reference);
}

/** PUBLIC: the set-up's result by its random reference (no name or number). */
export async function resultOf(reference: string): Promise<OwnCreditMandateDto> {
  const row = await repository.findByReference(db, reference.toUpperCase());
  if (!row) throw notFound("Auto-debit agreement");
  return { ...ownDto(row, undefined), payer: null };
}

/** Cancels here first (charging stops at once), then at bKash; a bKash failure is logged. */
async function cancel(
  context: RequestContext,
  id: string,
  reason: string | null,
  check: (row: MandateRow) => void,
): Promise<MandateRow> {
  const cancelled = await db.transaction(async (tx) => {
    const row = await repository.lockMandate(tx, id);
    if (!row) throw notFound("Auto-debit agreement");
    check(row);
    if (row.status !== "pending" && row.status !== "active") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This agreement is not running", {
        status: row.status,
      });
    }
    await repository.updateMandate(tx, id, {
      status: "cancelled",
      cancelledAt: new Date(),
      cancelledBy: context.actor?.id ?? null,
      cancelReason: reason,
    });
    await audit.record(tx, context, {
      action: "credit_mandate.cancelled",
      entityType: OWNER,
      entityId: id,
      branchId: row.branchId,
      ...(reason ? { reason } : {}),
    });
    return row;
  });
  const agreements = gatewayOf("bkash")?.agreements;
  if (cancelled.agreementId && agreements) {
    try {
      await agreements.cancelAgreement(cancelled.agreementId);
    } catch (error) {
      if (!(error instanceof GatewayUnavailableError)) throw error;
      logger.warn({ mandateId: id, reason: error.message }, "agreement not cancelled at bKash");
    }
  }
  const row = await repository.findMandate(db, id);
  if (!row) throw notFound("Auto-debit agreement");
  return row.mandate;
}

/** PUBLIC: set up from the statement link (the link is the credential). */
export async function createFromStatement(
  token: string,
  body: z.output<typeof createCreditMandateBodySchema>,
  requestId: string,
): Promise<{ mandate: OwnCreditMandateDto; created: boolean }> {
  const customerId = await customerOfStatementLink(token);
  return createMandate(systemContext(requestId), customerId, "statement_link", body);
}

export async function cancelFromStatement(
  token: string,
  id: string,
  reason: string | null,
  requestId: string,
): Promise<OwnCreditMandateDto> {
  const customerId = await customerOfStatementLink(token);
  return cancelOwn(systemContext(requestId), customerId, id, reason);
}

/** The customer cancels their own agreement (app or statement link). */
export async function cancelOwn(
  context: RequestContext,
  customerId: string,
  id: string,
  reason: string | null,
): Promise<OwnCreditMandateDto> {
  const row = await cancel(context, id, reason, (mandate) => {
    if (mandate.customerId !== customerId) throw notFound("Auto-debit agreement");
  });
  return ownDto(row, undefined);
}

export async function cancelByStaff(
  context: AuthedContext,
  id: string,
  reason: string | null,
): Promise<CreditMandateDto> {
  await cancel(context, id, reason, (mandate) => assertBranchInScope(context, mandate.branchId));
  return get(context, id);
}

export async function get(context: AuthedContext, id: string): Promise<CreditMandateDto> {
  const row = await repository.findMandate(db, id);
  if (!row) throw notFound("Auto-debit agreement");
  assertBranchInScope(context, row.mandate.branchId);
  return staffDto(row);
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof creditMandateListQuerySchema>,
): Promise<{ rows: CreditMandateDto[]; total: number }> {
  const scope = listBranchScope(context, undefined);
  const where: SQL | undefined = and(
    scope === "all" ? undefined : inArray(creditMandates.branchId, [...scope]),
    query.status ? eq(creditMandates.status, query.status) : undefined,
    query.customerId ? eq(creditMandates.customerId, query.customerId) : undefined,
  );
  const direction = query.sort.direction === "asc" ? asc : desc;
  const result = await repository.listMandates(
    db,
    where,
    direction(creditMandates.createdAt),
    pageWindow(query),
  );
  return { rows: await Promise.all(result.rows.map(staffDto)), total: result.total };
}

// The job -------------------------------------------------------------------------------------

type Outcome = "charged" | "failed" | "skipped";

/** Counts this month's try under a lock; null when the agreement needs no charge today. */
async function claimTry(
  mandate: MandateRow,
  period: string,
  today: string,
  retries: number,
): Promise<{ amountPaisa: number; agreementId: string } | null> {
  return db.transaction(async (tx) => {
    const row = await repository.lockMandate(tx, mandate.id);
    if (row?.status !== "active" || !row.agreementId || row.chargedInPeriod === period) return null;
    const attempts = row.chargePeriod === period ? row.chargeAttempts : 0;
    const last = (await repository.lastCharges(tx, [row.id])).get(row.id);
    const triedToday = last !== undefined && businessDateOf(last.createdAt) === today;
    if (attempts > retries || triedToday) return null;
    const owed = (await ledgerRepository.lockAccount(tx, row.customerId))?.balancePaisa ?? 0;
    const due = await repository.dueBy(tx, row.customerId, today);
    const amountPaisa = Math.min(due, owed, row.maxPerChargePaisa);
    if (amountPaisa <= 0) return null;
    await repository.updateMandate(tx, row.id, {
      chargePeriod: period,
      chargeAttempts: attempts + 1,
    });
    return { amountPaisa, agreementId: row.agreementId };
  });
}

async function chargeOne(mandate: MandateRow, now: Date, retries: number): Promise<Outcome> {
  const today = businessDateOf(now);
  const period = today.slice(0, YEAR_MONTH_LENGTH);
  const claimed = await claimTry(mandate, period, today, retries);
  if (!claimed) return "skipped";
  const customer = await customerFacts(db, mandate.customerId);
  const charge = await chargeUnderAgreement(
    {
      id: newId(),
      customerId: mandate.customerId,
      branchId: mandate.branchId,
      provider: mandate.provider,
      amountPaisa: claimed.amountPaisa,
      customer: { name: customer?.name ?? "", phone: customer?.phone ?? "" },
      description: customer?.code ?? mandate.reference,
      mandateId: mandate.id,
      agreementId: claimed.agreementId,
    },
    now,
  );
  if (charge.status !== "paid" && charge.status !== "partially_refunded") return "failed";
  await db.transaction((tx) =>
    repository.updateMandate(tx, mandate.id, { chargedInPeriod: period }),
  );
  return "charged";
}

/** Daily: every active agreement whose day has come is charged what has fallen due. */
export async function chargeDue(now = new Date()): Promise<CreditAutoDebitRunDto> {
  const today = businessDateOf(now);
  const [mandates, retries] = await Promise.all([
    repository.dueMandates(db, Number(today.slice(DAY_START))),
    getSetting("credit.autoDebitRetries"),
  ]);
  const empty: CreditAutoDebitRunDto = { charged: 0, failed: 0, skipped: 0 };
  return mandates.reduce(async (previous, mandate) => {
    const counts = await previous;
    const outcome = await chargeOne(mandate, now, retries);
    return { ...counts, [outcome]: counts[outcome] + 1 };
  }, Promise.resolve(empty));
}
