/**
 * Supplier trade terms, rebates, claims and debit notes (SRM-03, 04, 05; D-135).
 *
 * - Terms record what was agreed; volume rebates and listing / display / promotional fees accrue
 *   per calendar period: Dr rebates receivable, Cr supplier income (company level).
 * - A debit note lowers what is owed to the supplier: supplier ledger debit, and
 *   Dr accounts payable, Cr rebates receivable (settling an accrual) or supplier income (an
 *   accepted claim, or an allowance agreed outside a claim). Posted debit notes are immutable.
 * - Claims are raised by a branch, accepted (possibly for less) or rejected by the supplier, and
 *   settled with a debit note for the accepted amount.
 */
import {
  proRata,
  ACCRUED_TERM_TYPES,
  BUSINESS_RULES,
  CONFLICT_REASONS,
  businessDateOf,
  calendarPeriodOf,
  formatBDT,
  paisa,
  supplierTermConfigSchemas,
  volumeRebatePaisa,
  type AccrualRunDto,
  type DebitNoteDto,
  type RebateAccrualDto,
  type SupplierClaimDto,
  type SupplierClaimType,
  type SupplierTermDto,
  type SupplierTermType,
  type TermPeriod,
  type acceptClaimBodySchema,
  type accrueRebatesBodySchema,
  type createDebitNoteBodySchema,
  type createSupplierClaimBodySchema,
  type createSupplierTermBodySchema,
  type debitNoteListQuerySchema,
  type rebateListQuerySchema,
  type supplierClaimListQuerySchema,
  type supplierTermListQuerySchema,
  type updateSupplierTermBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext, RequestContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as vat from "../vat/vat.service";
import * as audit from "../audit/audit.service";
import { idTaken, invalidState } from "../inventory/doc-support";
import {
  assertBranchInScope,
  branchRefs,
  isBranchVisible,
  resolveBranchId,
} from "../inventory/scope";
import { issueNumber } from "../org/number-series.service";
import { supplierRefs, userRefs } from "../purchasing/common";
import * as supplierLedger from "../suppliers/supplier-ledger.service";
import { requireActiveSupplier } from "../suppliers/suppliers.service";
import * as funderClaims from "../promotions/funder-claims.service";
import * as repository from "./trade.repository";
import type { AccrualRow, ClaimRow, DebitNoteRow, TermRow } from "./trade.repository";

/** D-159 (Q-SRM1): where an accrued term's value is credited. */
function accrualAccount(type: SupplierTermType): "purchase_rebates" | "supplier_income" {
  return type === "volume_rebate" || type === "promo_fund" ? "purchase_rebates" : "supplier_income";
}

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

const accrues = (type: SupplierTermType) =>
  (ACCRUED_TERM_TYPES as readonly SupplierTermType[]).includes(type);

// ---------------------------------------------------------------------------------------------
// Terms (SRM-03)

async function termDtos(database: DbOrTx, rows: readonly TermRow[]): Promise<SupplierTermDto[]> {
  const suppliers = await supplierRefs(
    database,
    rows.map((row) => row.supplierId),
  );
  return rows.map((row) => {
    const supplier = suppliers.get(row.supplierId);
    if (!supplier) throw notFound("Supplier");
    return {
      id: row.id,
      supplier,
      type: row.type,
      name: row.name,
      config: row.config,
      validFrom: row.validFrom,
      validTo: row.validTo,
      isActive: row.isActive,
      accrues: accrues(row.type),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  });
}

async function termDto(row: TermRow): Promise<SupplierTermDto> {
  const [dto] = await termDtos(db, [row]);
  if (!dto) throw notFound("Trade term");
  return dto;
}

export async function listTerms(query: z.output<typeof supplierTermListQuerySchema>) {
  return termDtos(db, await repository.listTerms(db, query));
}

export async function createTerm(
  context: AuthedContext,
  body: z.output<typeof createSupplierTermBodySchema>,
): Promise<{ term: SupplierTermDto; created: boolean }> {
  const existing = await repository.findTerm(db, body.id);
  if (existing) {
    if (existing.supplierId !== body.supplierId || existing.type !== body.type) throw idTaken();
    return { term: await termDto(existing), created: false };
  }
  await requireActiveSupplier(db, body.supplierId);
  const config = supplierTermConfigSchemas[body.type].parse(body.config) as Record<string, unknown>;
  const row = await db.transaction(async (tx) => {
    const term = await repository.insertTerm(tx, {
      id: body.id,
      supplierId: body.supplierId,
      type: body.type,
      name: body.name,
      config,
      validFrom: body.validFrom,
      validTo: body.validTo,
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "supplier_term.created",
      entityType: "supplier_term",
      entityId: term.id,
      branchId: null,
      after: {
        supplierId: term.supplierId,
        type: term.type,
        name: term.name,
        config,
        validFrom: term.validFrom,
        validTo: term.validTo,
      },
    });
    return term;
  });
  return { term: await termDto(row), created: true };
}

export async function updateTerm(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateSupplierTermBodySchema>,
): Promise<SupplierTermDto> {
  const current = await repository.findTerm(db, id);
  if (!current) throw notFound("Trade term");
  if (body.ifUnmodifiedSince && current.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)) {
    throw conflictError(
      CONFLICT_REASONS.STALE,
      "Someone else changed this term. Reload and try again.",
    );
  }
  let config: Record<string, unknown> | undefined;
  if (body.config) {
    const parsed = supplierTermConfigSchemas[current.type].safeParse(body.config);
    if (!parsed.success) {
      throw new AppError(
        "VALIDATION_FAILED",
        "Check the highlighted fields",
        parsed.error.issues.map((issue) => ({
          path: ["config", ...issue.path].join("."),
          message: issue.message,
        })),
      );
    }
    config = parsed.data as Record<string, unknown>;
  }
  if (body.validTo && body.validTo < current.validFrom)
    throw invalid("validTo", "Ends before it starts");
  const row = await db.transaction(async (tx) => {
    const updated = await repository.updateTerm(tx, id, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(config !== undefined ? { config } : {}),
      ...(body.validTo !== undefined ? { validTo: body.validTo } : {}),
      ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "supplier_term.updated",
      entityType: "supplier_term",
      entityId: id,
      branchId: null,
      before: {
        name: current.name,
        config: current.config,
        validTo: current.validTo,
        isActive: current.isActive,
      },
      after: {
        name: updated.name,
        config: updated.config,
        validTo: updated.validTo,
        isActive: updated.isActive,
      },
    });
    return updated;
  });
  return termDto(row);
}

// ---------------------------------------------------------------------------------------------
// Accruals (SRM-04)

async function accrualDtos(
  database: DbOrTx,
  rows: readonly AccrualRow[],
): Promise<RebateAccrualDto[]> {
  const [suppliers, terms] = await Promise.all([
    supplierRefs(
      database,
      rows.map((row) => row.supplierId),
    ),
    repository.termsByIds(
      database,
      rows.map((row) => row.termId),
    ),
  ]);
  return rows.map((row) => {
    const supplier = suppliers.get(row.supplierId);
    const term = terms.get(row.termId);
    if (!supplier || !term) throw notFound("Rebate");
    return {
      id: row.id,
      supplier,
      term: { id: term.id, name: term.name, type: term.type },
      periodFrom: row.periodFrom,
      periodTo: row.periodTo,
      basisPaisa: row.basisPaisa,
      amountPaisa: row.amountPaisa,
      settledPaisa: row.settledPaisa,
      outstandingPaisa: row.amountPaisa - row.settledPaisa,
      journalEntryId: row.journalEntryId,
      createdAt: row.createdAt.toISOString(),
    };
  });
}

export async function listAccruals(query: z.output<typeof rebateListQuerySchema>) {
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listAccruals(db, filters, { page, pageSize, sort });
  return { rows: await accrualDtos(db, result.rows), total: result.total };
}

interface Earned {
  basisPaisa: number;
  amountPaisa: number;
}

/** What one term earned over a calendar period, or null when it does not accrue for it. */
async function earned(
  database: DbOrTx,
  term: TermRow,
  period: { from: string; to: string; kind: TermPeriod },
): Promise<Earned | null> {
  if (term.type === "volume_rebate") {
    const config = supplierTermConfigSchemas.volume_rebate.parse(term.config);
    if (config.period !== period.kind) return null;
    // Purchases inside both the period and the term's validity.
    const from = term.validFrom > period.from ? term.validFrom : period.from;
    const to = term.validTo !== null && term.validTo < period.to ? term.validTo : period.to;
    const basisPaisa = Math.max(
      await repository.netPurchases(database, term.supplierId, from, to),
      0,
    );
    return { basisPaisa, amountPaisa: volumeRebatePaisa(basisPaisa, config.slabs) };
  }
  const fee = supplierTermConfigSchemas.listing_fee.parse(term.config);
  if (fee.period === "once") {
    // A one-off fee accrues in the month its term starts.
    if (period.kind !== "month" || term.validFrom < period.from || term.validFrom > period.to)
      return null;
    if (await repository.accrualExists(database, term.id, null)) return null;
    return { basisPaisa: 0, amountPaisa: fee.amountPaisa };
  }
  if (fee.period !== period.kind) return null;
  return { basisPaisa: 0, amountPaisa: fee.amountPaisa };
}

/**
 * Accrues every active accruing term for one calendar period (SRM-04). A term already accrued
 * for the period, or that earned nothing, is skipped.
 */
export async function accrue(
  context: RequestContext,
  body: z.output<typeof accrueRebatesBodySchema>,
): Promise<AccrualRunDto> {
  const kind = calendarPeriodOf(body.periodFrom, body.periodTo);
  if (!kind) {
    throw ruleError(
      BUSINESS_RULES.NOT_CALENDAR_PERIOD,
      "Accrue a whole calendar month, quarter or year",
      { periodFrom: body.periodFrom, periodTo: body.periodTo },
    );
  }
  const period = { from: body.periodFrom, to: body.periodTo, kind };
  const terms = await repository.termsOverlapping(db, {
    from: period.from,
    to: period.to,
    types: ACCRUED_TERM_TYPES,
    supplierId: body.supplierId,
  });
  const created: AccrualRow[] = [];
  let skipped = 0;
  for (const term of terms) {
    const row = await db.transaction(async (tx) => {
      if (await repository.accrualExists(tx, term.id, period)) return null;
      const result = await earned(tx, term, period);
      if (!result || result.amountPaisa <= 0) return null;
      const id = newId();
      const journalEntryId = await posting.post(tx, context, {
        sourceType: "rebate_accrual",
        sourceId: id,
        businessDate: period.to,
        branchId: null,
        memo: `${term.name}: ${period.from} to ${period.to}`,
        lines: [
          { account: "rebates_receivable", debitPaisa: result.amountPaisa },
          // D-159 (Q-SRM1): purchase-volume rebates and promotion funding lower the cost of what
          // was bought; listing and display fees pay for a service the shop gives (income).
          { account: accrualAccount(term.type), creditPaisa: result.amountPaisa },
        ],
      });
      const accrual = await repository.insertAccrual(tx, {
        id,
        supplierId: term.supplierId,
        termId: term.id,
        periodFrom: period.from,
        periodTo: period.to,
        basisPaisa: result.basisPaisa,
        amountPaisa: result.amountPaisa,
        journalEntryId,
      });
      await audit.record(tx, context, {
        action: "rebate.accrued",
        entityType: "rebate_accrual",
        entityId: id,
        branchId: null,
        after: {
          termId: term.id,
          type: term.type,
          periodFrom: period.from,
          periodTo: period.to,
          basisPaisa: result.basisPaisa,
          amountPaisa: result.amountPaisa,
        },
      });
      return accrual;
    });
    if (row) created.push(row);
    else skipped += 1;
  }
  return { accrued: await accrualDtos(db, created), skipped };
}

/** The calendar periods that ended yesterday (job `rebate-accruals`, run on the 1st). */
export function periodsEndedBefore(today: string): { from: string; to: string }[] {
  const [year, month] = today.split("-").map(Number) as [number, number];
  const lastMonth = month === 1 ? 12 : month - 1;
  const lastYear = month === 1 ? year - 1 : year;
  const pad = (value: number) => String(value).padStart(2, "0");
  const endOf = (y: number, m: number) =>
    `${y}-${pad(m)}-${pad(new Date(Date.UTC(y, m, 0)).getUTCDate())}`;
  const periods = [{ from: `${lastYear}-${pad(lastMonth)}-01`, to: endOf(lastYear, lastMonth) }];
  if (lastMonth % 3 === 0)
    periods.push({ from: `${lastYear}-${pad(lastMonth - 2)}-01`, to: endOf(lastYear, lastMonth) });
  if (lastMonth === 12) periods.push({ from: `${lastYear}-01-01`, to: endOf(lastYear, 12) });
  return periods;
}

export async function accrueDue(
  context: RequestContext,
): Promise<{ accrued: number; skipped: number }> {
  let accrued = 0;
  let skipped = 0;
  for (const period of periodsEndedBefore(businessDateOf(new Date()))) {
    const run = await accrue(context, { periodFrom: period.from, periodTo: period.to });
    accrued += run.accrued.length;
    skipped += run.skipped;
  }
  return { accrued, skipped };
}

// ---------------------------------------------------------------------------------------------
// Debit notes

async function debitNoteDtos(
  database: DbOrTx,
  rows: readonly DebitNoteRow[],
): Promise<DebitNoteDto[]> {
  const [suppliers, branchMap, user, claims] = await Promise.all([
    supplierRefs(
      database,
      rows.map((row) => row.supplierId),
    ),
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    userRefs(
      database,
      rows.map((row) => row.createdBy),
    ),
    repository.claimNumbers(
      database,
      rows.map((row) => row.claimId),
    ),
  ]);
  return rows.map((row) => {
    const supplier = suppliers.get(row.supplierId);
    const branch = branchMap.get(row.branchId);
    const createdBy = user(row.createdBy);
    if (!supplier || !branch || !createdBy) throw notFound("Debit note");
    return {
      id: row.id,
      number: row.number,
      supplier,
      branch,
      reason: row.reason,
      amountPaisa: row.amountPaisa,
      claim: row.claimId ? { id: row.claimId, number: claims.get(row.claimId) ?? "" } : null,
      rebateAccrualId: row.rebateAccrualId,
      businessDate: row.businessDate,
      journalEntryId: row.journalEntryId,
      createdAt: row.createdAt.toISOString(),
      createdBy,
    };
  });
}

/**
 * Posts a debit note inside the caller's transaction: number, journal entry, supplier ledger
 * debit, the note and its audit row.
 */
async function postDebitNote(
  tx: Tx,
  context: AuthedContext,
  input: {
    id: string;
    supplierId: string;
    branchId: string;
    amountPaisa: number;
    reason: string;
    claimId?: string | null;
    rebateAccrualId?: string | null;
    credit: "supplier_income" | "rebates_receivable" | "purchase_rebates" | "funder_receivable";
    /** Input VAT given back with a price allowance on a VAT-invoiced purchase (Mushak-6.8). */
    vatPaisa?: number;
  },
): Promise<DebitNoteRow> {
  const businessDate = businessDateOf(new Date());
  const number = await issueNumber(tx, {
    branchId: input.branchId,
    docType: "debit_note",
    businessDate,
  });
  const journalEntryId = await posting.post(tx, context, {
    sourceType: "debit_note",
    sourceId: input.id,
    businessDate,
    branchId: input.branchId,
    memo: `Debit note ${number}: ${input.reason}`.slice(0, 500),
    lines: [
      { account: "accounts_payable", debitPaisa: input.amountPaisa },
      {
        account: input.credit,
        creditPaisa: input.amountPaisa - (input.vatPaisa ?? 0),
        branchId: input.credit === "rebates_receivable" ? null : input.branchId,
      },
      ...((input.vatPaisa ?? 0) > 0
        ? [{ account: "input_vat" as const, creditPaisa: input.vatPaisa ?? 0 }]
        : []),
    ],
  });
  await supplierLedger.post(tx, context, {
    supplierId: input.supplierId,
    branchId: input.branchId,
    businessDate,
    type: "debit_note",
    refType: "debit_note",
    refId: input.id,
    debitPaisa: paisa(input.amountPaisa),
    note: `Debit note ${number}`,
  });
  const note = await repository.insertDebitNote(tx, {
    id: input.id,
    number,
    supplierId: input.supplierId,
    branchId: input.branchId,
    reason: input.reason,
    amountPaisa: input.amountPaisa,
    claimId: input.claimId ?? null,
    rebateAccrualId: input.rebateAccrualId ?? null,
    businessDate,
    journalEntryId,
    createdBy: context.actor.id,
  });
  await audit.record(tx, context, {
    action: "debit_note.posted",
    entityType: "debit_note",
    entityId: input.id,
    branchId: input.branchId,
    after: {
      number,
      supplierId: input.supplierId,
      amountPaisa: input.amountPaisa,
      claimId: input.claimId ?? null,
      rebateAccrualId: input.rebateAccrualId ?? null,
      credit: input.credit,
    },
    reason: input.reason,
  });
  return note;
}

async function debitNoteDto(row: DebitNoteRow) {
  const [dto] = await debitNoteDtos(db, [row]);
  if (!dto) throw notFound("Debit note");
  return dto;
}

export async function listDebitNotes(
  context: AuthedContext,
  query: z.output<typeof debitNoteListQuerySchema>,
) {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listDebitNotes(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: await debitNoteDtos(db, result.rows), total: result.total };
}

export async function getDebitNote(context: AuthedContext, id: string) {
  const row = await repository.findDebitNote(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Debit note");
  return debitNoteDto(row);
}

/** An allowance agreed outside a claim or rebate (price difference, etc.). Idempotent on `id`. */
export async function createDebitNote(
  context: AuthedContext,
  body: z.output<typeof createDebitNoteBodySchema>,
): Promise<{ debitNote: DebitNoteDto; created: boolean }> {
  const existing = await repository.findDebitNote(db, body.id);
  if (existing) {
    if (!isBranchVisible(context, existing.branchId)) throw idTaken();
    return { debitNote: await debitNoteDto(existing), created: false };
  }
  const branchId = resolveBranchId(context);
  await requireActiveSupplier(db, body.supplierId);
  const row = await db.transaction((tx) =>
    postDebitNote(tx, context, { ...body, branchId, credit: "purchase_rebates" }),
  );
  return { debitNote: await debitNoteDto(row), created: true };
}

/** Settles (part of) a rebate accrual with a debit note from the acting branch. */
export async function settleRebate(
  context: AuthedContext,
  accrualId: string,
  body: { id: string; amountPaisa?: number | undefined; note: string | null },
): Promise<{ accrual: RebateAccrualDto; debitNote: DebitNoteDto }> {
  const branchId = resolveBranchId(context);
  const existing = await repository.findDebitNote(db, body.id);
  const note =
    existing ??
    (await db.transaction(async (tx) => {
      const accrual = await repository.lockAccrual(tx, accrualId);
      if (!accrual) throw notFound("Rebate");
      const outstanding = accrual.amountPaisa - accrual.settledPaisa;
      const amount = body.amountPaisa ?? outstanding;
      if (amount <= 0 || amount > outstanding) {
        throw ruleError(
          BUSINESS_RULES.OVER_SETTLED,
          `Only ${formatBDT(paisa(Math.max(outstanding, 0)))} is outstanding on this rebate`,
          { outstandingPaisa: outstanding },
        );
      }
      const terms = await repository.termsByIds(tx, [accrual.termId]);
      const written = await postDebitNote(tx, context, {
        id: body.id,
        supplierId: accrual.supplierId,
        branchId,
        amountPaisa: amount,
        reason: `${terms.get(accrual.termId)?.name ?? "Rebate"} ${accrual.periodFrom} to ${accrual.periodTo}${body.note ? ` — ${body.note}` : ""}`,
        rebateAccrualId: accrual.id,
        credit: "rebates_receivable",
      });
      await repository.updateAccrual(tx, accrual.id, {
        settledPaisa: accrual.settledPaisa + amount,
      });
      await audit.record(tx, context, {
        action: "rebate.settled",
        entityType: "rebate_accrual",
        entityId: accrual.id,
        branchId,
        before: { settledPaisa: accrual.settledPaisa },
        after: { settledPaisa: accrual.settledPaisa + amount, debitNoteId: written.id },
      });
      return written;
    }));
  if (note.rebateAccrualId !== accrualId) throw idTaken();
  const accrual = await repository.findAccrual(db, accrualId);
  if (!accrual) throw notFound("Rebate");
  const [dto] = await accrualDtos(db, [accrual]);
  if (!dto) throw notFound("Rebate");
  return { accrual: dto, debitNote: await debitNoteDto(note) };
}

// ---------------------------------------------------------------------------------------------
// Claims (SRM-05)

async function claimDtos(database: DbOrTx, rows: readonly ClaimRow[]): Promise<SupplierClaimDto[]> {
  const [suppliers, branchMap, user, notes] = await Promise.all([
    supplierRefs(
      database,
      rows.map((row) => row.supplierId),
    ),
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    userRefs(
      database,
      rows.flatMap((row) => [row.raisedBy, row.decidedBy, row.settledBy]),
    ),
    repository.debitNotesOfClaims(
      database,
      rows.map((row) => row.id),
    ),
  ]);
  return rows.map((row) => {
    const supplier = suppliers.get(row.supplierId);
    const branch = branchMap.get(row.branchId);
    const raisedBy = user(row.raisedBy);
    if (!supplier || !branch || !raisedBy) throw notFound("Claim");
    const note = notes.get(row.id);
    return {
      id: row.id,
      number: row.number,
      supplier,
      branch,
      type: row.type,
      refType: row.refType,
      refId: row.refId,
      amountPaisa: row.amountPaisa,
      acceptedPaisa: row.acceptedPaisa,
      status: row.status,
      description: row.description,
      raisedAt: row.raisedAt.toISOString(),
      raisedBy,
      decidedAt: row.decidedAt?.toISOString() ?? null,
      decidedBy: user(row.decidedBy),
      settledAt: row.settledAt?.toISOString() ?? null,
      settledBy: user(row.settledBy),
      debitNote: note ? { id: note.id, number: note.number } : null,
    };
  });
}

async function claimDto(id: string) {
  const row = await repository.findClaim(db, id);
  if (!row) throw notFound("Claim");
  const [dto] = await claimDtos(db, [row]);
  if (!dto) throw notFound("Claim");
  return dto;
}

export async function listClaims(
  context: AuthedContext,
  query: z.output<typeof supplierClaimListQuerySchema>,
) {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listClaims(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: await claimDtos(db, result.rows), total: result.total };
}

export async function getClaim(context: AuthedContext, id: string) {
  const row = await repository.findClaim(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Claim");
  return claimDto(id);
}

export async function raiseClaim(
  context: AuthedContext,
  body: z.output<typeof createSupplierClaimBodySchema>,
): Promise<{ claim: SupplierClaimDto; created: boolean }> {
  const existing = await repository.findClaim(db, body.id);
  if (existing) {
    if (!isBranchVisible(context, existing.branchId)) throw idTaken();
    return { claim: await claimDto(body.id), created: false };
  }
  if ((body.refType === null) !== (body.refId === null)) {
    throw invalid("refId", "Give both the document type and the document, or neither");
  }
  const branchId = resolveBranchId(context);
  await requireActiveSupplier(db, body.supplierId);
  await db.transaction(async (tx) => {
    const number = await issueNumber(tx, {
      branchId,
      docType: "supplier_claim",
      businessDate: businessDateOf(new Date()),
    });
    await repository.insertClaim(tx, {
      id: body.id,
      number,
      supplierId: body.supplierId,
      branchId,
      type: body.type,
      refType: body.refType,
      refId: body.refId,
      amountPaisa: body.amountPaisa,
      description: body.description,
      raisedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "claim.raised",
      entityType: "supplier_claim",
      entityId: body.id,
      branchId,
      after: {
        number,
        type: body.type,
        amountPaisa: body.amountPaisa,
        refType: body.refType,
        refId: body.refId,
      },
    });
  });
  return { claim: await claimDto(body.id), created: true };
}

async function lockClaimInScope(tx: Tx, context: AuthedContext, id: string) {
  const row = await repository.lockClaim(tx, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Claim");
  assertBranchInScope(context, row.branchId);
  return row;
}

/**
 * Records the supplier's answer: accepted (perhaps for less) or rejected — keyed in by staff, or
 * given by the supplier in the portal (`supplierId`: then only its own claims).
 */
export async function decideClaim(
  context: AuthedContext,
  id: string,
  decision: { accept: z.output<typeof acceptClaimBodySchema> } | { reject: string },
  supplierId?: string,
): Promise<SupplierClaimDto | null> {
  await db.transaction(async (tx) => {
    const row =
      supplierId === undefined
        ? await lockClaimInScope(tx, context, id)
        : await repository.lockClaim(tx, id);
    if (!row || (supplierId !== undefined && row.supplierId !== supplierId)) {
      throw notFound("Claim");
    }
    if (row.status !== "raised")
      throw invalidState("Only an open claim can be decided", row.status);
    if ("accept" in decision && decision.accept.acceptedPaisa > row.amountPaisa) {
      throw invalid("acceptedPaisa", "More than was claimed");
    }
    const accepted = "accept" in decision;
    await repository.updateClaim(tx, id, {
      status: accepted ? "accepted" : "rejected",
      acceptedPaisa: accepted ? decision.accept.acceptedPaisa : null,
      decidedAt: new Date(),
      decidedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: accepted ? "claim.accepted" : "claim.rejected",
      entityType: "supplier_claim",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: {
        status: accepted ? "accepted" : "rejected",
        acceptedPaisa: accepted ? decision.accept.acceptedPaisa : null,
      },
      reason: accepted ? decision.accept.note : decision.reject,
    });
    // PRC-19 (D-192): a rejected bill-back writes the funder's share off.
    if (!accepted && row.type === "promotion_funding") {
      await funderClaims.onBillBackDecided(tx, context, id, {
        receivedPaisa: 0,
        reason: `Rejected by the supplier: ${decision.reject}`,
      });
    }
  });
  return supplierId === undefined ? claimDto(id) : null;
}

/** What a settled claim's debit note credits: the cost, the funder receivable, or income. */
function settlementCredit(
  type: SupplierClaimType,
): "purchase_rebates" | "funder_receivable" | "supplier_income" {
  const credits: Partial<Record<SupplierClaimType, "purchase_rebates" | "funder_receivable">> = {
    price_difference: "purchase_rebates",
    promotion_funding: "funder_receivable",
  };
  return credits[type] ?? "supplier_income";
}

/** Settles an accepted claim with a debit note for the accepted amount. */
export async function settleClaim(
  context: AuthedContext,
  id: string,
  debitNoteId: string,
): Promise<SupplierClaimDto> {
  let noteVatPaisa = 0;
  await db.transaction(async (tx) => {
    const row = await lockClaimInScope(tx, context, id);
    if (row.status === "settled") return;
    if (row.status !== "accepted" || row.acceptedPaisa === null) {
      throw invalidState("Only an accepted claim can be settled", row.status);
    }
    // D-159 (Q-SRM1): a price difference lowers the purchase cost; on a VAT-invoiced receipt
    // whose input VAT was claimed, its VAT share goes back too (Mushak-6.8 debit note).
    const priceDifference = row.type === "price_difference";
    let vatPaisa = 0;
    if (priceDifference && row.refType === "goods_receipt" && row.refId) {
      const receipt = await repository.receiptInputVat(tx, row.refId);
      if (receipt && receipt.inputVatPaisa > 0 && receipt.totalPaisa > 0) {
        vatPaisa = Math.min(
          proRata(receipt.inputVatPaisa, row.acceptedPaisa, receipt.totalPaisa),
          receipt.inputVatPaisa,
        );
      }
    }
    noteVatPaisa = vatPaisa;
    await postDebitNote(tx, context, {
      id: debitNoteId,
      supplierId: row.supplierId,
      branchId: row.branchId,
      amountPaisa: row.acceptedPaisa,
      vatPaisa,
      reason: `Claim ${row.number} (${row.type.replace("_", " ")}): ${row.description}`.slice(
        0,
        500,
      ),
      claimId: row.id,
      credit: settlementCredit(row.type),
    });
    // PRC-19 (D-192): a bill-back's accepted amount settles the funder receivable; the rest is
    // written off on the funder claim.
    if (row.type === "promotion_funding") {
      await funderClaims.onBillBackDecided(tx, context, id, {
        receivedPaisa: row.acceptedPaisa,
        reason: "Accepted for less by the supplier",
      });
    }
    await repository.updateClaim(tx, id, {
      vatPaisa: vatPaisa > 0 ? vatPaisa : null,
      status: "settled",
      settledAt: new Date(),
      settledBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "claim.settled",
      entityType: "supplier_claim",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: { status: "settled", debitNoteId, amountPaisa: row.acceptedPaisa },
    });
  });
  // The Mushak-6.8 debit note of the VAT given back; if the recipient's details are missing it
  // can be issued later from the VAT notes (the books are already right).
  if (noteVatPaisa > 0) {
    try {
      await vat.createNote(context, {
        id: newId(),
        sourceType: "supplier_claim",
        sourceId: id,
      });
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
    }
  }
  return claimDto(id);
}
