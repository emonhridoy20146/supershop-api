/**
 * PRC-15 / PRC-16 / PRC-19 (D-192): claims on promotion funders. Lines and receipts are
 * append-only; each funded source line is claimed once (unique source key).
 */
import { FUNDER_CLAIM_LINE_SOURCES, FUNDER_CLAIM_STATUSES } from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  check,
  date,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { cashAccounts, journalEntries } from "./accounting";
import { createdAt, id, paisaColumn, restrict, timestamptz, updatedAt } from "./columns";
import { branches } from "./org";
import { supplierClaims } from "./procurement";
import { promotionFundingSource, promotions } from "./promotions";
import { suppliers } from "./suppliers";
import { users } from "./users";

export const funderClaimStatus = pgEnum("funder_claim_status", FUNDER_CLAIM_STATUSES);
export const funderClaimLineSource = pgEnum("funder_claim_line_source", FUNDER_CLAIM_LINE_SOURCES);

export const funderClaims = pgTable(
  "funder_claims",
  {
    id: id(),
    number: text().notNull().unique("funder_claims_number_uq"),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    source: promotionFundingSource().notNull(),
    /** A promotion funder (bank, MFS), a supplier or a brand, by `source`. */
    funderId: uuid().notNull(),
    supplierId: uuid().references(() => suppliers.id, restrict),
    supplierClaimId: uuid().references(() => supplierClaims.id, restrict),
    periodFrom: date({ mode: "string" }).notNull(),
    periodTo: date({ mode: "string" }).notNull(),
    claimedPaisa: paisaColumn().notNull(),
    receivedPaisa: paisaColumn().notNull().default(0),
    writtenOffPaisa: paisaColumn().notNull().default(0),
    status: funderClaimStatus().notNull().default("open"),
    note: text(),
    closeReason: text(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
    closedAt: timestamptz(),
    closedBy: uuid().references(() => users.id, restrict),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("funder_claims_branch_idx").on(t.branchId, t.createdAt),
    index("funder_claims_funder_idx").on(t.source, t.funderId, t.status),
    index("funder_claims_supplier_id_idx").on(t.supplierId),
    index("funder_claims_supplier_claim_id_idx").on(t.supplierClaimId),
    index("funder_claims_created_by_idx").on(t.createdBy),
    index("funder_claims_closed_by_idx").on(t.closedBy),
    check("funder_claims_source_ck", sql`${t.source} <> 'shop'`),
    check("funder_claims_period_ck", sql`${t.periodFrom} <= ${t.periodTo}`),
    check(
      "funder_claims_amounts_ck",
      sql`${t.claimedPaisa} > 0 and ${t.receivedPaisa} >= 0 and ${t.writtenOffPaisa} >= 0 and ${t.receivedPaisa} + ${t.writtenOffPaisa} <= ${t.claimedPaisa}`,
    ),
    check(
      "funder_claims_supplier_ck",
      sql`(${t.source} in ('supplier', 'brand')) = (${t.supplierId} is not null)`,
    ),
  ],
);

export const funderClaimLines = pgTable(
  "funder_claim_lines",
  {
    id: id(),
    claimId: uuid()
      .notNull()
      .references(() => funderClaims.id, restrict),
    lineNo: integer().notNull(),
    source: funderClaimLineSource().notNull(),
    /** The sale or the return the line comes from. */
    sourceId: uuid().notNull(),
    /** Which part of it: the promotion, the payment line or the refund. */
    sourceKey: text().notNull(),
    promotionId: uuid().references(() => promotions.id, restrict),
    businessDate: date({ mode: "string" }).notNull(),
    documentNumber: text().notNull(),
    cardBin: text(),
    amountPaisa: paisaColumn().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("funder_claim_lines_source_uq").on(t.source, t.sourceId, t.sourceKey),
    unique("funder_claim_lines_line_uq").on(t.claimId, t.lineNo),
    index("funder_claim_lines_promotion_id_idx").on(t.promotionId),
    check("funder_claim_lines_amount_ck", sql`${t.amountPaisa} <> 0`),
  ],
);

export const funderClaimReceipts = pgTable(
  "funder_claim_receipts",
  {
    id: id(),
    claimId: uuid()
      .notNull()
      .references(() => funderClaims.id, restrict),
    amountPaisa: paisaColumn().notNull(),
    cashAccountId: uuid()
      .notNull()
      .references(() => cashAccounts.id, restrict),
    receivedOn: date({ mode: "string" }).notNull(),
    reference: text(),
    journalEntryId: uuid().references(() => journalEntries.id, restrict),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
  },
  (t) => [
    index("funder_claim_receipts_claim_idx").on(t.claimId),
    index("funder_claim_receipts_cash_account_id_idx").on(t.cashAccountId),
    index("funder_claim_receipts_journal_entry_id_idx").on(t.journalEntryId),
    index("funder_claim_receipts_created_by_idx").on(t.createdBy),
    check("funder_claim_receipts_amount_ck", sql`${t.amountPaisa} > 0`),
  ],
);
