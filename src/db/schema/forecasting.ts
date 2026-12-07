/**
 * Demand forecast, forecast events and assortment classes (BIZ-03…05, 11; task 7.13, D-175).
 * `forecasts` and `variant_classes` are derived: rebuilt by the `demand-forecast` and
 * `assortment-classes` jobs. Past forecast rows are kept so accuracy can be measured.
 */
import { ASSORTMENT_ACTIONS, FORECAST_EVENT_KINDS, XYZ_CLASSES } from "@supershop/shared";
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
  primaryKey,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import { variants } from "./catalog";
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
import { abcClass } from "./warehouse";

export const forecastEventKind = pgEnum("forecast_event_kind", FORECAST_EVENT_KINDS);
export const xyzClass = pgEnum("xyz_class", XYZ_CLASSES);
export const assortmentAction = pgEnum("assortment_action", ASSORTMENT_ACTIONS);

/** One product's expected sales at one branch on one day, and how it was built. */
export const forecasts = pgTable(
  "forecasts",
  {
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    forecastDate: date({ mode: "string" }).notNull(),
    qtyMilli: milliColumn().notNull(),
    /** Average day, with event and promotion days left out and spikes capped. */
    baseDailyMilli: milliColumn().notNull(),
    weekdayIndexBp: integer().notNull(),
    eventUpliftBp: integer().notNull(),
    promotionUpliftBp: integer().notNull(),
    /** Events that applied, by name, as they were when forecast. */
    eventNames: jsonb().$type<string[]>().notNull().default([]),
    model: text().notNull(),
    generatedAt: timestamptz().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.branchId, t.variantId, t.forecastDate] }),
    index("forecasts_variant_idx").on(t.variantId, t.forecastDate),
    index("forecasts_branch_date_idx").on(t.branchId, t.forecastDate),
    check("forecasts_qty_ck", sql`${t.qtyMilli} >= 0 and ${t.baseDailyMilli} >= 0`),
  ],
);

/** BIZ-03, 11: a planned event with its expected change in demand. */
export const forecastEvents = pgTable(
  "forecast_events",
  {
    id: id(),
    name: text().notNull(),
    kind: forecastEventKind().notNull(),
    startsOn: date({ mode: "string" }).notNull(),
    endsOn: date({ mode: "string" }).notNull(),
    upliftBp: integer().notNull(),
    /** Null: every branch. */
    branchIds: jsonb().$type<string[]>(),
    /** Null: every product. */
    categoryIds: jsonb().$type<string[]>(),
    note: text(),
    isActive: boolean().notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("forecast_events_window_idx").on(t.startsOn, t.endsOn),
    index("forecast_events_created_by_idx").on(t.createdBy),
    index("forecast_events_updated_by_idx").on(t.updatedBy),
    check("forecast_events_window_ck", sql`${t.endsOn} >= ${t.startsOn}`),
    check("forecast_events_uplift_ck", sql`${t.upliftBp} between -9000 and 50000`),
  ],
);

/** BIZ-04: ABC (value) and XYZ (variability) class of a product at a branch, with a suggestion. */
export const variantClasses = pgTable(
  "variant_classes",
  {
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    abc: abcClass().notNull(),
    xyz: xyzClass().notNull(),
    salesPaisa: paisaColumn().notNull(),
    qtyMilli: milliColumn().notNull(),
    marginPaisa: paisaColumn().notNull(),
    cvBp: integer(),
    stockoutDays: integer().notNull(),
    lastSoldOn: date({ mode: "string" }),
    onHandMilli: milliColumn().notNull(),
    action: assortmentAction().notNull(),
    reason: text().notNull(),
    computedAt: timestamptz().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.branchId, t.variantId] }),
    index("variant_classes_variant_idx").on(t.variantId),
    index("variant_classes_branch_class_idx").on(t.branchId, t.abc, t.xyz),
  ],
);
