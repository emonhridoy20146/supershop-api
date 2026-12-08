/**
 * INT-12 (task 7.E17, D-217): label-printing scales. The platform is the only PLU source: each
 * scale's list is worked out from the catalog (SKUs with a scale code, at the till's regular
 * price) and its checksum kept as `current_*`; a bridge on the shop's network loads the list and
 * reports each load in the append-only `label_scale_loads`. `scale_plu_attributes` holds what a
 * PLU carries beyond the catalog (label name, tare, use-by days, label text).
 */
import { LABEL_SCALE_LOAD_STATUSES, LABEL_SCALE_VENDORS } from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, restrict, timestamptz, updatedAt } from "./columns";
import { variants } from "./catalog";
import { weighingScales } from "./compliance";
import { branches } from "./org";
import { users } from "./users";

export const labelScaleVendor = pgEnum("label_scale_vendor", LABEL_SCALE_VENDORS);
export const labelScaleLoadStatus = pgEnum("label_scale_load_status", LABEL_SCALE_LOAD_STATUSES);

export const labelScales = pgTable(
  "label_scales",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    code: text().notNull(),
    name: text().notNull(),
    vendor: labelScaleVendor().notNull(),
    model: text(),
    host: text(),
    port: integer(),
    /** Only SKUs in these categories (or below); empty = every SKU with a scale code. */
    categoryIds: jsonb().$type<string[]>().notNull().default([]),
    pluCapacity: integer().notNull(),
    weighingScaleId: uuid().references(() => weighingScales.id, restrict),
    note: text(),
    isActive: boolean().notNull().default(true),
    /** The PLU list the scale should hold, as last worked out. */
    currentChecksum: text(),
    currentPluCount: integer(),
    /** When that list last changed. */
    currentSince: timestamptz(),
    /** The list managers were last told the scale does not hold (one alert per list). */
    alertedChecksum: text(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    updatedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("label_scales_branch_code_uq").on(t.branchId, t.code),
    index("label_scales_weighing_scale_idx").on(t.weighingScaleId),
    index("label_scales_created_by_idx").on(t.createdBy),
    index("label_scales_updated_by_idx").on(t.updatedBy),
    check("label_scales_port_ck", sql`${t.port} is null or ${t.port} between 1 and 65535`),
    check("label_scales_capacity_ck", sql`${t.pluCapacity} between 1 and 99999`),
  ],
);

/** Every load a bridge reported, append-only. */
export const labelScaleLoads = pgTable(
  "label_scale_loads",
  {
    id: id(),
    scaleId: uuid()
      .notNull()
      .references(() => labelScales.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    checksum: text().notNull(),
    status: labelScaleLoadStatus().notNull(),
    pluCount: integer().notNull(),
    error: text(),
    bridge: text(),
    /** The list loaded was the current one when reported. */
    wasCurrent: boolean().notNull(),
    reportedAt: timestamptz().notNull().defaultNow(),
    reportedBy: uuid().references(() => users.id, restrict),
    /** The API key the bridge called with, if any (INT-05). */
    apiKeyId: uuid(),
  },
  (t) => [
    index("label_scale_loads_scale_idx").on(t.scaleId, t.reportedAt),
    index("label_scale_loads_branch_idx").on(t.branchId),
    index("label_scale_loads_reported_by_idx").on(t.reportedBy),
    check("label_scale_loads_count_ck", sql`${t.pluCount} >= 0`),
    check("label_scale_loads_error_ck", sql`${t.status} <> 'failed' or ${t.error} is not null`),
  ],
);

/** What a SKU's scale PLU carries beyond the catalog. */
export const scalePluAttributes = pgTable(
  "scale_plu_attributes",
  {
    variantId: uuid()
      .primaryKey()
      .references(() => variants.id, restrict),
    labelName: text(),
    tareMilli: integer().notNull().default(0),
    useByDays: integer(),
    labelText: text(),
    updatedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("scale_plu_attributes_updated_by_idx").on(t.updatedBy),
    check("scale_plu_attributes_tare_ck", sql`${t.tareMilli} between 0 and 9999`),
    check(
      "scale_plu_attributes_use_by_ck",
      sql`${t.useByDays} is null or ${t.useByDays} between 1 and 3650`,
    ),
  ],
);
