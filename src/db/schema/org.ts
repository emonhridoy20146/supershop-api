import { sql } from "drizzle-orm";
import {
  bigint,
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
import { createdAt, id, syncVersion, timestamptz, updatedAt, restrict } from "./columns";
import { files } from "./files";
import { users } from "./users";

export const terminalType = pgEnum("terminal_type", ["web", "desktop"]);
export const settingsScope = pgEnum("settings_scope", ["global", "branch"]);

/** Documents that take a number from `number_series` (docs/07-business-rules.md §6). */
export const documentType = pgEnum("document_type", [
  "sale",
  "sale_return",
  "purchase_order",
  "goods_receipt",
  "purchase_return",
  "supplier_payment",
  "customer_payment",
  "transfer",
  "adjustment",
  "stock_count",
  "repack",
  "destruction",
  "journal",
  "online_order",
]);

/** The business profile: exactly one row (ORG-01, ORG-05). */
export const business = pgTable(
  "business",
  {
    id: id(),
    name: text().notNull(),
    legalName: text(),
    logoFileId: uuid().references(() => files.id, restrict),
    address: text(),
    phone: text(),
    email: text(),
    website: text(),
    bin: text(),
    tin: text(),
    tradeLicenceNo: text(),
    vatRegistered: boolean().notNull().default(false),
    defaultVatRateBp: integer().notNull().default(1500),
    fiscalYearStartMonth: smallint().notNull().default(7),
    periodLockDate: date({ mode: "string" }),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    uniqueIndex("business_singleton_uq").on(sql`(true)`),
    index("business_logo_file_id_idx").on(t.logoFileId),
    index("business_updated_by_idx").on(t.updatedBy),
    check("business_default_vat_rate_bp_ck", sql`${t.defaultVatRateBp} between 0 and 10000`),
    check("business_fiscal_year_start_month_ck", sql`${t.fiscalYearStartMonth} between 1 and 12`),
  ],
);

/** Opening hours per weekday (0 = Sunday … 6 = Saturday), local Asia/Dhaka times. */
export interface OpeningHoursDay {
  day: number;
  closed: boolean;
  opens: string | null;
  closes: string | null;
}

export const branches = pgTable(
  "branches",
  {
    id: id(),
    code: text().notNull().unique("branches_code_uq"),
    name: text().notNull(),
    address: text(),
    phone: text(),
    email: text(),
    openingHours: jsonb().$type<OpeningHoursDay[]>().notNull().default([]),
    isActive: boolean().notNull().default(true),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("branches_created_by_idx").on(t.createdBy),
    index("branches_updated_by_idx").on(t.updatedBy),
    check("branches_code_ck", sql`${t.code} ~ '^[A-Z0-9]{2,4}$'`),
  ],
);

export const terminals = pgTable(
  "terminals",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    code: text().notNull(),
    name: text().notNull(),
    type: terminalType().notNull(),
    deviceKeyHash: text().unique("terminals_device_key_hash_uq"),
    registeredAt: timestamptz(),
    lastSeenAt: timestamptz(),
    lastSyncAt: timestamptz(),
    appVersion: text(),
    isActive: boolean().notNull().default(true),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("terminals_branch_id_code_uq").on(t.branchId, t.code),
    index("terminals_created_by_idx").on(t.createdBy),
    index("terminals_updated_by_idx").on(t.updatedBy),
    check("terminals_code_ck", sql`${t.code} ~ '^[A-Z0-9]{1,4}$'`),
  ],
);

/** Typed key/value settings; keys and value schemas are defined in `@supershop/shared`. */
export const settings = pgTable(
  "settings",
  {
    id: id(),
    scope: settingsScope().notNull(),
    branchId: uuid().references(() => branches.id, restrict),
    key: text().notNull(),
    value: jsonb().notNull(),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("settings_scope_branch_id_key_uq").on(t.scope, t.branchId, t.key).nullsNotDistinct(),
    index("settings_branch_id_idx").on(t.branchId),
    index("settings_updated_by_idx").on(t.updatedBy),
    check(
      "settings_scope_branch_ck",
      sql`(${t.scope} = 'global' and ${t.branchId} is null) or (${t.scope} = 'branch' and ${t.branchId} is not null)`,
    ),
  ],
);

/** Gapless per-branch (or per-terminal) document numbers; the row is locked while issuing. */
export const numberSeries = pgTable(
  "number_series",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    terminalId: uuid().references(() => terminals.id, restrict),
    docType: documentType().notNull(),
    prefix: text().notNull().default(""),
    nextNumber: bigint({ mode: "number" }).notNull().default(1),
    padding: smallint().notNull().default(6),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("number_series_branch_terminal_doc_type_uq")
      .on(t.branchId, t.terminalId, t.docType)
      .nullsNotDistinct(),
    index("number_series_terminal_id_idx").on(t.terminalId),
    index("number_series_updated_by_idx").on(t.updatedBy),
    check("number_series_prefix_ck", sql`${t.prefix} ~ '^[A-Z0-9]{0,6}$'`),
    check("number_series_next_number_ck", sql`${t.nextNumber} >= 1`),
    check("number_series_padding_ck", sql`${t.padding} between 4 and 10`),
  ],
);
