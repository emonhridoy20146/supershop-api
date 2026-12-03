/**
 * Advanced finance (FIN-01…20, phase 6; task 6.2): landed cost, fixed assets and depreciation in
 * two books, bank statements and reconciliation, budgets and cost centres, withholding (VDS/TDS),
 * loans and leases, fiscal years, branch petty cash.
 */
import {
  BANK_LINE_STATUSES,
  DEPRECIATION_BOOKS,
  DEPRECIATION_METHODS,
  FISCAL_YEAR_STATUSES,
  FIXED_ASSET_STATUSES,
  LANDED_COST_BASES,
  LANDED_COST_TYPES,
  LEASE_STATUSES,
  LOAN_TYPES,
  ADVANCE_TAX_KINDS,
  PETTY_CASH_ENTRY_TYPES,
  WITHHOLDING_TYPES,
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
  smallint,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { accounts, cashAccounts, journalEntries, supplierPayments } from "./accounting";
import {
  createdAt,
  id,
  milliColumn,
  paisaColumn,
  restrict,
  timestamptz,
  updatedAt,
} from "./columns";
import { files } from "./files";
import { branches } from "./org";
import { goodsReceiptItems, goodsReceipts } from "./purchasing";
import { suppliers } from "./suppliers";
import { users } from "./users";

export const landedCostType = pgEnum("landed_cost_type", LANDED_COST_TYPES);
export const landedCostBasis = pgEnum("landed_cost_basis", LANDED_COST_BASES);
export const depreciationMethod = pgEnum("depreciation_method", DEPRECIATION_METHODS);
export const depreciationBook = pgEnum("depreciation_book", DEPRECIATION_BOOKS);
export const fixedAssetStatus = pgEnum("fixed_asset_status", FIXED_ASSET_STATUSES);
export const bankLineStatus = pgEnum("bank_line_status", BANK_LINE_STATUSES);
export const withholdingType = pgEnum("withholding_type", WITHHOLDING_TYPES);
export const loanType = pgEnum("loan_type", LOAN_TYPES);
export const fiscalYearStatus = pgEnum("fiscal_year_status", FISCAL_YEAR_STATUSES);
export const pettyCashEntryType = pgEnum("petty_cash_entry_type", PETTY_CASH_ENTRY_TYPES);

/** FIN-01: a charge on a receipt (freight, labour …) spread over its lines. Posted, immutable. */
export const landedCosts = pgTable(
  "landed_costs",
  {
    id: id(),
    goodsReceiptId: uuid()
      .notNull()
      .references(() => goodsReceipts.id, restrict),
    type: landedCostType().notNull(),
    basis: landedCostBasis().notNull(),
    amountPaisa: paisaColumn().notNull(),
    /** The party billed for it (a transporter, a clearing agent); null = paid in cash. */
    supplierId: uuid().references(() => suppliers.id, restrict),
    reference: text(),
    /** D-138: the bill's date (journal and supplier ledger). */
    businessDate: date({ mode: "string" }).notNull(),
    journalEntryId: uuid().references(() => journalEntries.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
  },
  (t) => [
    index("landed_costs_goods_receipt_idx").on(t.goodsReceiptId),
    index("landed_costs_supplier_id_idx").on(t.supplierId),
    index("landed_costs_journal_entry_id_idx").on(t.journalEntryId),
    index("landed_costs_created_by_idx").on(t.createdBy),
    check("landed_costs_amount_ck", sql`${t.amountPaisa} > 0`),
  ],
);

export const landedCostLines = pgTable(
  "landed_cost_lines",
  {
    id: id(),
    landedCostId: uuid()
      .notNull()
      .references(() => landedCosts.id, restrict),
    goodsReceiptItemId: uuid()
      .notNull()
      .references(() => goodsReceiptItems.id, restrict),
    amountPaisa: paisaColumn().notNull(),
    /** D-138: the line's units still received (net of returns) when the cost was spread. */
    qtyMilli: milliColumn().notNull(),
    /** D-138: the part carried into stock (average cost); the rest went to COGS. */
    capitalisedPaisa: paisaColumn().notNull(),
  },
  (t) => [
    unique("landed_cost_lines_uq").on(t.landedCostId, t.goodsReceiptItemId),
    index("landed_cost_lines_goods_receipt_item_id_idx").on(t.goodsReceiptItemId),
    check(
      "landed_cost_lines_amount_ck",
      sql`${t.amountPaisa} >= 0 and ${t.capitalisedPaisa} >= 0 and ${t.capitalisedPaisa} <= ${t.amountPaisa}`,
    ),
  ],
);

/** FIN-02 */
export const fixedAssets = pgTable(
  "fixed_assets",
  {
    id: id(),
    code: text().notNull().unique("fixed_assets_code_uq"),
    name: text().notNull(),
    category: text().notNull(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    acquiredOn: date({ mode: "string" }).notNull(),
    costPaisa: paisaColumn().notNull(),
    salvagePaisa: paisaColumn().notNull().default(0),
    /** Accounting book. */
    method: depreciationMethod().notNull(),
    lifeMonths: integer().notNull(),
    /** Reducing balance: yearly rate in basis points. */
    rateBp: integer(),
    /** FIN-14: tax book (Income Tax Act rates), and the cost the tax book may depreciate. */
    taxMethod: depreciationMethod(),
    taxRateBp: integer(),
    taxCostCapPaisa: paisaColumn(),
    assetAccountId: uuid()
      .notNull()
      .references(() => accounts.id, restrict),
    status: fixedAssetStatus().notNull().default("active"),
    disposedOn: date({ mode: "string" }),
    disposalProceedsPaisa: paisaColumn(),
    serialNo: text(),
    note: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("fixed_assets_branch_idx").on(t.branchId, t.status),
    index("fixed_assets_asset_account_id_idx").on(t.assetAccountId),
    index("fixed_assets_created_by_idx").on(t.createdBy),
    index("fixed_assets_updated_by_idx").on(t.updatedBy),
    check(
      "fixed_assets_amounts_ck",
      sql`${t.costPaisa} > 0 and ${t.salvagePaisa} between 0 and ${t.costPaisa} and ${t.lifeMonths} between 1 and 1200`,
    ),
    check(
      "fixed_assets_rate_ck",
      sql`(${t.method} = 'reducing_balance') = (${t.rateBp} is not null) and (${t.rateBp} is null or ${t.rateBp} between 1 and 10000)`,
    ),
    check("fixed_assets_disposal_ck", sql`(${t.status} = 'active') = (${t.disposedOn} is null)`),
  ],
);

/** FIN-02/14: one depreciation run of a period and book. Posted, immutable. */
export const depreciationRuns = pgTable(
  "depreciation_runs",
  {
    id: id(),
    book: depreciationBook().notNull(),
    /** `YYYY-MM` */
    period: text().notNull(),
    totalPaisa: paisaColumn().notNull(),
    journalEntryId: uuid().references(() => journalEntries.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
  },
  (t) => [
    unique("depreciation_runs_period_uq").on(t.book, t.period),
    index("depreciation_runs_journal_entry_id_idx").on(t.journalEntryId),
    index("depreciation_runs_created_by_idx").on(t.createdBy),
    check("depreciation_runs_period_ck", sql`${t.period} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
  ],
);

export const depreciationLines = pgTable(
  "depreciation_lines",
  {
    id: id(),
    runId: uuid()
      .notNull()
      .references(() => depreciationRuns.id, restrict),
    assetId: uuid()
      .notNull()
      .references(() => fixedAssets.id, restrict),
    amountPaisa: paisaColumn().notNull(),
    /** Book value after this period. */
    bookValuePaisa: paisaColumn().notNull(),
  },
  (t) => [
    unique("depreciation_lines_uq").on(t.runId, t.assetId),
    index("depreciation_lines_asset_idx").on(t.assetId),
    check("depreciation_lines_ck", sql`${t.amountPaisa} >= 0 and ${t.bookValuePaisa} >= 0`),
  ],
);

/** FIN-03: an imported bank statement of a bank cash account. */
export const bankStatements = pgTable(
  "bank_statements",
  {
    id: id(),
    cashAccountId: uuid()
      .notNull()
      .references(() => cashAccounts.id, restrict),
    periodFrom: date({ mode: "string" }).notNull(),
    periodTo: date({ mode: "string" }).notNull(),
    openingPaisa: paisaColumn().notNull(),
    closingPaisa: paisaColumn().notNull(),
    fileId: uuid().references(() => files.id, restrict),
    importedAt: timestamptz().notNull().defaultNow(),
    importedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    reconciledAt: timestamptz(),
    reconciledBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("bank_statements_account_idx").on(t.cashAccountId, t.periodTo),
    index("bank_statements_file_id_idx").on(t.fileId),
    index("bank_statements_imported_by_idx").on(t.importedBy),
    index("bank_statements_reconciled_by_idx").on(t.reconciledBy),
    check("bank_statements_period_ck", sql`${t.periodTo} >= ${t.periodFrom}`),
  ],
);

export const bankStatementLines = pgTable(
  "bank_statement_lines",
  {
    id: id(),
    statementId: uuid()
      .notNull()
      .references(() => bankStatements.id, restrict),
    lineNo: integer().notNull(),
    valueDate: date({ mode: "string" }).notNull(),
    description: text().notNull(),
    reference: text(),
    /** Money in is positive, money out negative. */
    amountPaisa: paisaColumn().notNull(),
    balancePaisa: paisaColumn(),
    status: bankLineStatus().notNull().default("unmatched"),
    matchedRefType: text(),
    matchedRefId: uuid(),
    matchedAt: timestamptz(),
    matchedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("bank_statement_lines_uq").on(t.statementId, t.lineNo),
    index("bank_statement_lines_match_idx").on(t.matchedRefType, t.matchedRefId),
    /** D-140: a book line is matched to one statement line at most. */
    uniqueIndex("bank_statement_lines_matched_uq")
      .on(t.matchedRefType, t.matchedRefId)
      .where(sql`${t.status} = 'matched'`),
    index("bank_statement_lines_matched_by_idx").on(t.matchedBy),
    check("bank_statement_lines_amount_ck", sql`${t.amountPaisa} <> 0`),
    check(
      "bank_statement_lines_match_ck",
      sql`(${t.status} = 'matched') = (${t.matchedRefType} is not null and ${t.matchedRefId} is not null)`,
    ),
  ],
);

/** FIN-05 */
export const costCentres = pgTable(
  "cost_centres",
  {
    id: id(),
    code: text().notNull().unique("cost_centres_code_uq"),
    name: text().notNull(),
    branchId: uuid().references(() => branches.id, restrict),
    isActive: boolean().notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("cost_centres_branch_id_idx").on(t.branchId),
    check("cost_centres_code_ck", sql`${t.code} ~ '^[A-Z0-9-]{2,12}$'`),
  ],
);

/** FIN-04: a budget amount per account, branch (or all), cost centre (or none) and month. */
export const budgets = pgTable(
  "budgets",
  {
    id: id(),
    fiscalYear: integer().notNull(),
    month: smallint().notNull(),
    accountId: uuid()
      .notNull()
      .references(() => accounts.id, restrict),
    branchId: uuid().references(() => branches.id, restrict),
    costCentreId: uuid().references(() => costCentres.id, restrict),
    amountPaisa: paisaColumn().notNull(),
    updatedAt: updatedAt(),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    uniqueIndex("budgets_uq").on(
      t.fiscalYear,
      t.month,
      t.accountId,
      sql`coalesce(${t.branchId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
      sql`coalesce(${t.costCentreId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
    ),
    index("budgets_account_id_idx").on(t.accountId),
    index("budgets_branch_id_idx").on(t.branchId),
    index("budgets_cost_centre_id_idx").on(t.costCentreId),
    index("budgets_updated_by_idx").on(t.updatedBy),
    check("budgets_ck", sql`${t.month} between 1 and 12 and ${t.fiscalYear} between 2000 and 2200`),
  ],
);

/** FIN-08/18/19: when and at what rate VAT (VDS) or tax (TDS) is withheld at source. */
export const withholdingRules = pgTable(
  "withholding_rules",
  {
    id: id(),
    type: withholdingType().notNull(),
    name: text().notNull(),
    rateBp: integer().notNull(),
    /** Higher rate when the supplier has no PSR / TIN, or is paid outside a bank (FIN-18). */
    higherRateBp: integer(),
    /** What it applies to: a supplier, a service head, rent …, and the threshold. */
    appliesTo: jsonb().$type<Record<string, unknown>>().notNull(),
    thresholdPaisa: paisaColumn().notNull().default(0),
    payableAccountId: uuid()
      .notNull()
      .references(() => accounts.id, restrict),
    validFrom: date({ mode: "string" }).notNull(),
    validTo: date({ mode: "string" }),
    isActive: boolean().notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("withholding_rules_type_idx").on(t.type, t.isActive),
    index("withholding_rules_payable_account_id_idx").on(t.payableAccountId),
    check(
      "withholding_rules_rate_ck",
      sql`${t.rateBp} between 0 and 10000 and (${t.higherRateBp} is null or ${t.higherRateBp} between ${t.rateBp} and 10000)`,
    ),
  ],
);

/** An amount withheld from a supplier payment, with its certificate and deposit. */
export const withholdings = pgTable(
  "withholdings",
  {
    id: id(),
    type: withholdingType().notNull(),
    ruleId: uuid()
      .notNull()
      .references(() => withholdingRules.id, restrict),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    supplierPaymentId: uuid().references(() => supplierPayments.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    businessDate: date({ mode: "string" }).notNull(),
    basePaisa: paisaColumn().notNull(),
    rateBp: integer().notNull(),
    amountPaisa: paisaColumn().notNull(),
    /** Mushak-6.6 (VDS) or the tax deduction certificate number. */
    certificateNo: text().unique("withholdings_certificate_no_uq"),
    depositDueOn: date({ mode: "string" }).notNull(),
    depositedOn: date({ mode: "string" }),
    challanNo: text(),
    /** D-142: set when the supplier payment it came from is voided. */
    voidedAt: timestamptz(),
    createdAt: createdAt(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
  },
  (t) => [
    index("withholdings_supplier_idx").on(t.supplierId, t.businessDate),
    index("withholdings_due_idx").on(t.depositDueOn),
    index("withholdings_rule_id_idx").on(t.ruleId),
    index("withholdings_supplier_payment_id_idx").on(t.supplierPaymentId),
    index("withholdings_branch_id_idx").on(t.branchId),
    index("withholdings_created_by_idx").on(t.createdBy),
    check(
      "withholdings_ck",
      sql`${t.basePaisa} >= 0 and ${t.amountPaisa} >= 0 and ${t.rateBp} between 0 and 10000`,
    ),
  ],
);

/** FIN-09/13: a loan, owner financing or lease, with its repayment schedule. */
export const loans = pgTable(
  "loans",
  {
    id: id(),
    code: text().notNull().unique("loans_code_uq"),
    type: loanType().notNull(),
    lender: text().notNull(),
    branchId: uuid().references(() => branches.id, restrict),
    principalPaisa: paisaColumn().notNull(),
    rateBp: integer().notNull(),
    startOn: date({ mode: "string" }).notNull(),
    termMonths: integer().notNull(),
    /** D-159 (Q-FIN1): `emi` or `equal_principal`. */
    repaymentMethod: text().notNull().default("emi"),
    liabilityAccountId: uuid()
      .notNull()
      .references(() => accounts.id, restrict),
    isActive: boolean().notNull().default(true),
    note: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("loans_branch_id_idx").on(t.branchId),
    index("loans_liability_account_id_idx").on(t.liabilityAccountId),
    index("loans_created_by_idx").on(t.createdBy),
    check(
      "loans_ck",
      sql`${t.principalPaisa} > 0 and ${t.rateBp} between 0 and 10000 and ${t.termMonths} between 1 and 600`,
    ),
  ],
);

export const loanSchedule = pgTable(
  "loan_schedule",
  {
    id: id(),
    loanId: uuid()
      .notNull()
      .references(() => loans.id, restrict),
    installmentNo: integer().notNull(),
    dueOn: date({ mode: "string" }).notNull(),
    principalPaisa: paisaColumn().notNull(),
    interestPaisa: paisaColumn().notNull(),
    paidAt: timestamptz(),
    journalEntryId: uuid().references(() => journalEntries.id, restrict),
  },
  (t) => [
    unique("loan_schedule_uq").on(t.loanId, t.installmentNo),
    index("loan_schedule_due_idx").on(t.dueOn),
    index("loan_schedule_journal_entry_id_idx").on(t.journalEntryId),
    check("loan_schedule_ck", sql`${t.principalPaisa} >= 0 and ${t.interestPaisa} >= 0`),
  ],
);

/** FIN-10 */
export const fiscalYears = pgTable(
  "fiscal_years",
  {
    id: id(),
    startOn: date({ mode: "string" }).notNull().unique("fiscal_years_start_uq"),
    endOn: date({ mode: "string" }).notNull(),
    status: fiscalYearStatus().notNull().default("open"),
    closingEntryId: uuid().references(() => journalEntries.id, restrict),
    closedAt: timestamptz(),
    closedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("fiscal_years_closing_entry_id_idx").on(t.closingEntryId),
    index("fiscal_years_closed_by_idx").on(t.closedBy),
    check("fiscal_years_ck", sql`${t.endOn} > ${t.startOn}`),
    check("fiscal_years_closed_ck", sql`(${t.status} = 'closed') = (${t.closedAt} is not null)`),
  ],
);

/** FIN-11: a branch's petty cash imprest — a fixed float kept in a cash account. */
export const pettyCashFloats = pgTable(
  "petty_cash_floats",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    cashAccountId: uuid()
      .notNull()
      .unique("petty_cash_floats_account_uq")
      .references(() => cashAccounts.id, restrict),
    imprestPaisa: paisaColumn().notNull(),
    custodianId: uuid().references(() => users.id, restrict),
    isActive: boolean().notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("petty_cash_floats_branch_id_idx").on(t.branchId),
    index("petty_cash_floats_custodian_id_idx").on(t.custodianId),
    check("petty_cash_floats_ck", sql`${t.imprestPaisa} > 0`),
  ],
);

/** Every petty-cash top-up, spend and return. Append-only. */
export const pettyCashEntries = pgTable(
  "petty_cash_entries",
  {
    id: id(),
    floatId: uuid()
      .notNull()
      .references(() => pettyCashFloats.id, restrict),
    type: pettyCashEntryType().notNull(),
    businessDate: date({ mode: "string" }).notNull(),
    /** Signed: top-ups and returns in, spends out. */
    amountPaisa: paisaColumn().notNull(),
    accountId: uuid().references(() => accounts.id, restrict),
    description: text().notNull(),
    receiptFileId: uuid().references(() => files.id, restrict),
    journalEntryId: uuid().references(() => journalEntries.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
  },
  (t) => [
    index("petty_cash_entries_float_idx").on(t.floatId, t.businessDate),
    index("petty_cash_entries_account_id_idx").on(t.accountId),
    index("petty_cash_entries_receipt_file_id_idx").on(t.receiptFileId),
    index("petty_cash_entries_journal_entry_id_idx").on(t.journalEntryId),
    index("petty_cash_entries_created_by_idx").on(t.createdBy),
    check("petty_cash_entries_amount_ck", sql`${t.amountPaisa} <> 0`),
  ],
);

/**
 * FIN-01 weight basis: the weight of a receipt line as entered at allocation (the catalog does not
 * hold weights), in grams × 1000.
 */
export const landedCostWeights = pgTable(
  "landed_cost_weights",
  {
    goodsReceiptItemId: uuid()
      .primaryKey()
      .references(() => goodsReceiptItems.id, restrict),
    weightMilli: milliColumn().notNull(),
  },
  (t) => [check("landed_cost_weights_ck", sql`${t.weightMilli} > 0`)],
);

// FIN-13 (D-150): leases under IFRS 16 ------------------------------------------------------------

export const leaseStatus = pgEnum("lease_status", LEASE_STATUSES);

export const leases = pgTable(
  "leases",
  {
    id: id(),
    code: text().notNull().unique("leases_code_uq"),
    description: text().notNull(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    landlordId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    startOn: date({ mode: "string" }).notNull(),
    termMonths: integer().notNull(),
    monthlyRentPaisa: paisaColumn().notNull(),
    discountRateBp: integer().notNull(),
    presentValuePaisa: paisaColumn().notNull(),
    /** D-159 (Q-FIN13): rent in `arrears` (end of month) or `advance` (start of month). */
    rentTiming: text().notNull().default("arrears"),
    /** D-159 (Q-FIN13): agreed rent increases ({ everyMonths, percentBp }). */
    escalation: jsonb().$type<{ everyMonths: number; percentBp: number }>(),
    /** Right-of-use asset added (or taken off) by renewals. */
    remeasurementPaisa: paisaColumn().notNull().default(0),
    terminatedOn: date({ mode: "string" }),
    status: leaseStatus().notNull().default("active"),
    note: text(),
    /** The recognition entry: Dr right-of-use assets / Cr lease liabilities. */
    journalEntryId: uuid().references(() => journalEntries.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
  },
  (t) => [
    index("leases_branch_id_idx").on(t.branchId),
    index("leases_landlord_id_idx").on(t.landlordId),
    index("leases_journal_entry_id_idx").on(t.journalEntryId),
    index("leases_created_by_idx").on(t.createdBy),
    check("leases_term_ck", sql`${t.termMonths} between 2 and 720`),
    check("leases_rent_timing_ck", sql`${t.rentTiming} in ('arrears', 'advance')`),
    check("leases_rent_ck", sql`${t.monthlyRentPaisa} > 0 and ${t.presentValuePaisa} > 0`),
    check("leases_rate_ck", sql`${t.discountRateBp} between 0 and 5000`),
  ],
);

/** The schedule, fixed when the lease is recorded; each month is booked once, in order. */
/** D-159 (Q-FIN13): renewals (re-measurements) and early terminations of a lease. */
export const leaseChanges = pgTable(
  "lease_changes",
  {
    id: id(),
    leaseId: uuid()
      .notNull()
      .references(() => leases.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    kind: text().notNull(),
    effectiveMonth: text().notNull(),
    liabilityBeforePaisa: paisaColumn().notNull(),
    liabilityAfterPaisa: paisaColumn().notNull(),
    rightOfUseAdjustmentPaisa: paisaColumn().notNull().default(0),
    penaltyPaisa: paisaColumn().notNull().default(0),
    gainPaisa: paisaColumn().notNull().default(0),
    reason: text().notNull(),
    details: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    journalEntryId: uuid().references(() => journalEntries.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
  },
  (t) => [
    index("lease_changes_lease_idx").on(t.leaseId, t.createdAt),
    index("lease_changes_branch_id_idx").on(t.branchId),
    index("lease_changes_journal_entry_id_idx").on(t.journalEntryId),
    index("lease_changes_created_by_idx").on(t.createdBy),
    check("lease_changes_kind_ck", sql`${t.kind} in ('renewal', 'termination')`),
  ],
);

export const leaseMonths = pgTable(
  "lease_months",
  {
    id: id(),
    leaseId: uuid()
      .notNull()
      .references(() => leases.id, restrict),
    monthNo: integer().notNull(),
    /** `YYYY-MM` */
    month: text().notNull(),
    openingPaisa: paisaColumn().notNull(),
    interestPaisa: paisaColumn().notNull(),
    rentPaisa: paisaColumn().notNull(),
    principalPaisa: paisaColumn().notNull(),
    closingPaisa: paisaColumn().notNull(),
    depreciationPaisa: paisaColumn().notNull(),
    bookedAt: timestamptz(),
    journalEntryId: uuid().references(() => journalEntries.id, restrict),
  },
  (t) => [
    unique("lease_months_uq").on(t.leaseId, t.monthNo),
    unique("lease_months_month_uq").on(t.leaseId, t.month),
    index("lease_months_journal_entry_id_idx").on(t.journalEntryId),
  ],
);

// FIN-20 (D-150): advance tax collected by suppliers ---------------------------------------------

export const advanceTaxKind = pgEnum("advance_tax_kind", ADVANCE_TAX_KINDS);

export const advanceTaxEntries = pgTable(
  "advance_tax_entries",
  {
    id: id(),
    kind: advanceTaxKind().notNull(),
    businessDate: date({ mode: "string" }).notNull(),
    supplierId: uuid().references(() => suppliers.id, restrict),
    branchId: uuid().references(() => branches.id, restrict),
    goodsReceiptId: uuid(),
    amountPaisa: paisaColumn().notNull(),
    reference: text().notNull(),
    note: text(),
    journalEntryId: uuid()
      .notNull()
      .references(() => journalEntries.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
  },
  (t) => [
    index("advance_tax_entries_kind_date_idx").on(t.kind, t.businessDate),
    index("advance_tax_entries_supplier_id_idx").on(t.supplierId),
    index("advance_tax_entries_branch_id_idx").on(t.branchId),
    index("advance_tax_entries_journal_entry_id_idx").on(t.journalEntryId),
    index("advance_tax_entries_created_by_idx").on(t.createdBy),
    check("advance_tax_entries_amount_ck", sql`${t.amountPaisa} > 0`),
    check(
      "advance_tax_entries_kind_ck",
      sql`(${t.kind} = 'collected') = (${t.supplierId} is not null)`,
    ),
  ],
);
