/**
 * Franchise / investor stores (task 7.E19, FRN-01…05, D-220). `investors` fund outlets under
 * `investor_stores` agreements (one per branch at a time); the business owns stock and runs the
 * store. Charges to the investor (`investor_charges`: rent, electricity, maintenance) and every
 * other movement of the investor's account go to `investor_ledger` (append-only, trigger), with
 * their journal entries.
 */
import {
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
} from "drizzle-orm/pg-core";
import { expenses, journalEntries } from "./accounting";
import { createdAt, id, paisaColumn, restrict, timestamptz, updatedAt } from "./columns";
import { branches } from "./org";
import { users } from "./users";

export const investorChargeKind = pgEnum("investor_charge_kind", INVESTOR_CHARGE_KINDS);
export const investorChargeSource = pgEnum("investor_charge_source", INVESTOR_CHARGE_SOURCES);
export const investorLedgerKind = pgEnum("investor_ledger_kind", INVESTOR_LEDGER_KINDS);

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
    /** Part 2: the settlement that took the charge into account. */
    settlementId: uuid(),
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
