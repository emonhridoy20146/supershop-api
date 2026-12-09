import {
  ACCOUNT_TYPES,
  CASH_ACCOUNT_TYPES,
  CHEQUE_DIRECTIONS,
  CHEQUE_PARTY_TYPES,
  CHEQUE_STATUSES,
  EXPENSE_KINDS,
  JOB_RUN_STATUSES,
  OWNER_TRANSACTION_TYPES,
  SUPPLIER_PAYMENT_METHODS,
  type LoyaltyDayInput,
  type LoyaltyDayResult,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, paisaColumn, restrict, timestamptz, updatedAt } from "./columns";
import { files } from "./files";
import { transfers } from "./inventory";
import { branches } from "./org";
import { goodsReceipts } from "./purchasing";
import { suppliers } from "./suppliers";
import { users } from "./users";

export const accountType = pgEnum("account_type", ACCOUNT_TYPES);
export const cashAccountType = pgEnum("cash_account_type", CASH_ACCOUNT_TYPES);
export const chequeDirection = pgEnum("cheque_direction", CHEQUE_DIRECTIONS);
export const chequeStatus = pgEnum("cheque_status", CHEQUE_STATUSES);
export const chequePartyType = pgEnum("cheque_party_type", CHEQUE_PARTY_TYPES);
export const supplierPaymentMethod = pgEnum("supplier_payment_method", SUPPLIER_PAYMENT_METHODS);
export const expenseKind = pgEnum("expense_kind", EXPENSE_KINDS);
export const ownerTransactionType = pgEnum("owner_transaction_type", OWNER_TRANSACTION_TYPES);
export const jobRunStatus = pgEnum("job_run_status", JOB_RUN_STATUSES);

/** ACC-01: the chart of accounts (seeded, editable; system accounts cannot be removed). */
export const accounts = pgTable(
  "accounts",
  {
    id: id(),
    code: text().notNull().unique("accounts_code_uq"),
    name: text().notNull(),
    type: accountType().notNull(),
    parentId: uuid().references((): AnyPgColumn => accounts.id, restrict),
    /** Used by automatic postings (docs/07 §12): renamed, never deleted or retyped. */
    systemKey: text().unique("accounts_system_key_uq"),
    isActive: boolean().notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("accounts_parent_id_idx").on(t.parentId),
    index("accounts_created_by_idx").on(t.createdBy),
    index("accounts_updated_by_idx").on(t.updatedBy),
    check("accounts_code_ck", sql`${t.code} ~ '^[0-9]{3,8}$'`),
  ],
);

/** PAY-03: tills, branch safes, bank accounts and MFS wallets, each with its ledger account. */
export const cashAccounts = pgTable(
  "cash_accounts",
  {
    id: id(),
    /** Null: a company-level account (head-office bank). */
    branchId: uuid().references(() => branches.id, restrict),
    type: cashAccountType().notNull(),
    name: text().notNull(),
    accountNo: text(),
    bankName: text(),
    ledgerAccountId: uuid()
      .notNull()
      .references(() => accounts.id, restrict),
    isActive: boolean().notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    uniqueIndex("cash_accounts_branch_name_uq").on(
      sql`coalesce(${t.branchId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
      sql`lower(${t.name})`,
    ),
    index("cash_accounts_ledger_account_id_idx").on(t.ledgerAccountId),
    index("cash_accounts_created_by_idx").on(t.createdBy),
    index("cash_accounts_updated_by_idx").on(t.updatedBy),
  ],
);

/** PAY-03/04: money moved between cash accounts (a bank deposit is a till/safe → bank transfer). */
export const accountTransfers = pgTable(
  "account_transfers",
  {
    id: id(),
    number: text().notNull().unique("account_transfers_number_uq"),
    branchId: uuid().references(() => branches.id, restrict),
    fromAccountId: uuid()
      .notNull()
      .references(() => cashAccounts.id, restrict),
    toAccountId: uuid()
      .notNull()
      .references(() => cashAccounts.id, restrict),
    amountPaisa: paisaColumn().notNull(),
    businessDate: date({ mode: "string" }).notNull(),
    reference: text(),
    note: text(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("account_transfers_branch_idx").on(t.branchId, t.businessDate),
    index("account_transfers_from_account_id_idx").on(t.fromAccountId),
    index("account_transfers_to_account_id_idx").on(t.toAccountId),
    index("account_transfers_created_by_idx").on(t.createdBy),
    check("account_transfers_amount_ck", sql`${t.amountPaisa} > 0`),
    check("account_transfers_accounts_ck", sql`${t.fromAccountId} <> ${t.toAccountId}`),
  ],
);

/** PAY-06: the cheque register, issued and received. */
export const cheques = pgTable(
  "cheques",
  {
    id: id(),
    branchId: uuid().references(() => branches.id, restrict),
    direction: chequeDirection().notNull(),
    partyType: chequePartyType().notNull(),
    partyId: uuid(),
    partyName: text().notNull(),
    bank: text().notNull(),
    number: text().notNull(),
    amountPaisa: paisaColumn().notNull(),
    issueDate: date({ mode: "string" }).notNull(),
    dueDate: date({ mode: "string" }).notNull(),
    /** The shop's bank account it is drawn on (issued) or paid into (received). */
    cashAccountId: uuid().references(() => cashAccounts.id, restrict),
    status: chequeStatus().notNull().default("pending"),
    statusChangedAt: timestamptz(),
    statusNote: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("cheques_direction_bank_number_uq").on(t.direction, t.bank, t.number),
    index("cheques_branch_idx").on(t.branchId, t.dueDate),
    index("cheques_status_due_idx").on(t.status, t.dueDate),
    index("cheques_cash_account_id_idx").on(t.cashAccountId),
    index("cheques_created_by_idx").on(t.createdBy),
    index("cheques_updated_by_idx").on(t.updatedBy),
    check("cheques_amount_ck", sql`${t.amountPaisa} > 0`),
    check("cheques_dates_ck", sql`${t.dueDate} >= ${t.issueDate}`),
  ],
);

/**
 * ACC-02: one journal entry per posted document (unique source), never changed; a correction is
 * a reversing entry. Lines are in `journal_lines`.
 */
export const journalEntries = pgTable(
  "journal_entries",
  {
    id: id(),
    number: text().notNull().unique("journal_entries_number_uq"),
    businessDate: date({ mode: "string" }).notNull(),
    branchId: uuid().references(() => branches.id, restrict),
    /** The document it posts (`sale`, `goods_receipt`, `expense`, `manual` …). */
    sourceType: text().notNull(),
    sourceId: uuid(),
    memo: text(),
    reversalOfId: uuid().references((): AnyPgColumn => journalEntries.id, restrict),
    postedAt: createdAt(),
    postedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    uniqueIndex("journal_entries_source_uq")
      .on(t.sourceType, t.sourceId)
      .where(sql`${t.sourceId} is not null and ${t.reversalOfId} is null`),
    uniqueIndex("journal_entries_reversal_uq")
      .on(t.reversalOfId)
      .where(sql`${t.reversalOfId} is not null`),
    index("journal_entries_branch_date_idx").on(t.branchId, t.businessDate),
    index("journal_entries_posted_by_idx").on(t.postedBy),
    index("journal_entries_posted_at_idx").on(t.postedAt, t.id),
    index("journal_entries_date_idx").on(t.businessDate, t.id),
  ],
);

/**
 * Lines of a journal entry. **Partitioned by month on `created_at`** (back-dated documents keep
 * their business date on the entry); append-only; each entry balances (deferred trigger).
 */
export const journalLines = pgTable(
  "journal_lines",
  {
    id: uuid().notNull(),
    createdAt: createdAt(),
    journalEntryId: uuid()
      .notNull()
      .references(() => journalEntries.id, restrict),
    lineNo: smallint().notNull(),
    accountId: uuid()
      .notNull()
      .references(() => accounts.id, restrict),
    branchId: uuid().references(() => branches.id, restrict),
    businessDate: date({ mode: "string" }).notNull(),
    debitPaisa: paisaColumn().notNull().default(0),
    creditPaisa: paisaColumn().notNull().default(0),
    memo: text(),
    /** FIN-05: the cost centre (department) the line belongs to. */
    costCentreId: uuid(),
  },
  (t) => [
    primaryKey({ columns: [t.id, t.createdAt] }),
    index("journal_lines_cost_centre_idx").on(t.costCentreId, t.businessDate),
    index("journal_lines_entry_idx").on(t.journalEntryId),
    // 8.5 (D-242): the amounts ride in the key so a balance is an index-only scan.
    index("journal_lines_account_date_idx").on(
      t.accountId,
      t.businessDate,
      t.branchId,
      t.debitPaisa,
      t.creditPaisa,
    ),
    index("journal_lines_branch_date_idx").on(t.branchId, t.businessDate),
    check(
      "journal_lines_side_ck",
      sql`${t.debitPaisa} >= 0 and ${t.creditPaisa} >= 0 and (${t.debitPaisa} = 0) <> (${t.creditPaisa} = 0)`,
    ),
  ],
);

/** ACC-03: expense heads, each posting to an expense account. */
export const expenseCategories = pgTable(
  "expense_categories",
  {
    id: id(),
    name: text().notNull(),
    accountId: uuid()
      .notNull()
      .references(() => accounts.id, restrict),
    isActive: boolean().notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("expense_categories_name_uq").on(sql`lower(${t.name})`),
    index("expense_categories_account_id_idx").on(t.accountId),
  ],
);

/** ACC-03: rent, electricity, salaries that repeat each month. */
export const recurringExpenses = pgTable(
  "recurring_expenses",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    categoryId: uuid()
      .notNull()
      .references(() => expenseCategories.id, restrict),
    amountPaisa: paisaColumn().notNull(),
    dayOfMonth: smallint().notNull(),
    cashAccountId: uuid()
      .notNull()
      .references(() => cashAccounts.id, restrict),
    payee: text(),
    note: text(),
    isActive: boolean().notNull().default(true),
    lastGeneratedOn: date({ mode: "string" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("recurring_expenses_branch_id_idx").on(t.branchId),
    index("recurring_expenses_category_id_idx").on(t.categoryId),
    index("recurring_expenses_cash_account_id_idx").on(t.cashAccountId),
    index("recurring_expenses_created_by_idx").on(t.createdBy),
    index("recurring_expenses_updated_by_idx").on(t.updatedBy),
    check("recurring_expenses_amount_ck", sql`${t.amountPaisa} > 0`),
    check("recurring_expenses_day_ck", sql`${t.dayOfMonth} between 1 and 28`),
  ],
);

/** ACC-03, ACC-08: a paid expense (salary and staff advances included); posted, never changed. */
export const expenses = pgTable(
  "expenses",
  {
    id: id(),
    number: text().notNull().unique("expenses_number_uq"),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    kind: expenseKind().notNull().default("expense"),
    categoryId: uuid()
      .notNull()
      .references(() => expenseCategories.id, restrict),
    businessDate: date({ mode: "string" }).notNull(),
    amountPaisa: paisaColumn().notNull(),
    cashAccountId: uuid()
      .notNull()
      .references(() => cashAccounts.id, restrict),
    payee: text(),
    /** ACC-08: the staff member a salary or advance is for. */
    staffUserId: uuid().references(() => users.id, restrict),
    note: text(),
    attachmentFileId: uuid().references(() => files.id, restrict),
    /** FIN-05 (D-141): the department charged. */
    costCentreId: uuid(),
    recurringId: uuid().references(() => recurringExpenses.id, restrict),
    /** A reversed expense keeps its row; the reversal has its own journal entry. */
    reversedAt: timestamptz(),
    reversedBy: uuid().references(() => users.id, restrict),
    reversalReason: text(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("expenses_branch_date_idx").on(t.branchId, t.businessDate),
    index("expenses_category_id_idx").on(t.categoryId),
    index("expenses_cash_account_id_idx").on(t.cashAccountId),
    index("expenses_cost_centre_id_idx").on(t.costCentreId),
    index("expenses_staff_user_id_idx").on(t.staffUserId),
    index("expenses_attachment_file_id_idx").on(t.attachmentFileId),
    index("expenses_recurring_id_idx").on(t.recurringId),
    index("expenses_reversed_by_idx").on(t.reversedBy),
    index("expenses_created_by_idx").on(t.createdBy),
    uniqueIndex("expenses_recurring_date_uq")
      .on(t.recurringId, t.businessDate)
      .where(sql`${t.recurringId} is not null`),
    check("expenses_amount_ck", sql`${t.amountPaisa} > 0`),
    check("expenses_staff_ck", sql`${t.kind} = 'expense' or ${t.staffUserId} is not null`),
  ],
);

/** ACC-04: owner drawings and capital put in. */
export const ownerTransactions = pgTable(
  "owner_transactions",
  {
    id: id(),
    number: text().notNull().unique("owner_transactions_number_uq"),
    branchId: uuid().references(() => branches.id, restrict),
    type: ownerTransactionType().notNull(),
    cashAccountId: uuid()
      .notNull()
      .references(() => cashAccounts.id, restrict),
    amountPaisa: paisaColumn().notNull(),
    businessDate: date({ mode: "string" }).notNull(),
    note: text(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("owner_transactions_branch_idx").on(t.branchId, t.businessDate),
    index("owner_transactions_cash_account_id_idx").on(t.cashAccountId),
    index("owner_transactions_created_by_idx").on(t.createdBy),
    check("owner_transactions_amount_ck", sql`${t.amountPaisa} > 0`),
  ],
);

/** PAY-01: money paid to a supplier, allocated to bills or kept as an advance. */
export const supplierPayments = pgTable(
  "supplier_payments",
  {
    id: id(),
    number: text().notNull().unique("supplier_payments_number_uq"),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    businessDate: date({ mode: "string" }).notNull(),
    method: supplierPaymentMethod().notNull(),
    cashAccountId: uuid()
      .notNull()
      .references(() => cashAccounts.id, restrict),
    amountPaisa: paisaColumn().notNull(),
    /** Part not allocated to a bill: an advance, used by later bills. */
    unallocatedPaisa: paisaColumn().notNull().default(0),
    /** FIN-08 (D-142): VDS/TDS withheld; the cash paid is amount − withheld. */
    withheldPaisa: paisaColumn().notNull().default(0),
    reference: text(),
    chequeId: uuid().references(() => cheques.id, restrict),
    note: text(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
    /** A void (a wrong payment, a bounced or cancelled cheque) reverses it; nothing else changes. */
    voidedAt: timestamptz(),
    voidedBy: uuid().references(() => users.id, restrict),
    voidReason: text(),
  },
  (t) => [
    index("supplier_payments_voided_by_idx").on(t.voidedBy),
    check(
      "supplier_payments_void_ck",
      sql`num_nulls(${t.voidedAt}, ${t.voidedBy}, ${t.voidReason}) in (0, 3)`,
    ),
    index("supplier_payments_supplier_idx").on(t.supplierId, t.businessDate),
    index("supplier_payments_branch_idx").on(t.branchId, t.businessDate),
    index("supplier_payments_cash_account_id_idx").on(t.cashAccountId),
    index("supplier_payments_cheque_id_idx").on(t.chequeId),
    index("supplier_payments_created_by_idx").on(t.createdBy),
    check(
      "supplier_payments_amount_ck",
      sql`${t.amountPaisa} > 0 and ${t.unallocatedPaisa} between 0 and ${t.amountPaisa}`,
    ),
    check(
      "supplier_payments_cheque_ck",
      sql`(${t.method} = 'cheque') = (${t.chequeId} is not null)`,
    ),
  ],
);

export const supplierPaymentAllocations = pgTable(
  "supplier_payment_allocations",
  {
    id: id(),
    supplierPaymentId: uuid()
      .notNull()
      .references(() => supplierPayments.id, restrict),
    goodsReceiptId: uuid()
      .notNull()
      .references(() => goodsReceipts.id, restrict),
    amountPaisa: paisaColumn().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("supplier_payment_allocations_uq").on(t.supplierPaymentId, t.goodsReceiptId),
    index("supplier_payment_allocations_receipt_idx").on(t.goodsReceiptId),
    check("supplier_payment_allocations_amount_ck", sql`${t.amountPaisa} > 0`),
  ],
);

/** NTF-03: in-app notifications for one user or for a role at a branch. */
export const notifications = pgTable(
  "notifications",
  {
    id: id(),
    userId: uuid().references(() => users.id, restrict),
    roleKey: text(),
    branchId: uuid().references(() => branches.id, restrict),
    type: text().notNull(),
    title: text().notNull(),
    body: text(),
    link: text(),
    /** Data a screen needs to act on it (ids). */
    data: jsonb(),
    createdAt: createdAt(),
  },
  (t) => [
    index("notifications_user_idx").on(t.userId, t.createdAt),
    index("notifications_role_idx").on(t.roleKey, t.branchId, t.createdAt),
    index("notifications_branch_id_idx").on(t.branchId),
    check("notifications_audience_ck", sql`(${t.userId} is null) <> (${t.roleKey} is null)`),
  ],
);

/** Who has read a notification (a role notification is read per user). */
export const notificationReads = pgTable(
  "notification_reads",
  {
    notificationId: uuid()
      .notNull()
      .references(() => notifications.id, restrict),
    userId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    readAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.notificationId, t.userId] }),
    index("notification_reads_user_id_idx").on(t.userId),
  ],
);

/** OPS-01: one row per run of a background job. */
export const jobRuns = pgTable(
  "job_runs",
  {
    id: id(),
    job: text().notNull(),
    startedAt: createdAt(),
    finishedAt: timestamptz(),
    status: jobRunStatus().notNull().default("running"),
    attempt: integer().notNull().default(1),
    detail: jsonb(),
    /** OPS-02 (D-233): the id on the run's log lines and error reports. */
    correlationId: text(),
  },
  (t) => [
    index("job_runs_job_idx").on(t.job, t.startedAt),
    index("job_runs_correlation_idx").on(t.correlationId),
  ],
);

/**
 * D-159 (Q-ORG13): the buying entity pays the selling entity for an inter-company sale (a transfer
 * between branches of different legal entities). Append-only.
 */
export const intercompanySettlements = pgTable(
  "intercompany_settlements",
  {
    id: id(),
    transferId: uuid()
      .notNull()
      .references(() => transfers.id, restrict),
    /** The buyer's (paying) branch. */
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    sellerBranchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    amountPaisa: paisaColumn().notNull(),
    businessDate: date({ mode: "string" }).notNull(),
    fromCashAccountId: uuid()
      .notNull()
      .references(() => cashAccounts.id, restrict),
    toCashAccountId: uuid()
      .notNull()
      .references(() => cashAccounts.id, restrict),
    reference: text(),
    journalEntryId: uuid()
      .notNull()
      .references(() => journalEntries.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
  },
  (t) => [
    index("intercompany_settlements_transfer_idx").on(t.transferId, t.createdAt),
    index("intercompany_settlements_branch_id_idx").on(t.branchId),
    index("intercompany_settlements_seller_branch_id_idx").on(t.sellerBranchId),
    index("intercompany_settlements_from_cash_account_id_idx").on(t.fromCashAccountId),
    index("intercompany_settlements_to_cash_account_id_idx").on(t.toCashAccountId),
    index("intercompany_settlements_journal_entry_id_idx").on(t.journalEntryId),
    index("intercompany_settlements_created_by_idx").on(t.createdBy),
    check("intercompany_settlements_amount_ck", sql`${t.amountPaisa} > 0`),
  ],
);

/**
 * FIN-15 (D-205): one IFRS 15 measurement of the loyalty points liability per business day.
 * Append-only: a day is measured once; `journal_entry_id` is null when nothing moved.
 */
export const loyaltyLiabilityRuns = pgTable(
  "loyalty_liability_runs",
  {
    id: id(),
    businessDate: date({ mode: "string" }).notNull(),
    openingPoints: integer().notNull(),
    closingPoints: integer().notNull(),
    openingLiabilityPaisa: paisaColumn().notNull(),
    closingLiabilityPaisa: paisaColumn().notNull(),
    /** The day's points movements (`LoyaltyDayInput["movements"]`). */
    movements: jsonb().$type<LoyaltyDayInput["movements"]>().notNull(),
    /** The amounts booked (`LoyaltyDayResult` less the closing figures). */
    result: jsonb()
      .$type<Omit<LoyaltyDayResult, "closingPoints" | "closingLiabilityPaisa">>()
      .notNull(),
    expectedRedemptionBp: integer().notNull(),
    journalEntryId: uuid().references(() => journalEntries.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    uniqueIndex("loyalty_liability_runs_date_uq").on(t.businessDate),
    index("loyalty_liability_runs_journal_entry_idx").on(t.journalEntryId),
    index("loyalty_liability_runs_created_by_idx").on(t.createdBy),
    check(
      "loyalty_liability_runs_amounts_ck",
      sql`${t.openingPoints} >= 0 and ${t.closingPoints} >= 0 and ${t.openingLiabilityPaisa} >= 0 and ${t.closingLiabilityPaisa} >= 0 and ${t.expectedRedemptionBp} between 1 and 10000`,
    ),
  ],
);
