/**
 * Farmer procurement (PUR-13, D-148): daily benchmark prices per collection centre, graded
 * collections (each posted as a goods receipt) and MFS payouts to farmers.
 */
import { FARM_GRADES } from "@supershop/shared";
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
import { cashAccounts } from "./accounting";
import { variants } from "./catalog";
import { createdAt, id, milliColumn, paisaColumn, restrict } from "./columns";
import { branches } from "./org";
import { suppliers } from "./suppliers";
import { users } from "./users";

export const farmGrade = pgEnum("farm_grade", FARM_GRADES);

export const farmBenchmarkPrices = pgTable(
  "farm_benchmark_prices",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    priceDate: date({ mode: "string" }).notNull(),
    /** Per base unit. */
    pricePaisa: paisaColumn().notNull(),
    createdAt: createdAt(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
  },
  (t) => [
    unique("farm_benchmark_prices_uq").on(t.branchId, t.variantId, t.priceDate),
    index("farm_benchmark_prices_variant_id_idx").on(t.variantId),
    index("farm_benchmark_prices_created_by_idx").on(t.createdBy),
    check("farm_benchmark_prices_price_ck", sql`${t.pricePaisa} > 0`),
  ],
);

export const farmPayouts = pgTable(
  "farm_payouts",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    cashAccountId: uuid()
      .notNull()
      .references(() => cashAccounts.id, restrict),
    paidOn: date({ mode: "string" }).notNull(),
    reference: text().notNull(),
    totalPaisa: paisaColumn().notNull(),
    createdAt: createdAt(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
  },
  (t) => [
    index("farm_payouts_branch_id_idx").on(t.branchId),
    index("farm_payouts_cash_account_id_idx").on(t.cashAccountId),
    index("farm_payouts_created_by_idx").on(t.createdBy),
    check("farm_payouts_total_ck", sql`${t.totalPaisa} > 0`),
  ],
);

/** One supplier payment per farmer per payout; created after the payout row (resumable). */
export const farmPayoutLines = pgTable(
  "farm_payout_lines",
  {
    id: id(),
    payoutId: uuid()
      .notNull()
      .references(() => farmPayouts.id, restrict),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    amountPaisa: paisaColumn().notNull(),
    /** Pre-generated; the payment is created with this id. */
    supplierPaymentId: uuid().notNull().unique("farm_payout_lines_payment_uq"),
    walletProvider: text().notNull(),
    walletNumber: text().notNull(),
  },
  (t) => [
    unique("farm_payout_lines_uq").on(t.payoutId, t.supplierId),
    index("farm_payout_lines_supplier_id_idx").on(t.supplierId),
    check("farm_payout_lines_amount_ck", sql`${t.amountPaisa} > 0`),
  ],
);

export const farmCollections = pgTable(
  "farm_collections",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    collectedOn: date({ mode: "string" }).notNull(),
    /** Pre-generated; the receipt is created and posted with this id. */
    goodsReceiptId: uuid().notNull().unique("farm_collections_receipt_uq"),
    totalPaisa: paisaColumn().notNull(),
    payoutId: uuid().references(() => farmPayouts.id, restrict),
    note: text(),
    createdAt: createdAt(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
  },
  (t) => [
    index("farm_collections_branch_day_idx").on(t.branchId, t.collectedOn),
    index("farm_collections_supplier_id_idx").on(t.supplierId),
    index("farm_collections_payout_id_idx").on(t.payoutId),
    index("farm_collections_created_by_idx").on(t.createdBy),
    check("farm_collections_total_ck", sql`${t.totalPaisa} > 0`),
  ],
);

export const farmCollectionLines = pgTable(
  "farm_collection_lines",
  {
    id: id(),
    collectionId: uuid()
      .notNull()
      .references(() => farmCollections.id, restrict),
    lineNo: integer().notNull(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    grade: farmGrade().notNull(),
    qtyMilli: milliColumn().notNull(),
    benchmarkPaisa: paisaColumn().notNull(),
    gradeFactorBp: integer().notNull(),
    unitPricePaisa: paisaColumn().notNull(),
    lineTotalPaisa: paisaColumn().notNull(),
  },
  (t) => [
    unique("farm_collection_lines_uq").on(t.collectionId, t.lineNo),
    index("farm_collection_lines_variant_id_idx").on(t.variantId),
    check("farm_collection_lines_qty_ck", sql`${t.qtyMilli} > 0`),
  ],
);
