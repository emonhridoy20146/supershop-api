/** Supplier payment batches and their bank files (PAY-08, PAY-09; D-149). */
import {
  PAYMENT_BATCH_LINE_STATUSES,
  PAYMENT_BATCH_STATUSES,
  PAYMENT_RAILS,
  PAYMENT_URGENCIES,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { cashAccounts } from "./accounting";
import { createdAt, id, paisaColumn, restrict, timestamptz, updatedAt } from "./columns";
import { branches } from "./org";
import { supplierAccounts, suppliers } from "./suppliers";
import { users } from "./users";

export const paymentBatchStatus = pgEnum("payment_batch_status", PAYMENT_BATCH_STATUSES);
export const paymentBatchLineStatus = pgEnum(
  "payment_batch_line_status",
  PAYMENT_BATCH_LINE_STATUSES,
);
export const paymentRail = pgEnum("payment_rail", PAYMENT_RAILS);
export const paymentUrgency = pgEnum("payment_urgency", PAYMENT_URGENCIES);

export const paymentBatches = pgTable(
  "payment_batches",
  {
    id: id(),
    number: text().notNull().unique("payment_batches_number_uq"),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    cashAccountId: uuid()
      .notNull()
      .references(() => cashAccounts.id, restrict),
    valueDate: date({ mode: "string" }).notNull(),
    status: paymentBatchStatus().notNull().default("draft"),
    note: text(),
    totalPaisa: paisaColumn().notNull(),
    fileFormat: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    approvedAt: timestamptz(),
    approvedBy: uuid().references(() => users.id, restrict),
    exportedAt: timestamptz(),
    exportedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("payment_batches_branch_status_idx").on(t.branchId, t.status),
    index("payment_batches_cash_account_id_idx").on(t.cashAccountId),
    index("payment_batches_created_by_idx").on(t.createdBy),
    index("payment_batches_approved_by_idx").on(t.approvedBy),
    index("payment_batches_exported_by_idx").on(t.exportedBy),
    check("payment_batches_total_ck", sql`${t.totalPaisa} > 0`),
  ],
);

export const paymentBatchLines = pgTable(
  "payment_batch_lines",
  {
    id: id(),
    batchId: uuid()
      .notNull()
      .references(() => paymentBatches.id, restrict),
    lineNo: integer().notNull(),
    /** What the bank file and its return file call the line (`<batch number>-<line>`). */
    reference: text().notNull().unique("payment_batch_lines_reference_uq"),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    supplierAccountId: uuid()
      .notNull()
      .references(() => supplierAccounts.id, restrict),
    amountPaisa: paisaColumn().notNull(),
    urgency: paymentUrgency().notNull(),
    rail: paymentRail().notNull(),
    status: paymentBatchLineStatus().notNull().default("pending"),
    /** Pre-generated; the supplier payment is created with it on export. */
    supplierPaymentId: uuid().notNull().unique("payment_batch_lines_payment_uq"),
    goodsReceiptIds: jsonb().$type<string[]>().notNull().default([]),
    returnReason: text(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("payment_batch_lines_uq").on(t.batchId, t.lineNo),
    index("payment_batch_lines_supplier_id_idx").on(t.supplierId),
    index("payment_batch_lines_supplier_account_id_idx").on(t.supplierAccountId),
    check("payment_batch_lines_amount_ck", sql`${t.amountPaisa} > 0`),
  ],
);
