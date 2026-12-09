import {
  BRANCH_FORMATS,
  BRANCH_TYPES,
  BRANCH_SIZE_CLASSES,
  SENSITIVE_SITES,
  DOCUMENT_TYPES,
  VAT_REGISTRATION_TYPES,
  TERMINAL_TYPE_VALUES,
  type GeoPoint,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  date,
  foreignKey,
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

export const terminalType = pgEnum("terminal_type", TERMINAL_TYPE_VALUES);
export const sensitiveSite = pgEnum("sensitive_site", SENSITIVE_SITES);
export const branchFormat = pgEnum("branch_format", BRANCH_FORMATS);
export const branchSizeClass = pgEnum("branch_size_class", BRANCH_SIZE_CLASSES);
export const vatRegistrationType = pgEnum("vat_registration_type", VAT_REGISTRATION_TYPES);
export const settingsScope = pgEnum("settings_scope", ["global", "branch"]);

/** Documents that take a number from `number_series` (docs/07-business-rules.md §6). */
export const documentType = pgEnum("document_type", DOCUMENT_TYPES);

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
    /** ONL-34: Digital Business Identity number (online sellers). */
    dbid: text(),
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

/** Planned staff per position (ORG-10). */
export interface StaffingTemplateRow {
  position: string;
  headcount: number;
}

/**
 * Regions/areas grouping branches (ORG-11), at most three levels deep. `depth` is 1 for a
 * top-level region and is kept by the service when a region moves.
 */
export const regions = pgTable(
  "regions",
  {
    id: id(),
    code: text().notNull().unique("regions_code_uq"),
    name: text().notNull(),
    description: text(),
    parentId: uuid().references((): AnyPgColumn => regions.id, restrict),
    depth: smallint().notNull(),
    isActive: boolean().notNull().default(true),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    uniqueIndex("regions_name_lower_uq").on(sql`lower(${t.name})`),
    index("regions_parent_id_idx").on(t.parentId),
    index("regions_created_by_idx").on(t.createdBy),
    index("regions_updated_by_idx").on(t.updatedBy),
    check("regions_code_ck", sql`${t.code} ~ '^[A-Z0-9]{2,8}$'`),
    check("regions_depth_ck", sql`${t.depth} between 1 and 3`),
    check("regions_parent_ck", sql`${t.parentId} is null or ${t.parentId} <> ${t.id}`),
  ],
);

/**
 * ORG-13 (D-146): companies of one owner, each with its own BIN and VAT route; every branch
 * belongs to one. The default (main) entity's identity is the business profile; a branch inserted
 * without an entity gets the default one (trigger, migration 0078).
 */
export const legalEntities = pgTable(
  "legal_entities",
  {
    id: id(),
    code: text().notNull().unique("legal_entities_code_uq"),
    name: text().notNull(),
    legalName: text(),
    bin: text(),
    tin: text(),
    tradeLicenceNo: text(),
    address: text(),
    phone: text(),
    vatRegistered: boolean().notNull().default(false),
    isDefault: boolean().notNull().default(false),
    isActive: boolean().notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    uniqueIndex("legal_entities_default_uq")
      .on(t.isDefault)
      .where(sql`${t.isDefault}`),
    uniqueIndex("legal_entities_bin_uq")
      .on(t.bin)
      .where(sql`${t.bin} is not null`),
    uniqueIndex("legal_entities_name_lower_uq").on(sql`lower(${t.name})`),
    index("legal_entities_created_by_idx").on(t.createdBy),
    index("legal_entities_updated_by_idx").on(t.updatedBy),
    check("legal_entities_code_ck", sql`${t.code} ~ '^[A-Z0-9]{2,8}$'`),
    check("legal_entities_bin_ck", sql`${t.bin} ~ '^[0-9]{9}([0-9]{4})?$'`),
    check("legal_entities_default_active_ck", sql`not ${t.isDefault} or ${t.isActive}`),
  ],
);

/** WMS-01 */
export const branchType = pgEnum("branch_type", BRANCH_TYPES);

export const branches = pgTable(
  "branches",
  {
    id: id(),
    code: text().notNull().unique("branches_code_uq"),
    name: text().notNull(),
    address: text(),
    /** INT-11 (D-171): the shop's pin, for distances to customers and courier pickups. */
    location: jsonb().$type<GeoPoint>(),
    phone: text(),
    email: text(),
    openingHours: jsonb().$type<OpeningHoursDay[]>().notNull().default([]),
    isActive: boolean().notNull().default(true),
    // Profile (ORG-10)
    regionId: uuid().references(() => regions.id, restrict),
    /** ORG-13: set to the default entity on insert when not given (trigger). */
    legalEntityId: uuid()
      .notNull()
      .default(sql`null`)
      .references(() => legalEntities.id, restrict),
    format: branchFormat(),
    sizeClass: branchSizeClass(),
    sellingAreaSqft: integer(),
    hasFreshSection: boolean().notNull().default(false),
    counterCount: smallint().notNull().default(0),
    staffingTemplate: jsonb().$type<StaffingTemplateRow[]>().notNull().default([]),
    // VAT (ORG-12)
    bin: text(),
    vatRegistrationType: vatRegistrationType(),
    vatRegisteredAddress: text(),
    invoicePrefix: text().notNull().default(""),
    // 8 pm closing rule (ORG-15)
    closingRuleExempt: boolean().notNull().default(false),
    closingRuleExemptionRef: text(),
    closingRuleExemptUntil: date({ mode: "string" }),
    // Tobacco rule (CAT-21): near a school, hospital or playground, no tobacco is sold.
    nearSensitiveSite: sensitiveSite(),
    /** WMS-01: a warehouse (DC) holds stock but has no tills. */
    type: branchType().notNull().default("store"),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("branches_created_by_idx").on(t.createdBy),
    index("branches_updated_by_idx").on(t.updatedBy),
    index("branches_region_id_idx").on(t.regionId),
    index("branches_legal_entity_id_idx").on(t.legalEntityId),
    check("branches_code_ck", sql`${t.code} ~ '^[A-Z0-9]{2,4}$'`),
    check("branches_invoice_prefix_ck", sql`${t.invoicePrefix} ~ '^[A-Z0-9]{0,6}$'`),
    check("branches_bin_ck", sql`${t.bin} ~ '^[0-9]{9}([0-9]{4})?$'`),
    check("branches_counter_count_ck", sql`${t.counterCount} between 0 and 200`),
    check("branches_selling_area_ck", sql`${t.sellingAreaSqft} > 0`),
    check(
      "branches_unit_bin_ck",
      sql`${t.vatRegistrationType} is distinct from 'unit' or ${t.bin} is not null`,
    ),
    check(
      "branches_closing_exemption_ck",
      sql`not ${t.closingRuleExempt} or nullif(btrim(${t.closingRuleExemptionRef}), '') is not null`,
    ),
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
    /** docs/08 §2, §7 (D-252): what the desktop counter reports at registration and each push. */
    deviceName: text(),
    lastPushAt: timestamptz(),
    unsentCount: integer(),
    oldestUnsentAt: timestamptz(),
    rejectedCount: integer(),
    clockOffsetMs: integer(),
    /** The latest document time accepted from the counter (docs/08 §6: out-of-order dates). */
    lastDocumentAt: timestamptz(),
    isActive: boolean().notNull().default(true),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("terminals_branch_id_code_uq").on(t.branchId, t.code),
    // Target of number_series' composite key: a series can only name a terminal of its own branch.
    unique("terminals_branch_id_id_uq").on(t.branchId, t.id),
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
    foreignKey({
      name: "number_series_branch_terminal_fk",
      columns: [t.branchId, t.terminalId],
      foreignColumns: [terminals.branchId, terminals.id],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    // Invoices are numbered per terminal, every other document per branch (docs/07 §6).
    check(
      "number_series_terminal_ck",
      sql`(${t.docType} = 'sale') = (${t.terminalId} is not null)`,
    ),
    check("number_series_prefix_ck", sql`${t.prefix} ~ '^[A-Z0-9]{0,6}$'`),
    check("number_series_padding_ck", sql`${t.padding} between 4 and 10`),
  ],
);

/**
 * The counter of a series in one fiscal year (ORG-16): numbers start again at 1 each fiscal year.
 * `fiscal_year` is the calendar year the fiscal year starts in. Changed only while its series
 * row is locked (`issueNumber`), so numbers stay gapless and are never reused.
 */
export const numberSeriesCounters = pgTable(
  "number_series_counters",
  {
    id: id(),
    seriesId: uuid()
      .notNull()
      .references(() => numberSeries.id, restrict),
    fiscalYear: smallint().notNull(),
    nextNumber: bigint({ mode: "number" }).notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("number_series_counters_series_fiscal_year_uq").on(t.seriesId, t.fiscalYear),
    check("number_series_counters_next_number_ck", sql`${t.nextNumber} >= 1`),
    check("number_series_counters_fiscal_year_ck", sql`${t.fiscalYear} between 2000 and 2999`),
  ],
);
