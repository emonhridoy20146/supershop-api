import {
  COMPLIANCE_REQUEST_STATUSES,
  SUPPLIER_ACCOUNT_TYPES,
  SUPPLIER_LEDGER_TYPES,
  type ComplianceChanges,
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
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { variantPacks, variants } from "./catalog";
import {
  createdAt,
  id,
  milliColumn,
  paisaColumn,
  restrict,
  timestamptz,
  updatedAt,
} from "./columns";
import { branches } from "./org";
import { users } from "./users";

export const supplierAccountType = pgEnum("supplier_account_type", SUPPLIER_ACCOUNT_TYPES);
export const supplierLedgerType = pgEnum("supplier_ledger_type", SUPPLIER_LEDGER_TYPES);

/** Supplier master (PUR-01). Company-wide; what is owed lives in `supplier_ledger`. */
export const suppliers = pgTable(
  "suppliers",
  {
    id: id(),
    code: text().notNull().unique("suppliers_code_uq"),
    name: text().notNull(),
    legalName: text(),
    contactPerson: text(),
    phone: text(),
    email: text(),
    address: text(),
    bin: text(),
    tin: text(),
    tradeLicenceNo: text(),
    /** FIN-18: the last day the supplier's PSR (proof of return submission) covers. */
    psrValidUntil: date({ mode: "string" }),
    /** SUP-14: licence numbers and expiries, kept by the supplier and verified by staff. */
    tradeLicenceExpiresOn: date({ mode: "string" }),
    bfsaRegNo: text(),
    bfsaExpiresOn: date({ mode: "string" }),
    bstiLicenceNo: text(),
    bstiExpiresOn: date({ mode: "string" }),
    /** 7.X1: wholesale drug licence; medicines are received only while it is in force. */
    drugLicenceNo: text(),
    drugLicenceExpiresOn: date({ mode: "string" }),
    paymentTermsDays: integer().notNull().default(0),
    notes: text(),
    portalShowStock: boolean().notNull().default(false),
    /** SUP-18 (D-211): the supplier sees the forecast and open order plan of its products. */
    portalShareForecast: boolean().notNull().default(false),
    /** SRM-09: supplies on consignment (its goods stay its own until sold). */
    isConsignment: boolean().notNull().default(false),
    /** D-159 (Q-SRM2): who bears consignment shrinkage, and the supplier's share when shared. */
    consignmentShrinkageBearer: text().notNull().default("store"),
    consignmentSupplierShareBp: integer().notNull().default(0),
    /** PUR-13: a farmer, onboarded without trade papers (D-148). */
    isFarmer: boolean().notNull().default(false),
    /** A farmer's national ID (masked in DTOs without `farm.manage`). */
    nidNo: text(),
    isActive: boolean().notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("suppliers_name_trgm_idx").using("gin", sql`${t.name} gin_trgm_ops`),
    index("suppliers_created_by_idx").on(t.createdBy),
    index("suppliers_updated_by_idx").on(t.updatedBy),
    check("suppliers_code_ck", sql`${t.code} ~ '^[A-Z0-9][A-Z0-9-]{1,11}$'`),
    check("suppliers_bin_ck", sql`${t.bin} ~ '^[0-9]{9}([0-9]{4})?$'`),
    check("suppliers_email_lower_ck", sql`${t.email} = lower(${t.email})`),
    check("suppliers_terms_ck", sql`${t.paymentTermsDays} between 0 and 365`),
  ],
);

/** Payout accounts: a bank account with its routing number (PAY-10) or a mobile wallet. */
export const supplierAccounts = pgTable(
  "supplier_accounts",
  {
    id: id(),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    type: supplierAccountType().notNull(),
    /** Bank name, or the MFS provider key. */
    provider: text().notNull(),
    branchName: text(),
    accountName: text().notNull(),
    accountNo: text().notNull(),
    routingNo: text(),
    isDefault: boolean().notNull().default(false),
    isActive: boolean().notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    uniqueIndex("supplier_accounts_default_uq")
      .on(t.supplierId)
      .where(sql`${t.isDefault} and ${t.isActive}`),
    uniqueIndex("supplier_accounts_account_uq")
      .on(t.supplierId, t.type, t.provider, t.accountNo)
      .where(sql`${t.isActive}`),
    index("supplier_accounts_supplier_id_idx").on(t.supplierId),
    index("supplier_accounts_created_by_idx").on(t.createdBy),
    index("supplier_accounts_updated_by_idx").on(t.updatedBy),
    check(
      "supplier_accounts_bank_ck",
      sql`${t.type} <> 'bank' or (${t.routingNo} ~ '^[0-9]{9}$' and ${t.branchName} is not null)`,
    ),
    check(
      "supplier_accounts_mfs_ck",
      sql`${t.type} <> 'mfs' or (${t.routingNo} is null and ${t.branchName} is null)`,
    ),
  ],
);

/** Which supplier sells which SKU, on what terms (PUR-02, PUR-10). Last cost is set by receipts. */
export const supplierProducts = pgTable(
  "supplier_products",
  {
    id: id(),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    supplierSku: text(),
    packId: uuid().references(() => variantPacks.id, restrict),
    minOrderMilli: milliColumn(),
    leadTimeDays: integer(),
    isPreferred: boolean().notNull().default(false),
    lastCostPaisa: paisaColumn(),
    lastCostAt: timestamptz(),
    isActive: boolean().notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("supplier_products_supplier_variant_uq").on(t.supplierId, t.variantId),
    uniqueIndex("supplier_products_preferred_uq")
      .on(t.variantId)
      .where(sql`${t.isPreferred} and ${t.isActive}`),
    index("supplier_products_variant_id_idx").on(t.variantId),
    index("supplier_products_pack_id_idx").on(t.packId),
    index("supplier_products_created_by_idx").on(t.createdBy),
    index("supplier_products_updated_by_idx").on(t.updatedBy),
    check("supplier_products_min_order_ck", sql`${t.minOrderMilli} > 0`),
    check("supplier_products_lead_time_ck", sql`${t.leadTimeDays} between 0 and 365`),
    check("supplier_products_last_cost_ck", sql`${t.lastCostPaisa} >= 0`),
  ],
);

/**
 * What is owed to suppliers. Append-only (trigger `supplier_ledger_append_only`): credit raises
 * the amount owed, debit lowers it; `balance_after_paisa` is the running balance of the supplier.
 */
export const supplierLedger = pgTable(
  "supplier_ledger",
  {
    id: id(),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    branchId: uuid().references(() => branches.id, restrict),
    businessDate: date({ mode: "string" }).notNull(),
    type: supplierLedgerType().notNull(),
    refType: text(),
    refId: uuid(),
    debitPaisa: paisaColumn().notNull().default(0),
    creditPaisa: paisaColumn().notNull().default(0),
    balanceAfterPaisa: paisaColumn().notNull(),
    note: text(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("supplier_ledger_supplier_idx").on(t.supplierId, t.createdAt, t.id),
    index("supplier_ledger_supplier_date_idx").on(t.supplierId, t.businessDate),
    index("supplier_ledger_branch_id_idx").on(t.branchId),
    // A document posts at most one entry of a type: retries cannot post twice.
    uniqueIndex("supplier_ledger_type_ref_uq")
      .on(t.type, t.refType, t.refId)
      .where(sql`${t.refId} is not null`),
    index("supplier_ledger_created_by_idx").on(t.createdBy),
    check(
      "supplier_ledger_amounts_ck",
      sql`${t.debitPaisa} >= 0 and ${t.creditPaisa} >= 0 and (${t.debitPaisa} = 0 or ${t.creditPaisa} = 0)`,
    ),
    check("supplier_ledger_ref_ck", sql`(${t.refType} is null) = (${t.refId} is null)`),
  ],
);

/** Cached balance per supplier; locked `FOR UPDATE` by every ledger write. */
export const supplierBalances = pgTable("supplier_balances", {
  supplierId: uuid()
    .primaryKey()
    .references(() => suppliers.id, restrict),
  balancePaisa: paisaColumn().notNull().default(0),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const complianceRequestStatus = pgEnum(
  "supplier_compliance_request_status",
  COMPLIANCE_REQUEST_STATUSES,
);

/**
 * SUP-14 (D-152): a supplier's request to change its compliance details (BIN, TIN, licences,
 * PSR). Staff verify it against the documents and approve (the supplier row changes) or reject.
 * One pending request per supplier.
 */
export const supplierComplianceRequests = pgTable(
  "supplier_compliance_requests",
  {
    id: id(),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    changes: jsonb().$type<ComplianceChanges>().notNull(),
    documentIds: jsonb().$type<string[]>().notNull().default([]),
    note: text(),
    status: complianceRequestStatus().notNull().default("submitted"),
    decisionNote: text(),
    decidedAt: timestamptz(),
    decidedBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("supplier_compliance_requests_pending_uq")
      .on(t.supplierId)
      .where(sql`${t.status} = 'submitted'`),
    index("supplier_compliance_requests_status_idx").on(t.status, t.createdAt),
    index("supplier_compliance_requests_decided_by_idx").on(t.decidedBy),
    index("supplier_compliance_requests_created_by_idx").on(t.createdBy),
  ],
);
