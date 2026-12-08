/** CRD-23 (D-199): monthly consolidated invoices of credit accounts; issued once, never changed. */
import type { CreditMonthInvoiceVatDto } from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  check,
  date,
  foreignKey,
  index,
  jsonb,
  pgTable,
  text,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, paisaColumn, restrict, timestamptz } from "./columns";
import { creditAccountType } from "./credit";
import { customers } from "./customers";
import { branches } from "./org";
import { sales } from "./sales";
import { users } from "./users";

/** Append-only (trigger): the posted document. */
export const creditMonthInvoices = pgTable(
  "credit_month_invoices",
  {
    id: id(),
    customerId: uuid()
      .notNull()
      .references(() => customers.id, restrict),
    /** The branch whose number series issued it. */
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    /** `YYYY-MM`. */
    period: text().notNull(),
    number: text().notNull(),
    fromDate: date({ mode: "string" }).notNull(),
    toDate: date({ mode: "string" }).notNull(),
    issuedOn: date({ mode: "string" }).notNull(),
    dueDate: date({ mode: "string" }).notNull(),
    accountType: creditAccountType().notNull(),
    netPaisa: paisaColumn().notNull(),
    vatPaisa: paisaColumn().notNull(),
    totalPaisa: paisaColumn().notNull(),
    creditPaisa: paisaColumn().notNull(),
    openingBalancePaisa: paisaColumn().notNull(),
    salesPaisa: paisaColumn().notNull(),
    returnsPaisa: paisaColumn().notNull(),
    paymentsPaisa: paisaColumn().notNull(),
    otherPaisa: paisaColumn().notNull(),
    closingBalancePaisa: paisaColumn().notNull(),
    vatByRate: jsonb().$type<CreditMonthInvoiceVatDto[]>().notNull(),
    createdBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
  },
  (t) => [
    unique("credit_month_invoices_period_uq").on(t.customerId, t.period),
    unique("credit_month_invoices_number_uq").on(t.number),
    index("credit_month_invoices_branch_id_idx").on(t.branchId),
    index("credit_month_invoices_created_by_idx").on(t.createdBy),
    check("credit_month_invoices_period_ck", sql`${t.period} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
    check(
      "credit_month_invoices_amounts_ck",
      sql`${t.netPaisa} >= 0 and ${t.vatPaisa} >= 0 and ${t.totalPaisa} >= 0 and ${t.creditPaisa} > 0`,
    ),
  ],
);

/** Append-only (trigger): the credit sales a monthly invoice covers. */
export const creditMonthInvoiceSales = pgTable(
  "credit_month_invoice_sales",
  {
    id: id(),
    invoiceId: uuid()
      .notNull()
      .references(() => creditMonthInvoices.id, restrict),
    saleId: uuid().notNull(),
    saleSoldAt: timestamptz().notNull(),
    invoiceNo: text().notNull(),
    businessDate: date({ mode: "string" }).notNull(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    netPaisa: paisaColumn().notNull(),
    vatPaisa: paisaColumn().notNull(),
    totalPaisa: paisaColumn().notNull(),
    creditPaisa: paisaColumn().notNull(),
  },
  (t) => [
    foreignKey({
      name: "credit_month_invoice_sales_sale_fk",
      columns: [t.saleId, t.saleSoldAt],
      foreignColumns: [sales.id, sales.soldAt],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    unique("credit_month_invoice_sales_uq").on(t.invoiceId, t.saleId),
    index("credit_month_invoice_sales_sale_idx").on(t.saleId),
    index("credit_month_invoice_sales_branch_id_idx").on(t.branchId),
  ],
);
