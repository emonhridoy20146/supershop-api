/**
 * Demand forecast, forecast events, assortment classes (BIZ-03…05, 11; task 7.13, D-175) and KPI
 * targets (BIZ-10, D-176).
 * `forecasts` and `variant_classes` are derived: rebuilt by the `demand-forecast` and
 * `assortment-classes` jobs. Past forecast rows are kept so accuracy can be measured.
 */
import {
  ASSORTMENT_ACTIONS,
  FORECAST_EVENT_KINDS,
  FORECAST_EVENT_RECURRENCES,
  KPI_KEYS,
  KPI_PERIODS,
  KPI_SUBJECTS,
  STANDARD_FORECAST_EVENT_KEYS,
  XYZ_CLASSES,
} from "@supershop/shared";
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
  primaryKey,
  text,
  unique,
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
import { promotions } from "./promotions";
import { users } from "./users";
import { abcClass } from "./warehouse";

export const forecastEventKind = pgEnum("forecast_event_kind", FORECAST_EVENT_KINDS);
export const forecastEventRecurrence = pgEnum(
  "forecast_event_recurrence",
  FORECAST_EVENT_RECURRENCES,
);
export const standardForecastEvent = pgEnum(
  "standard_forecast_event",
  STANDARD_FORECAST_EVENT_KEYS,
);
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

/**
 * BIZ-03, 11, 12: a planned event with its expected change in demand. `once` events carry their
 * dates; recurring ones a rule (Hijri, yearly, monthly or `dated` — dates entered per year), each
 * with a build-up before and a wind-down after (D-214).
 */
export const forecastEvents = pgTable(
  "forecast_events",
  {
    id: id(),
    name: text().notNull(),
    kind: forecastEventKind().notNull(),
    recurrence: forecastEventRecurrence().notNull().default("once"),
    startsOn: date({ mode: "string" }),
    endsOn: date({ mode: "string" }),
    hijriMonth: integer(),
    hijriDay: integer(),
    month: integer(),
    dayOfMonth: integer(),
    lengthDays: integer(),
    upliftBp: integer().notNull(),
    rampUpDays: integer().notNull().default(0),
    rampUpBp: integer().notNull().default(0),
    rampDownDays: integer().notNull().default(0),
    rampDownBp: integer().notNull().default(0),
    /** Set when added from the standard Bangladesh calendar; each is added once. */
    standardKey: standardForecastEvent().unique("forecast_events_standard_key_uq"),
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
    check(
      "forecast_events_rule_ck",
      sql`case ${t.recurrence}
        when 'once' then ${t.startsOn} is not null and ${t.endsOn} is not null
          and num_nonnulls(${t.hijriMonth}, ${t.hijriDay}, ${t.month}, ${t.dayOfMonth}, ${t.lengthDays}) = 0
        when 'hijri' then num_nonnulls(${t.hijriMonth}, ${t.hijriDay}, ${t.lengthDays}) = 3
          and num_nonnulls(${t.startsOn}, ${t.endsOn}, ${t.month}, ${t.dayOfMonth}) = 0
        when 'yearly' then num_nonnulls(${t.month}, ${t.dayOfMonth}, ${t.lengthDays}) = 3
          and num_nonnulls(${t.startsOn}, ${t.endsOn}, ${t.hijriMonth}, ${t.hijriDay}) = 0
        when 'monthly' then num_nonnulls(${t.dayOfMonth}, ${t.lengthDays}) = 2
          and num_nonnulls(${t.startsOn}, ${t.endsOn}, ${t.hijriMonth}, ${t.hijriDay}, ${t.month}) = 0
        else ${t.lengthDays} is not null
          and num_nonnulls(${t.startsOn}, ${t.endsOn}, ${t.hijriMonth}, ${t.hijriDay}, ${t.month}, ${t.dayOfMonth}) = 0
        end`,
    ),
    check(
      "forecast_events_ranges_ck",
      sql`coalesce(${t.hijriMonth} between 1 and 12, true) and coalesce(${t.hijriDay} between 1 and 30, true)
        and coalesce(${t.month} between 1 and 12, true) and coalesce(${t.dayOfMonth} between 1 and 31, true)
        and coalesce(${t.lengthDays} between 1 and 60, true)
        and ${t.rampUpDays} between 0 and 30 and ${t.rampDownDays} between 0 and 30
        and ${t.rampUpBp} between -9000 and 50000 and ${t.rampDownBp} between -9000 and 50000
        and (${t.rampUpDays} > 0 or ${t.rampUpBp} = 0) and (${t.rampDownDays} > 0 or ${t.rampDownBp} = 0)`,
    ),
  ],
);

/**
 * BIZ-11 (D-214): the dates of one cycle of a recurring event, entered when they are known (the
 * moon sighting for Hijri events, each year's Puja). They replace the computed dates of the cycle.
 */
export const forecastEventDates = pgTable(
  "forecast_event_dates",
  {
    eventId: uuid()
      .notNull()
      .references(() => forecastEvents.id, restrict),
    /** A Hijri or Gregorian year ("1448", "2027") or a month ("2027-01"). */
    cycle: text().notNull(),
    startsOn: date({ mode: "string" }).notNull(),
    endsOn: date({ mode: "string" }).notNull(),
    note: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    primaryKey({ columns: [t.eventId, t.cycle] }),
    index("forecast_event_dates_created_by_idx").on(t.createdBy),
    index("forecast_event_dates_updated_by_idx").on(t.updatedBy),
    check("forecast_event_dates_window_ck", sql`${t.endsOn} >= ${t.startsOn}`),
  ],
);

/**
 * BIZ-12 (D-214): the change in demand the forecast gives one promotion, instead of the lift
 * learnt from each product's past promotions. Kept apart so the pricing engine stays untouched.
 */
export const promotionForecastLifts = pgTable(
  "promotion_forecast_lifts",
  {
    promotionId: uuid()
      .primaryKey()
      .references(() => promotions.id, restrict),
    upliftBp: integer().notNull(),
    updatedAt: updatedAt(),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("promotion_forecast_lifts_updated_by_idx").on(t.updatedBy),
    check("promotion_forecast_lifts_uplift_ck", sql`${t.upliftBp} between 0 and 50000`),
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

export const kpiSubject = pgEnum("kpi_subject", KPI_SUBJECTS);
export const kpiPeriod = pgEnum("kpi_period", KPI_PERIODS);
export const kpiKey = pgEnum("kpi_key", KPI_KEYS);

/**
 * BIZ-10: a target for one KPI over one period, for the business, a branch, a category or a
 * staff member (supplier and warehouse KPIs come with 7.14). The actual is worked out on read.
 */
export const kpiTargets = pgTable(
  "kpi_targets",
  {
    id: id(),
    subject: kpiSubject().notNull(),
    /** The branch, category or user; null for the business (no foreign key: it depends on subject). */
    subjectId: uuid(),
    /** Category and staff targets counted at one branch; branch targets carry their branch. */
    branchId: uuid().references(() => branches.id, restrict),
    kpi: kpiKey().notNull(),
    period: kpiPeriod().notNull(),
    startsOn: date({ mode: "string" }).notNull(),
    endsOn: date({ mode: "string" }).notNull(),
    /** In the KPI's unit: paisa, basis points, bills or milli-units. */
    target: bigint({ mode: "number" }).notNull(),
    alertBelowBp: integer().notNull().default(9000),
    isActive: boolean().notNull().default(true),
    /** The last day the `kpi-alerts` job warned about this target. */
    lastAlertedOn: date({ mode: "string" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("kpi_targets_subject_period_uq")
      .on(t.subject, t.subjectId, t.branchId, t.kpi, t.period, t.startsOn)
      .nullsNotDistinct(),
    index("kpi_targets_window_idx").on(t.startsOn, t.endsOn),
    index("kpi_targets_branch_idx").on(t.branchId),
    index("kpi_targets_created_by_idx").on(t.createdBy),
    index("kpi_targets_updated_by_idx").on(t.updatedBy),
    check("kpi_targets_window_ck", sql`${t.endsOn} >= ${t.startsOn}`),
    check("kpi_targets_target_ck", sql`${t.target} >= 0`),
    check("kpi_targets_alert_ck", sql`${t.alertBelowBp} between 1000 and 10000`),
    check("kpi_targets_subject_ck", sql`(${t.subject} = 'business') = (${t.subjectId} is null)`),
  ],
);
