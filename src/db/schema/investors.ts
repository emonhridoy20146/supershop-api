/**
 * Franchise / investor stores (task 7.E19, FRN-01…05, D-220). `investors` fund outlets under
 * `investor_stores` agreements (one per branch at a time); the business owns stock and runs the
 * store. Charges to the investor (`investor_charges`: rent, electricity, maintenance) and every
 * other movement of the investor's account go to `investor_ledger` (append-only, trigger), with
 * their journal entries.
 */
import {
  INVESTOR_PAYMENT_METHODS,
  INVESTOR_SETTLEMENT_STATUSES,
  INVESTOR_CHARGE_KINDS,
  INVESTOR_CHARGE_SOURCES,
  INVESTOR_LEDGER_KINDS,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { cashAccounts, expenses, journalEntries } from "./accounting";
import { createdAt, id, paisaColumn, restrict, timestamptz, updatedAt } from "./columns";
import { branches } from "./org";
import { users } from "./users";

export const investorChargeKind = pgEnum("investor_charge_kind", INVESTOR_CHARGE_KINDS);
export const investorChargeSource = pgEnum("investor_charge_source", INVESTOR_CHARGE_SOURCES);
export const investorLedgerKind = pgEnum("investor_ledger_kind", INVESTOR_LEDGER_KINDS);
export const investorSettlementStatus = pgEnum(
  "investor_settlement_status",
  INVESTOR_SETTLEMENT_STATUSES,
);
export const investorPaymentMethod = pgEnum("investor_payment_method", INVESTOR_PAYMENT_METHODS);

export const investors = pgTable(
  "investors",
  {
    id: id(),
    code: text().notNull().unique("investors_code_uq"),
    name: text().notNull(),
    phone: text().notNull(),
    email: text(),
    nationalId: text(),
    tin: text(),
    address: text(),
    bankName: text(),
    bankAccountName: text(),
    bankAccountNo: text(),
    routingNo: text(),
    note: text(),
    isActive: boolean().notNull().default(true),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("investors_created_by_idx").on(t.createdBy)],
);

export const investorStores = pgTable(
  "investor_stores",
  {
    id: id(),
    investorId: uuid()
      .notNull()
      .references(() => investors.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    startsOn: date({ mode: "string" }).notNull(),
    endsOn: date({ mode: "string" }),
    investedPaisa: paisaColumn().notNull(),
    profitShareBp: integer().notNull(),
    monthlyRentPaisa: paisaColumn(),
    agreementRef: text().notNull(),
    note: text(),
    fileIds: jsonb().$type<string[]>().notNull().default([]),
    endNote: text(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("investor_stores_investor_idx").on(t.investorId),
    index("investor_stores_branch_idx").on(t.branchId, t.startsOn),
    index("investor_stores_created_by_idx").on(t.createdBy),
    check("investor_stores_dates_ck", sql`${t.endsOn} is null or ${t.endsOn} >= ${t.startsOn}`),
    check("investor_stores_share_ck", sql`${t.profitShareBp} between 1 and 10000`),
    check("investor_stores_invested_ck", sql`${t.investedPaisa} > 0`),
    check(
      "investor_stores_rent_ck",
      sql`${t.monthlyRentPaisa} is null or ${t.monthlyRentPaisa} > 0`,
    ),
  ],
);

export const investorCharges = pgTable(
  "investor_charges",
  {
    id: id(),
    investorStoreId: uuid()
      .notNull()
      .references(() => investorStores.id, restrict),
    investorId: uuid()
      .notNull()
      .references(() => investors.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    kind: investorChargeKind().notNull(),
    source: investorChargeSource().notNull().default("manual"),
    chargedOn: date({ mode: "string" }).notNull(),
    /** `YYYY-MM` of a monthly rent charge. */
    period: text(),
    amountPaisa: paisaColumn().notNull(),
    description: text().notNull(),
    expenseId: uuid().references(() => expenses.id, restrict),
    fileIds: jsonb().$type<string[]>().notNull().default([]),
    journalEntryId: uuid()
      .notNull()
      .references(() => journalEntries.id, restrict),
    /** FRN-03: the settlement that took the charge into account. */
    settlementId: uuid().references((): AnyPgColumn => investorSettlements.id, restrict),
    voidedAt: timestamptz(),
    voidedBy: uuid().references(() => users.id, restrict),
    voidReason: text(),
    voidJournalEntryId: uuid().references(() => journalEntries.id, restrict),
    /** Null when the rent job charged it. */
    createdBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
  },
  (t) => [
    index("investor_charges_store_idx").on(t.investorStoreId, t.chargedOn),
    index("investor_charges_investor_idx").on(t.investorId, t.chargedOn),
    index("investor_charges_branch_idx").on(t.branchId),
    index("investor_charges_expense_idx").on(t.expenseId),
    index("investor_charges_journal_idx").on(t.journalEntryId),
    index("investor_charges_void_journal_idx").on(t.voidJournalEntryId),
    index("investor_charges_settlement_idx").on(t.settlementId),
    index("investor_charges_created_by_idx").on(t.createdBy),
    index("investor_charges_voided_by_idx").on(t.voidedBy),
    uniqueIndex("investor_charges_rent_uq")
      .on(t.investorStoreId, t.period)
      .where(sql`${t.source} = 'monthly_rent' and ${t.voidedAt} is null`),
    check("investor_charges_amount_ck", sql`${t.amountPaisa} > 0`),
    check(
      "investor_charges_period_ck",
      sql`(${t.source} = 'monthly_rent') = (${t.period} is not null)`,
    ),
    check(
      "investor_charges_void_ck",
      sql`(${t.voidedAt} is null) = (${t.voidReason} is null and ${t.voidJournalEntryId} is null)`,
    ),
    check("investor_charges_settled_ck", sql`${t.settlementId} is null or ${t.voidedAt} is null`),
  ],
);

/** The investor's account, append-only: positive amounts raise what the business owes. */
export const investorLedger = pgTable(
  "investor_ledger",
  {
    id: id(),
    investorId: uuid()
      .notNull()
      .references(() => investors.id, restrict),
    branchId: uuid().references(() => branches.id, restrict),
    businessDate: date({ mode: "string" }).notNull(),
    kind: investorLedgerKind().notNull(),
    amountPaisa: paisaColumn().notNull(),
    description: text().notNull(),
    refType: text().notNull(),
    refId: uuid().notNull(),
    createdBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
  },
  (t) => [
    index("investor_ledger_investor_idx").on(t.investorId, t.businessDate, t.createdAt),
    index("investor_ledger_ref_idx").on(t.refType, t.refId),
    index("investor_ledger_branch_idx").on(t.branchId),
    index("investor_ledger_created_by_idx").on(t.createdBy),
    check("investor_ledger_amount_ck", sql`${t.amountPaisa} <> 0`),
  ],
);

/** FRN-03 (D-221): a period's profit-share settlement of one agreement. */
export const investorSettlements = pgTable(
  "investor_settlements",
  {
    id: id(),
    number: text().notNull().unique("investor_settlements_number_uq"),
    investorStoreId: uuid()
      .notNull()
      .references(() => investorStores.id, restrict),
    investorId: uuid()
      .notNull()
      .references(() => investors.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    periodFrom: date({ mode: "string" }).notNull(),
    periodTo: date({ mode: "string" }).notNull(),
    status: investorSettlementStatus().notNull().default("draft"),
    salesPaisa: paisaColumn().notNull(),
    returnsPaisa: paisaColumn().notNull(),
    netSalesPaisa: paisaColumn().notNull(),
    costOfSalesPaisa: paisaColumn().notNull(),
    rebatesPaisa: paisaColumn().notNull(),
    grossProfitPaisa: paisaColumn().notNull(),
    priorAdjustmentPaisa: paisaColumn().notNull().default(0),
    lossBroughtForwardPaisa: paisaColumn().notNull().default(0),
    profitForSharePaisa: paisaColumn().notNull(),
    profitShareBp: integer().notNull(),
    sharePaisa: paisaColumn().notNull(),
    lossCarriedPaisa: paisaColumn().notNull().default(0),
    chargesPaisa: paisaColumn().notNull(),
    netPaisa: paisaColumn().notNull(),
    note: text(),
    shareJournalEntryId: uuid().references(() => journalEntries.id, restrict),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
    approvedBy: uuid().references(() => users.id, restrict),
    approvedAt: timestamptz(),
    cancelledBy: uuid().references(() => users.id, restrict),
    cancelledAt: timestamptz(),
    cancelReason: text(),
    paymentId: uuid(),
    paymentDirection: text(),
    paidOn: date({ mode: "string" }),
    paymentMethod: investorPaymentMethod(),
    cashAccountId: uuid().references(() => cashAccounts.id, restrict),
    paidAmountPaisa: paisaColumn(),
    paymentReference: text(),
    paymentNote: text(),
    paidBy: uuid().references(() => users.id, restrict),
    paymentJournalEntryId: uuid().references(() => journalEntries.id, restrict),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("investor_settlements_store_idx").on(t.investorStoreId, t.periodTo),
    index("investor_settlements_investor_idx").on(t.investorId),
    index("investor_settlements_branch_idx").on(t.branchId),
    index("investor_settlements_created_by_idx").on(t.createdBy),
    index("investor_settlements_approved_by_idx").on(t.approvedBy),
    index("investor_settlements_cancelled_by_idx").on(t.cancelledBy),
    index("investor_settlements_paid_by_idx").on(t.paidBy),
    index("investor_settlements_cash_account_idx").on(t.cashAccountId),
    index("investor_settlements_share_journal_idx").on(t.shareJournalEntryId),
    index("investor_settlements_payment_journal_idx").on(t.paymentJournalEntryId),
    uniqueIndex("investor_settlements_payment_uq").on(t.paymentId),
    /** One live settlement per agreement and start day (contiguous periods). */
    uniqueIndex("investor_settlements_period_uq")
      .on(t.investorStoreId, t.periodFrom)
      .where(sql`${t.status} <> 'cancelled'`),
    /** One draft per agreement at a time. */
    uniqueIndex("investor_settlements_draft_uq")
      .on(t.investorStoreId)
      .where(sql`${t.status} = 'draft'`),
    check("investor_settlements_period_ck", sql`${t.periodTo} >= ${t.periodFrom}`),
    check(
      "investor_settlements_losses_ck",
      sql`${t.lossBroughtForwardPaisa} <= 0 and ${t.lossCarriedPaisa} <= 0 and ${t.sharePaisa} >= 0 and ${t.chargesPaisa} >= 0`,
    ),
    check("investor_settlements_net_ck", sql`${t.netPaisa} = ${t.sharePaisa} - ${t.chargesPaisa}`),
    check(
      "investor_settlements_profit_ck",
      sql`${t.profitForSharePaisa} = ${t.grossProfitPaisa} + ${t.priorAdjustmentPaisa} + ${t.lossBroughtForwardPaisa}`,
    ),
    check(
      "investor_settlements_approved_ck",
      sql`(${t.status} in ('approved', 'paid')) = (${t.approvedAt} is not null and ${t.approvedBy} is not null) or ${t.status} = 'cancelled'`,
    ),
    check(
      "investor_settlements_cancelled_ck",
      sql`(${t.status} = 'cancelled') = (${t.cancelledAt} is not null and ${t.cancelReason} is not null)`,
    ),
    check(
      "investor_settlements_paid_ck",
      sql`(${t.paymentId} is not null) = (${t.paidOn} is not null and ${t.paidAmountPaisa} is not null and ${t.paymentJournalEntryId} is not null and ${t.cashAccountId} is not null and ${t.paymentDirection} in ('to_investor', 'from_investor'))`,
    ),
    check(
      "investor_settlements_maker_checker_ck",
      sql`${t.approvedBy} is null or ${t.approvedBy} <> ${t.createdBy}`,
    ),
  ],
);
