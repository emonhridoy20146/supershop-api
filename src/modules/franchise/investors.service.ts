/**
 * Investor stores (task 7.E19, FRN-01, 02, 04; D-220). Investors fund outlets under dated
 * agreements (one per branch at a time) and earn a share of the store's gross profit; the
 * business owns the stock and runs the store. Store P&L stops at gross margin and is read from
 * the branch's journal. Rent (monthly, by the `investor-rent` job, prorated for part months),
 * electricity and maintenance are charged to the investor: each charge posts Dr investor
 * accounts / Cr charges recovered and an investor-ledger row in one transaction; a charge not
 * yet settled may be cancelled (reversed).
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  addBusinessDays,
  businessDateOf,
  businessDaysBetween,
  divRoundHalfUp,
  investorShareOf,
  paisa,
  subtractPaisa,
  addPaisa,
  type createInvestorBodySchema,
  type createInvestorChargeBodySchema,
  type createInvestorStoreBodySchema,
  type endInvestorStoreBodySchema,
  type InvestorChargeDto,
  type InvestorChargeKind,
  type investorChargeListQuerySchema,
  type InvestorChargeSource,
  type InvestorDto,
  type InvestorLedgerDto,
  type InvestorLedgerKind,
  type investorLedgerQuerySchema,
  type investorListQuerySchema,
  type InvestorStoreDto,
  type investorStoreListQuerySchema,
  type InvestorStorePnlDto,
  type investorStorePnlQuerySchema,
  type StorePnlFiguresDto,
  type updateInvestorBodySchema,
  type updateInvestorStoreBodySchema,
  type voidInvestorChargeBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { conflictError, duplicateError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { likePattern, pageWindow } from "../../lib/pagination";
import { systemContext, type AuthedContext, type RequestContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { assertFresh, fieldError } from "../catalog/common";
import { assertBranchInScope, isBranchVisible } from "../inventory/scope";
import { listBranchScope } from "../purchasing/common";
import { num, shareBp, type SqlRow } from "../reports/report-kit";
import * as repository from "./investors.repository";

const MONTH_LENGTH = 7;
/** Four days after the 28th is always in the next month. */
const SAFE_DAY = 28;
const DAYS_TO_NEXT_MONTH = 4;

export const text = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);
export const iso = (value: unknown): string => new Date(String(value)).toISOString();
export const today = () => businessDateOf(new Date());
const monthOf = (date: string) => date.slice(0, MONTH_LENGTH);
const monthStart = (month: string) => `${month}-01`;
const nextMonthStart = (month: string) =>
  monthStart(monthOf(addBusinessDays(`${month}-${SAFE_DAY}`, DAYS_TO_NEXT_MONTH)));
const monthEnd = (month: string) => addBusinessDays(nextMonthStart(month), -1);
const later = (a: string, b: string) => (a > b ? a : b);
const earlier = (a: string, b: string) => (a < b ? a : b);
const daysIn = (from: string, to: string) => businessDaysBetween(from, to) + 1;

// Investors -----------------------------------------------------------------------------------

export function investorDto(row: SqlRow): InvestorDto {
  return {
    id: String(row.id),
    code: String(row.code),
    name: String(row.name),
    phone: String(row.phone),
    email: text(row.email),
    nationalId: text(row.national_id),
    tin: text(row.tin),
    address: text(row.address),
    bankName: text(row.bank_name),
    bankAccountName: text(row.bank_account_name),
    bankAccountNo: text(row.bank_account_no),
    routingNo: text(row.routing_no),
    note: text(row.note),
    isActive: row.is_active === true,
    activeStores: num(row.active_stores),
    balancePaisa: num(row.balance),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export async function getInvestor(id: string): Promise<InvestorDto> {
  const row = await repository.findInvestor(db, id, today());
  if (!row) throw notFound("Investor");
  return investorDto(row);
}

export async function listInvestors(
  query: z.output<typeof investorListQuerySchema>,
): Promise<{ rows: InvestorDto[]; total: number }> {
  const { rows, total } = await repository.listInvestors(
    db,
    {
      isActive: query.isActive === undefined ? undefined : query.isActive === "true",
      search: query.q ? likePattern(query.q) : undefined,
      today: today(),
    },
    { sort: query.sort, ...pageWindow(query) },
  );
  return { rows: rows.map(investorDto), total };
}

export async function createInvestor(
  context: AuthedContext,
  body: z.output<typeof createInvestorBodySchema>,
): Promise<{ investor: InvestorDto; created: boolean }> {
  if (await repository.findInvestorRow(db, body.id)) {
    return { investor: await getInvestor(body.id), created: false };
  }
  if (await repository.investorByCode(db, body.code)) {
    throw duplicateError("code", "Another investor has this code");
  }
  await db.transaction(async (tx) => {
    await repository.insertInvestor(tx, { ...body, createdBy: context.actor.id });
    await audit.record(tx, context, {
      action: "investor.created",
      entityType: "investor",
      entityId: body.id,
      branchId: null,
      after: { code: body.code, name: body.name, phone: body.phone },
    });
  });
  return { investor: await getInvestor(body.id), created: true };
}

export async function updateInvestor(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateInvestorBodySchema>,
): Promise<InvestorDto> {
  await db.transaction(async (tx) => {
    const row = await repository.lockInvestor(tx, id);
    if (!row) throw notFound("Investor");
    assertFresh(row, body.ifUnmodifiedSince, "investor");
    const changes = Object.fromEntries(
      Object.entries(body).filter(
        ([key, value]) => key !== "ifUnmodifiedSince" && value !== undefined,
      ),
    ) as Partial<repository.InvestorRow>;
    await repository.updateInvestor(tx, id, changes);
    const before = Object.fromEntries(
      Object.keys(changes).map((key) => [key, row[key as keyof repository.InvestorRow]]),
    );
    await audit.record(tx, context, {
      action: "investor.updated",
      entityType: "investor",
      entityId: id,
      branchId: null,
      before,
      after: changes,
    });
  });
  return getInvestor(id);
}

// Store agreements (FRN-01) -------------------------------------------------------------------

export function storeDto(row: SqlRow, day: string): InvestorStoreDto {
  const startsOn = String(row.starts_on);
  const endsOn = text(row.ends_on);
  return {
    id: String(row.id),
    investor: {
      id: String(row.investor_id),
      code: String(row.investor_code),
      name: String(row.investor_name),
    },
    branch: {
      id: String(row.branch_id),
      code: String(row.branch_code),
      name: String(row.branch_name),
    },
    startsOn,
    endsOn,
    current: startsOn <= day && (endsOn === null || endsOn >= day),
    investedPaisa: num(row.invested_paisa),
    profitShareBp: num(row.profit_share_bp),
    monthlyRentPaisa: row.monthly_rent_paisa === null ? null : num(row.monthly_rent_paisa),
    agreementRef: String(row.agreement_ref),
    note: text(row.note),
    fileIds: (row.file_ids as string[] | null) ?? [],
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export async function getStore(context: AuthedContext, id: string): Promise<InvestorStoreDto> {
  const row = await repository.findStore(db, id);
  if (!row || !isBranchVisible(context, String(row.branch_id))) {
    throw notFound("Investor store");
  }
  return storeDto(row, today());
}

export async function listStores(
  context: AuthedContext,
  query: z.output<typeof investorStoreListQuerySchema>,
): Promise<{ rows: InvestorStoreDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const day = today();
  const { rows, total } = await repository.listStores(
    db,
    {
      branchIds: listBranchScope(context, query.branchId),
      investorId: query.investorId,
      branchId: query.branchId,
      current: query.current === undefined ? undefined : query.current === "true",
      today: day,
    },
    { sort: query.sort, ...pageWindow(query) },
  );
  return { rows: rows.map((row) => storeDto(row, day)), total };
}

async function assertNoOverlap(
  tx: Tx,
  input: { branchId: string; startsOn: string; endsOn: string | null; exceptId?: string },
): Promise<void> {
  const clash = await repository.overlapping(tx, input);
  if (clash) {
    throw ruleError(
      BUSINESS_RULES.INVESTOR_STORE_OVERLAP,
      "This branch already has an investor agreement for those dates",
      { agreementId: String(clash.id), startsOn: clash.starts_on, endsOn: clash.ends_on },
    );
  }
}

export async function createStore(
  context: AuthedContext,
  body: z.output<typeof createInvestorStoreBodySchema>,
): Promise<{ store: InvestorStoreDto; created: boolean }> {
  assertBranchInScope(context, body.branchId);
  if (await repository.findStoreRow(db, body.id)) {
    return { store: await getStore(context, body.id), created: false };
  }
  await db.transaction(async (tx) => {
    const investor = await repository.lockInvestor(tx, body.investorId);
    if (!investor) throw notFound("Investor");
    if (!investor.isActive) {
      throw ruleError(BUSINESS_RULES.INVESTOR_INACTIVE, "This investor is deactivated");
    }
    if (!(await repository.lockBranch(tx, body.branchId))) throw notFound("Branch");
    await assertNoOverlap(tx, body);
    await repository.insertStore(tx, { ...body, createdBy: context.actor.id });
    await audit.record(tx, context, {
      action: "investor_store.created",
      entityType: "investor_store",
      entityId: body.id,
      branchId: body.branchId,
      after: {
        investorId: body.investorId,
        startsOn: body.startsOn,
        endsOn: body.endsOn,
        investedPaisa: body.investedPaisa,
        profitShareBp: body.profitShareBp,
        monthlyRentPaisa: body.monthlyRentPaisa,
        agreementRef: body.agreementRef,
      },
    });
  });
  return { store: await getStore(context, body.id), created: true };
}

export async function lockVisibleStore(
  tx: Tx,
  context: AuthedContext,
  id: string,
): Promise<repository.InvestorStoreRow> {
  const row = await repository.lockStore(tx, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Investor store");
  return row;
}

/** Rent and notes may change; the share, capital and dates are the signed agreement's. */
export async function updateStore(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateInvestorStoreBodySchema>,
): Promise<InvestorStoreDto> {
  await db.transaction(async (tx) => {
    const row = await lockVisibleStore(tx, context, id);
    assertFresh(row, body.ifUnmodifiedSince, "investor store");
    const changes = Object.fromEntries(
      Object.entries(body).filter(
        ([key, value]) => key !== "ifUnmodifiedSince" && value !== undefined,
      ),
    ) as Partial<repository.InvestorStoreRow>;
    await repository.updateStore(tx, id, changes);
    await audit.record(tx, context, {
      action: "investor_store.updated",
      entityType: "investor_store",
      entityId: id,
      branchId: row.branchId,
      before: { monthlyRentPaisa: row.monthlyRentPaisa, note: row.note, fileIds: row.fileIds },
      after: changes,
    });
  });
  return getStore(context, id);
}

/** Ends (or brings forward the end of) an agreement; never before its last charge. */
export async function endStore(
  context: AuthedContext,
  id: string,
  body: z.output<typeof endInvestorStoreBodySchema>,
): Promise<InvestorStoreDto> {
  await db.transaction(async (tx) => {
    const row = await lockVisibleStore(tx, context, id);
    if (row.endsOn !== null && row.endsOn < today()) {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This agreement has already ended");
    }
    if (body.endsOn < row.startsOn) {
      throw fieldError("endsOn", "The agreement cannot end before it starts");
    }
    if (row.endsOn !== null && body.endsOn > row.endsOn) {
      throw fieldError("endsOn", "An agreement can be ended earlier, not extended");
    }
    const last = await repository.lastChargeOn(tx, id);
    if (last !== null && last > body.endsOn) {
      throw ruleError(
        BUSINESS_RULES.INVESTOR_CHARGE_OUTSIDE_AGREEMENT,
        `The investor was charged up to ${last}: cancel those charges or end it later`,
        { lastChargeOn: last },
      );
    }
    await repository.updateStore(tx, id, { endsOn: body.endsOn, endNote: body.note });
    await audit.record(tx, context, {
      action: "investor_store.ended",
      entityType: "investor_store",
      entityId: id,
      branchId: row.branchId,
      before: { endsOn: row.endsOn },
      after: { endsOn: body.endsOn, note: body.note },
    });
  });
  return getStore(context, id);
}

// Store P&L to gross margin (FRN-02) ----------------------------------------------------------

export type Totals = Record<string, { debit: number; credit: number }>;

export function figures(
  totals: Totals,
  chargesPaisa: number,
  shareBpRate: number,
): StorePnlFiguresDto {
  const side = (key: string) => totals[key] ?? { debit: 0, credit: 0 };
  const credit = (key: string) => paisa(side(key).credit - side(key).debit);
  const debit = (key: string) => paisa(side(key).debit - side(key).credit);
  const salesPaisa = credit("sales");
  const returnsPaisa = debit("sales_returns");
  const netSalesPaisa = subtractPaisa(salesPaisa, returnsPaisa);
  const costOfSalesPaisa = debit("cogs");
  const rebatesPaisa = credit("purchase_rebates");
  const grossProfitPaisa = addPaisa(subtractPaisa(netSalesPaisa, costOfSalesPaisa), rebatesPaisa);
  return {
    salesPaisa,
    returnsPaisa,
    netSalesPaisa,
    costOfSalesPaisa,
    rebatesPaisa,
    grossProfitPaisa,
    grossMarginBp: shareBp(grossProfitPaisa, netSalesPaisa),
    chargesPaisa,
    investorSharePaisa: investorShareOf(grossProfitPaisa, shareBpRate),
  };
}

function monthsBetween(from: string, to: string): string[] {
  const last = monthOf(to);
  const step = (month: string, acc: string[]): string[] =>
    month > last ? acc : step(monthOf(nextMonthStart(month)), [...acc, month]);
  return step(monthOf(from), []);
}

/** The store's gross margin by month, read from its branch's journal (D-220). */
export async function storePnl(
  context: AuthedContext,
  id: string,
  query: z.output<typeof investorStorePnlQuerySchema>,
): Promise<InvestorStorePnlDto> {
  return storePnlOf(db, await getStore(context, id), query);
}

/** The P&L of a store the caller may see, read through `database` (staff, or the portal's RLS). */
export async function storePnlOf(
  database: DbOrTx,
  store: InvestorStoreDto,
  query: z.output<typeof investorStorePnlQuerySchema>,
): Promise<InvestorStorePnlDto> {
  const from = later(query.from, store.startsOn);
  const to = store.endsOn === null ? query.to : earlier(query.to, store.endsOn);
  if (from > to) {
    throw fieldError("from", "The agreement does not run in those dates");
  }
  const [lines, charges] = await Promise.all([
    repository.pnlLines(database, { branchId: store.branch.id, from, to }),
    repository.chargesByMonth(database, { storeId: store.id, from, to }),
  ]);
  const byMonth = lines.reduce<Record<string, Totals>>((acc, line) => {
    const month = String(line.month);
    const key = String(line.system_key);
    return {
      ...acc,
      [month]: { ...acc[month], [key]: { debit: num(line.debit), credit: num(line.credit) } },
    };
  }, {});
  const chargeOf = (month: string) =>
    num(charges.find((row) => String(row.month) === month)?.amount);
  const months = monthsBetween(from, to).map((month) => ({
    month,
    ...figures(byMonth[month] ?? {}, chargeOf(month), store.profitShareBp),
  }));
  const all = Object.values(byMonth).reduce<Totals>(
    (acc, totals) =>
      Object.entries(totals).reduce<Totals>(
        (inner, [key, value]) => ({
          ...inner,
          [key]: {
            debit: (inner[key]?.debit ?? 0) + value.debit,
            credit: (inner[key]?.credit ?? 0) + value.credit,
          },
        }),
        acc,
      ),
    {},
  );
  const chargesTotal = months.reduce((sum, month) => sum + month.chargesPaisa, 0);
  return { store, from, to, months, totals: figures(all, chargesTotal, store.profitShareBp) };
}

/** A period's journal totals of the gross-margin accounts, by system key. */
export async function periodTotals(
  database: DbOrTx,
  input: { branchId: string; from: string; to: string },
): Promise<Totals> {
  const lines = await repository.pnlLines(database, input);
  return lines.reduce<Totals>((acc, line) => {
    const key = String(line.system_key);
    return {
      ...acc,
      [key]: {
        debit: (acc[key]?.debit ?? 0) + num(line.debit),
        credit: (acc[key]?.credit ?? 0) + num(line.credit),
      },
    };
  }, {});
}

// Charges (FRN-04) ----------------------------------------------------------------------------

export function chargeDto(row: SqlRow): InvestorChargeDto {
  return {
    id: String(row.id),
    investorStore: {
      id: String(row.investor_store_id),
      branch: { id: String(row.branch_id), name: String(row.branch_name) },
      investor: { id: String(row.investor_id), name: String(row.investor_name) },
    },
    kind: String(row.kind) as InvestorChargeKind,
    source: String(row.source) as InvestorChargeSource,
    chargedOn: String(row.charged_on),
    period: text(row.period),
    amountPaisa: num(row.amount_paisa),
    description: String(row.description),
    expenseId: text(row.expense_id),
    fileIds: (row.file_ids as string[] | null) ?? [],
    settlementId: text(row.settlement_id),
    voidedAt: row.voided_at === null ? null : iso(row.voided_at),
    voidReason: text(row.void_reason),
    createdBy:
      row.created_by === null
        ? null
        : { id: String(row.created_by), name: String(row.created_name) },
    createdAt: iso(row.created_at),
  };
}

export async function getCharge(context: AuthedContext, id: string): Promise<InvestorChargeDto> {
  const row = await repository.findCharge(db, id);
  if (!row || !isBranchVisible(context, String(row.branch_id))) throw notFound("Charge");
  return chargeDto(row);
}

export async function listCharges(
  context: AuthedContext,
  query: z.output<typeof investorChargeListQuerySchema>,
): Promise<{ rows: InvestorChargeDto[]; total: number }> {
  const { rows, total } = await repository.listCharges(
    db,
    {
      branchIds: listBranchScope(context, undefined),
      investorId: query.investorId,
      investorStoreId: query.investorStoreId,
      kind: query.kind,
      from: query.from,
      to: query.to,
      voided: query.voided === undefined ? undefined : query.voided === "true",
    },
    { sort: query.sort, ...pageWindow(query) },
  );
  return { rows: rows.map(chargeDto), total };
}

/** One ledger row of the investor's account. */
export async function ledgerRow(
  tx: Tx,
  context: RequestContext,
  entry: {
    investorId: string;
    branchId: string | null;
    businessDate: string;
    kind: InvestorLedgerKind;
    amountPaisa: number;
    description: string;
    refType: string;
    refId: string;
  },
): Promise<void> {
  await repository.insertLedger(tx, {
    id: newId(),
    ...entry,
    createdBy: context.actor?.id ?? null,
  });
}

/** Posts a charge: journal, charge row, ledger row and audit, in the caller's transaction. */
async function recordCharge(
  tx: Tx,
  context: RequestContext,
  store: repository.InvestorStoreRow,
  charge: {
    id: string;
    kind: InvestorChargeKind;
    source: InvestorChargeSource;
    chargedOn: string;
    period: string | null;
    amountPaisa: number;
    description: string;
    expenseId: string | null;
    fileIds: string[];
  },
): Promise<void> {
  const journalEntryId = await posting.post(tx, context, {
    sourceType: "investor_charge",
    sourceId: charge.id,
    businessDate: charge.chargedOn,
    branchId: store.branchId,
    memo: charge.description,
    lines: [
      { account: "investor_payable", debitPaisa: charge.amountPaisa },
      { account: "investor_charge_recoveries", creditPaisa: charge.amountPaisa },
    ],
  });
  await repository.insertCharge(tx, {
    ...charge,
    investorStoreId: store.id,
    investorId: store.investorId,
    branchId: store.branchId,
    journalEntryId,
    createdBy: context.actor?.id ?? null,
  });
  await ledgerRow(tx, context, {
    investorId: store.investorId,
    branchId: store.branchId,
    businessDate: charge.chargedOn,
    kind: "charge",
    amountPaisa: -charge.amountPaisa,
    description: charge.description,
    refType: "investor_charge",
    refId: charge.id,
  });
  await audit.record(tx, context, {
    action: "investor_charge.created",
    entityType: "investor_charge",
    entityId: charge.id,
    branchId: store.branchId,
    after: {
      investorStoreId: store.id,
      kind: charge.kind,
      source: charge.source,
      chargedOn: charge.chargedOn,
      period: charge.period,
      amountPaisa: charge.amountPaisa,
    },
  });
}

function assertInAgreement(store: repository.InvestorStoreRow, day: string): void {
  if (day < store.startsOn || (store.endsOn !== null && day > store.endsOn)) {
    throw ruleError(
      BUSINESS_RULES.INVESTOR_CHARGE_OUTSIDE_AGREEMENT,
      "The charge falls outside the agreement's dates",
      { startsOn: store.startsOn, endsOn: store.endsOn },
    );
  }
}

export async function createCharge(
  context: AuthedContext,
  body: z.output<typeof createInvestorChargeBodySchema>,
): Promise<{ charge: InvestorChargeDto; created: boolean }> {
  if (await repository.findChargeRow(db, body.id)) {
    return { charge: await getCharge(context, body.id), created: false };
  }
  if (body.chargedOn > today()) throw fieldError("chargedOn", "A charge cannot be in the future");
  await db.transaction(async (tx) => {
    const store = await lockVisibleStore(tx, context, body.investorStoreId);
    assertInAgreement(store, body.chargedOn);
    if (body.expenseId) {
      const branch = await repository.expenseBranch(tx, body.expenseId);
      if (branch === null) throw notFound("Expense");
      if (branch !== store.branchId) {
        throw fieldError("expenseId", "That expense is another branch's");
      }
    }
    await recordCharge(tx, context, store, {
      id: body.id,
      kind: body.kind,
      source: "manual",
      chargedOn: body.chargedOn,
      period: null,
      amountPaisa: body.amountPaisa,
      description: body.description,
      expenseId: body.expenseId,
      fileIds: body.fileIds,
    });
  });
  return { charge: await getCharge(context, body.id), created: true };
}

/** Cancels a charge not yet settled: reverses its entry and credits the investor back. */
export async function voidCharge(
  context: AuthedContext,
  id: string,
  body: z.output<typeof voidInvestorChargeBodySchema>,
): Promise<InvestorChargeDto> {
  await db.transaction(async (tx) => {
    const charge = await repository.lockCharge(tx, id);
    if (!charge || !isBranchVisible(context, charge.branchId)) throw notFound("Charge");
    if (charge.voidedAt !== null) {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This charge is already cancelled");
    }
    if (charge.settlementId !== null) {
      throw ruleError(
        BUSINESS_RULES.INVESTOR_CHARGE_SETTLED,
        "This charge is in a settlement; correct it with an adjustment",
        { settlementId: charge.settlementId },
      );
    }
    const day = today();
    const voidJournalEntryId = await posting.reverse(tx, context, {
      sourceType: "investor_charge",
      sourceId: id,
      businessDate: day,
      memo: `Cancelled: ${body.reason}`,
    });
    await repository.updateCharge(tx, id, {
      voidedAt: new Date(),
      voidedBy: context.actor.id,
      voidReason: body.reason,
      voidJournalEntryId,
    });
    await ledgerRow(tx, context, {
      investorId: charge.investorId,
      branchId: charge.branchId,
      businessDate: day,
      kind: "charge_void",
      amountPaisa: charge.amountPaisa,
      description: `Cancelled: ${charge.description}`,
      refType: "investor_charge",
      refId: id,
    });
    await audit.record(tx, context, {
      action: "investor_charge.voided",
      entityType: "investor_charge",
      entityId: id,
      branchId: charge.branchId,
      before: { voided: false },
      after: { voided: true, reason: body.reason },
    });
  });
  return getCharge(context, id);
}

/**
 * Job `investor-rent`: charges each agreement's monthly rent once per month, prorated by the
 * days the agreement runs in the month, dated the first day it runs.
 */
export async function chargeRent(now = new Date()): Promise<number> {
  const day = businessDateOf(now);
  const month = monthOf(day);
  const first = monthStart(month);
  const last = monthEnd(month);
  const context = systemContext(`job:investor-rent:${newId()}`);
  const stores = await repository.rentDue(db, day);
  const charged = await Promise.all(
    stores.map(async (store) => {
      const from = later(store.startsOn, first);
      const to = store.endsOn === null ? last : earlier(store.endsOn, last);
      const rent = store.monthlyRentPaisa ?? 0;
      const amountPaisa = Number(
        divRoundHalfUp(BigInt(rent) * BigInt(daysIn(from, to)), BigInt(daysIn(first, last))),
      );
      if (amountPaisa <= 0) return 0;
      return db.transaction(async (tx) => {
        const locked = await repository.lockStore(tx, store.id);
        if (!locked) return 0;
        const exists = await repository.rentCharged(tx, store.id, month);
        if (exists) return 0;
        await recordCharge(tx, context, locked, {
          id: newId(),
          kind: "rent",
          source: "monthly_rent",
          chargedOn: from,
          period: month,
          amountPaisa,
          description: `Rent ${month}${daysIn(from, to) < daysIn(first, last) ? ` (${daysIn(from, to)} days)` : ""}`,
          expenseId: null,
          fileIds: [],
        });
        return 1;
      });
    }),
  );
  return charged.reduce<number>((sum, count) => sum + count, 0);
}

// The investor's account ----------------------------------------------------------------------

export async function ledger(
  id: string,
  query: z.output<typeof investorLedgerQuerySchema>,
): Promise<InvestorLedgerDto> {
  const investor = await repository.findInvestorRow(db, id);
  if (!investor) throw notFound("Investor");
  return ledgerOf(db, investor, query);
}

/** An investor's account statement, read through `database` (staff, or the portal's RLS). */
export async function ledgerOf(
  database: DbOrTx,
  investor: { id: string; code: string; name: string },
  query: z.output<typeof investorLedgerQuerySchema>,
): Promise<InvestorLedgerDto> {
  const id = investor.id;
  const [opening, rows] = await Promise.all([
    repository.ledgerOpening(database, id, query.from),
    repository.ledgerEntries(database, { investorId: id, from: query.from, to: query.to }),
  ]);
  const entries = rows.reduce<{ balance: number; list: InvestorLedgerDto["entries"] }>(
    (acc, row) => {
      const balance = acc.balance + num(row.amount_paisa);
      return {
        balance,
        list: [
          ...acc.list,
          {
            id: String(row.id),
            businessDate: String(row.business_date),
            kind: String(row.kind) as InvestorLedgerKind,
            branch:
              row.branch_id === null
                ? null
                : { id: String(row.branch_id), name: String(row.branch_name) },
            description: String(row.description),
            amountPaisa: num(row.amount_paisa),
            balancePaisa: balance,
            refType: String(row.ref_type),
            refId: String(row.ref_id),
          },
        ],
      };
    },
    { balance: opening, list: [] },
  );
  return {
    investor: { id, code: investor.code, name: investor.name },
    from: query.from ?? null,
    to: query.to ?? null,
    openingPaisa: opening,
    entries: entries.list,
    closingPaisa: entries.balance,
  };
}
