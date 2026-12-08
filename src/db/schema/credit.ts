import {
  CREDIT_ACCOUNT_TYPES,
  CREDIT_ACCOUNT_STATUSES,
  CREDIT_INVOICE_STATUSES,
  CREDIT_ITEM_SOURCES,
  CUSTOMER_LEDGER_TYPES,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { paymentIntents } from "./online-payments";
import {
  createdAt,
  id,
  paisaColumn,
  restrict,
  syncVersion,
  timestamptz,
  updatedAt,
} from "./columns";
import { journalEntries } from "./accounting";
import { customers } from "./customers";
import { branches, terminals } from "./org";
import { saleChannel, sales } from "./sales";
import { paymentMethod, shifts } from "./tills";
import { users } from "./users";

export const creditAccountStatus = pgEnum("credit_account_status", CREDIT_ACCOUNT_STATUSES);
export const creditAccountType = pgEnum("credit_account_type", CREDIT_ACCOUNT_TYPES);
export const customerLedgerType = pgEnum("customer_ledger_type", CUSTOMER_LEDGER_TYPES);
export const creditInvoiceStatus = pgEnum("credit_invoice_status", CREDIT_INVOICE_STATUSES);
export const creditItemSource = pgEnum("credit_item_source", CREDIT_ITEM_SOURCES);

/** CRD-01: one credit account per customer, one limit across all branches (CRD-10). */
export const creditAccounts = pgTable(
  "credit_accounts",
  {
    customerId: uuid()
      .primaryKey()
      .references(() => customers.id, restrict),
    limitPaisa: paisaColumn().notNull(),
    termsDays: integer().notNull(),
    graceDays: integer().notNull().default(0),
    status: creditAccountStatus().notNull().default("active"),
    statusReason: text(),
    /** CRD-18: the hold was put on by the system and comes off by itself once cleared. */
    autoHold: boolean().notNull().default(false),
    /** Cached outstanding amount: what the customer owes. */
    balancePaisa: paisaColumn().notNull().default(0),
    /** Earliest due date of an open invoice that is past due (cached for the POS check). */
    overdueSince: date({ mode: "string" }),
    /** CRD-13 */
    accountType: creditAccountType().notNull().default("household"),
    /** CRD-14: empty = every branch. */
    allowedBranchIds: uuid()
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    allowedChannels: saleChannel()
      .array()
      .notNull()
      .default(sql`'{pos,online}'::sale_channel[]`),
    maxPerSalePaisa: paisaColumn(),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("credit_accounts_created_by_idx").on(t.createdBy),
    index("credit_accounts_updated_by_idx").on(t.updatedBy),
    check("credit_accounts_max_per_sale_ck", sql`${t.maxPerSalePaisa} > 0`),
    check("credit_accounts_channels_ck", sql`cardinality(${t.allowedChannels}) > 0`),
    check(
      "credit_accounts_terms_ck",
      sql`${t.limitPaisa} >= 0 and ${t.termsDays} between 0 and 365 and ${t.graceDays} between 0 and 365`,
    ),
  ],
);

/** CRD-02: every limit change with its reason. */
export const creditLimitChanges = pgTable(
  "credit_limit_changes",
  {
    id: id(),
    customerId: uuid()
      .notNull()
      .references(() => creditAccounts.customerId, restrict),
    oldLimitPaisa: paisaColumn(),
    newLimitPaisa: paisaColumn().notNull(),
    reason: text().notNull(),
    createdAt: createdAt(),
    changedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("credit_limit_changes_customer_idx").on(t.customerId, t.createdAt),
    index("credit_limit_changes_changed_by_idx").on(t.changedBy),
    check("credit_limit_changes_limit_ck", sql`${t.newLimitPaisa} >= 0`),
  ],
);

/** CRD-05: the customer ledger, append-only; written only by the credit ledger service. */
export const customerLedger = pgTable(
  "customer_ledger",
  {
    id: id(),
    customerId: uuid()
      .notNull()
      .references(() => customers.id, restrict),
    branchId: uuid().references(() => branches.id, restrict),
    businessDate: date({ mode: "string" }).notNull(),
    type: customerLedgerType().notNull(),
    refType: text(),
    refId: uuid(),
    debitPaisa: paisaColumn().notNull().default(0),
    creditPaisa: paisaColumn().notNull().default(0),
    balanceAfterPaisa: paisaColumn().notNull(),
    dueDate: date({ mode: "string" }),
    note: text(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("customer_ledger_customer_idx").on(t.customerId, t.createdAt),
    index("customer_ledger_branch_id_idx").on(t.branchId),
    index("customer_ledger_created_by_idx").on(t.createdBy),
    uniqueIndex("customer_ledger_type_ref_uq")
      .on(t.type, t.refType, t.refId)
      .where(sql`${t.refId} is not null`),
    check(
      "customer_ledger_amounts_ck",
      sql`${t.debitPaisa} >= 0 and ${t.creditPaisa} >= 0 and (${t.debitPaisa} > 0) <> (${t.creditPaisa} > 0)`,
    ),
  ],
);

/**
 * Open items of credit sales (CRD-06, CRD-07): what each credit sale still owes. The sale's
 * partition key (`sold_at`) is part of the reference.
 */
export const creditInvoices = pgTable(
  "credit_invoices",
  {
    /** The sale's id for a credit sale; the request's id for an opening balance or adjustment. */
    id: id(),
    source: creditItemSource().notNull(),
    saleId: uuid(),
    saleSoldAt: timestamptz(),
    customerId: uuid()
      .notNull()
      .references(() => customers.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    /** The sale's invoice number, or the reference of an opening balance or adjustment. */
    invoiceNo: text().notNull(),
    businessDate: date({ mode: "string" }).notNull(),
    amountPaisa: paisaColumn().notNull(),
    paidPaisa: paisaColumn().notNull().default(0),
    /** Reduced by returns on the sale (docs/07 §8.6) and write-offs. */
    creditedPaisa: paisaColumn().notNull().default(0),
    dueDate: date({ mode: "string" }).notNull(),
    status: creditInvoiceStatus().notNull().default("open"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "credit_invoices_sale_fk",
      columns: [t.saleId, t.saleSoldAt],
      foreignColumns: [sales.id, sales.soldAt],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    uniqueIndex("credit_invoices_sale_uq")
      .on(t.saleId)
      .where(sql`${t.saleId} is not null`),
    check(
      "credit_invoices_source_ck",
      sql`(${t.source} = 'sale') = (${t.saleId} is not null and ${t.saleSoldAt} is not null)`,
    ),
    index("credit_invoices_customer_idx").on(t.customerId, t.dueDate),
    index("credit_invoices_branch_id_idx").on(t.branchId),
    index("credit_invoices_open_idx")
      .on(t.dueDate)
      .where(sql`${t.status} = 'open'`),
    check(
      "credit_invoices_amounts_ck",
      sql`${t.amountPaisa} > 0 and ${t.paidPaisa} >= 0 and ${t.creditedPaisa} >= 0 and ${t.paidPaisa} + ${t.creditedPaisa} <= ${t.amountPaisa}`,
    ),
  ],
);

/** CRD-06: a payment received from a customer at any branch, allocated to invoices. */
export const customerPayments = pgTable(
  "customer_payments",
  {
    id: id(),
    customerId: uuid()
      .notNull()
      .references(() => customers.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    terminalId: uuid().references(() => terminals.id, restrict),
    /** The open shift the cash went into (cash collections at a till). */
    shiftId: uuid().references(() => shifts.id, restrict),
    number: text().notNull().unique("customer_payments_number_uq"),
    businessDate: date({ mode: "string" }).notNull(),
    method: paymentMethod().notNull(),
    amountPaisa: paisaColumn().notNull(),
    reference: text(),
    notes: text(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
    /** PAY-05: an MFS payment matched to the merchant statement. */
    verifiedAt: timestamptz(),
    verifiedBy: uuid().references(() => users.id, restrict),
    /** CRD-19 (D-201): the gateway or QR payment it came from (paid from far away). */
    intentId: uuid().references((): AnyPgColumn => paymentIntents.id, restrict),
  },
  (t) => [
    uniqueIndex("customer_payments_intent_uq")
      .on(t.intentId)
      .where(sql`${t.intentId} is not null`),
    index("customer_payments_verified_by_idx").on(t.verifiedBy),
    index("customer_payments_customer_idx").on(t.customerId, t.createdAt),
    index("customer_payments_branch_idx").on(t.branchId, t.businessDate),
    index("customer_payments_terminal_id_idx").on(t.terminalId),
    index("customer_payments_shift_id_idx").on(t.shiftId),
    index("customer_payments_created_by_idx").on(t.createdBy),
    check("customer_payments_amount_ck", sql`${t.amountPaisa} > 0`),
    check(
      "customer_payments_method_ck",
      sql`${t.method} not in ('credit', 'points', 'store_credit', 'gift_card', 'bank_points')`,
    ),
  ],
);

export const customerPaymentAllocations = pgTable(
  "customer_payment_allocations",
  {
    id: id(),
    customerPaymentId: uuid()
      .notNull()
      .references(() => customerPayments.id, restrict),
    creditInvoiceId: uuid()
      .notNull()
      .references(() => creditInvoices.id, restrict),
    amountPaisa: paisaColumn().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("customer_payment_allocations_uq").on(t.customerPaymentId, t.creditInvoiceId),
    index("customer_payment_allocations_credit_invoice_id_idx").on(t.creditInvoiceId),
    check("customer_payment_allocations_amount_ck", sql`${t.amountPaisa} > 0`),
  ],
);

/**
 * CRD-22: each posting of the doubtful-debt provision — what the open bills need by their age,
 * against what the provision account held, by branch. Immutable; the journal entry carries it.
 */
export const creditProvisions = pgTable(
  "credit_provisions",
  {
    id: id(),
    asOf: date({ mode: "string" }).notNull(),
    requiredPaisa: paisaColumn().notNull(),
    previousPaisa: paisaColumn().notNull(),
    changePaisa: paisaColumn().notNull(),
    /** `{ rates, buckets: [{ bucket, outstandingPaisa, rateBp, requiredPaisa }], branches: [...] }` */
    detail: jsonb().$type<Record<string, unknown>>().notNull(),
    reason: text().notNull(),
    journalEntryId: uuid()
      .notNull()
      .references(() => journalEntries.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("credit_provisions_as_of_idx").on(t.asOf),
    index("credit_provisions_created_by_idx").on(t.createdBy),
    index("credit_provisions_journal_entry_idx").on(t.journalEntryId),
    check(
      "credit_provisions_amounts_ck",
      sql`${t.requiredPaisa} >= 0 and ${t.previousPaisa} >= 0 and ${t.changePaisa} = ${t.requiredPaisa} - ${t.previousPaisa}`,
    ),
  ],
);

/**
 * CRD-17 (D-125): the link in a monthly statement SMS that opens the statement without signing
 * in. Only the SHA-256 of the token is stored; a link lapses at `expires_at` or is revoked.
 * One link per customer and month.
 */
export const statementLinks = pgTable(
  "statement_links",
  {
    id: id(),
    customerId: uuid()
      .notNull()
      .references(() => customers.id, restrict),
    periodFrom: date({ mode: "string" }).notNull(),
    periodTo: date({ mode: "string" }).notNull(),
    tokenHash: text().notNull().unique("statement_links_token_hash_uq"),
    expiresAt: timestamptz().notNull(),
    revokedAt: timestamptz(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("statement_links_period_uq").on(t.customerId, t.periodFrom, t.periodTo),
    check("statement_links_period_ck", sql`${t.periodTo} >= ${t.periodFrom}`),
  ],
);
