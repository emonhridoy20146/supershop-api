/**
 * Reporting store and analytics workspace (BIZ-01, 02; task 7.12, D-174). The `fact_*` tables
 * are derived summaries rebuilt from the ledgers and posted documents by the `fact-refresh` job
 * (and on demand): a refresh replaces every row of its dates in one transaction. They are not
 * ledgers and never the source of truth; every figure can be rebuilt from `sales`,
 * `sale_returns` and `stock_movements`.
 */
import {
  ANALYTICS_FREQUENCIES,
  ANALYTICS_PERIODS,
  ANALYTICS_RUN_STATUSES,
  type AnalyticsSavedQuery,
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
import { saleChannel } from "./sales";
import { users } from "./users";

export const analyticsPeriod = pgEnum("analytics_period", ANALYTICS_PERIODS);
export const analyticsFrequency = pgEnum("analytics_frequency", ANALYTICS_FREQUENCIES);
export const analyticsRunStatus = pgEnum("analytics_run_status", ANALYTICS_RUN_STATUSES);

/** Sales, returns and cost of one product at one branch on one day, per channel. */
export const factSalesDaily = pgTable(
  "fact_sales_daily",
  {
    businessDate: date({ mode: "string" }).notNull(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    channel: saleChannel().notNull(),
    qtyMilli: milliColumn().notNull(),
    grossPaisa: paisaColumn().notNull(),
    discountPaisa: paisaColumn().notNull(),
    /** After line and bill discounts, VAT included. */
    netPaisa: paisaColumn().notNull(),
    vatPaisa: paisaColumn().notNull(),
    /** Σ average cost when sold × quantity. */
    costPaisa: paisaColumn().notNull(),
    /** Returns booked on this day (of sales on any day), on the channel of the original sale. */
    returnsQtyMilli: milliColumn().notNull(),
    returnsPaisa: paisaColumn().notNull(),
    returnsVatPaisa: paisaColumn().notNull(),
    returnsCostPaisa: paisaColumn().notNull(),
    lines: integer().notNull(),
    refreshedAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.businessDate, t.branchId, t.variantId, t.channel] }),
    index("fact_sales_daily_branch_idx").on(t.branchId, t.businessDate),
    index("fact_sales_daily_variant_idx").on(t.variantId, t.businessDate),
    check(
      "fact_sales_daily_amounts_ck",
      sql`${t.qtyMilli} >= 0 and ${t.returnsQtyMilli} >= 0 and ${t.lines} >= 0`,
    ),
  ],
);

/** Bills of one branch on one day, per channel (basket size and value). */
export const factBasketDaily = pgTable(
  "fact_basket_daily",
  {
    businessDate: date({ mode: "string" }).notNull(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    channel: saleChannel().notNull(),
    bills: integer().notNull(),
    itemsMilli: milliColumn().notNull(),
    netPaisa: paisaColumn().notNull(),
    refreshedAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.businessDate, t.branchId, t.channel] }),
    check("fact_basket_daily_bills_ck", sql`${t.bills} > 0 and ${t.itemsMilli} >= 0`),
  ],
);

/**
 * Closing stock of one product at one branch on one day: Σ of the stock ledger up to the day,
 * valued like INV-08 (Σ qty × the cost each movement carried, plus capitalised landed costs).
 * Rows with nothing on hand and no value are not stored.
 */
export const factStockDaily = pgTable(
  "fact_stock_daily",
  {
    businessDate: date({ mode: "string" }).notNull(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    qtyMilli: milliColumn().notNull(),
    valuePaisa: paisaColumn().notNull(),
    refreshedAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.businessDate, t.branchId, t.variantId] }),
    index("fact_stock_daily_branch_idx").on(t.branchId, t.businessDate),
    index("fact_stock_daily_variant_idx").on(t.variantId, t.businessDate),
  ],
);

/** One rebuild of the store (nightly job or on demand). */
export const factRefreshes = pgTable(
  "fact_refreshes",
  {
    id: id(),
    fromDate: date({ mode: "string" }).notNull(),
    toDate: date({ mode: "string" }).notNull(),
    salesRows: integer().notNull(),
    basketRows: integer().notNull(),
    stockRows: integer().notNull(),
    /** Null: the nightly job. */
    refreshedBy: uuid().references(() => users.id, restrict),
    durationMs: integer().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("fact_refreshes_to_idx").on(t.toDate),
    index("fact_refreshes_refreshed_by_idx").on(t.refreshedBy),
    check("fact_refreshes_range_ck", sql`${t.toDate} >= ${t.fromDate}`),
  ],
);

/** BIZ-02: a saved analytics question e-mailed as a spreadsheet on a schedule. */
export const analyticsSchedules = pgTable(
  "analytics_schedules",
  {
    id: id(),
    name: text().notNull(),
    /** Runs with the owner's access as it is on the day it runs. */
    ownerId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    query: jsonb().$type<AnalyticsSavedQuery>().notNull(),
    period: analyticsPeriod().notNull(),
    frequency: analyticsFrequency().notNull(),
    weekday: integer(),
    monthDay: integer(),
    recipients: jsonb().$type<string[]>().notNull(),
    isActive: boolean().notNull().default(true),
    nextRunOn: date({ mode: "string" }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("analytics_schedules_owner_idx").on(t.ownerId),
    index("analytics_schedules_due_idx")
      .on(t.nextRunOn)
      .where(sql`${t.isActive}`),
    check(
      "analytics_schedules_timing_ck",
      sql`(${t.frequency} <> 'weekly' or ${t.weekday} between 0 and 6) and (${t.frequency} <> 'monthly' or ${t.monthDay} between 1 and 28)`,
    ),
  ],
);

/** One send of a schedule; at most one per schedule per day. */
export const analyticsScheduleRuns = pgTable(
  "analytics_schedule_runs",
  {
    id: id(),
    scheduleId: uuid()
      .notNull()
      .references(() => analyticsSchedules.id, { onDelete: "cascade", onUpdate: "restrict" }),
    runOn: date({ mode: "string" }).notNull(),
    status: analyticsRunStatus().notNull(),
    fromDate: date({ mode: "string" }).notNull(),
    toDate: date({ mode: "string" }).notNull(),
    rows: integer().notNull().default(0),
    error: text(),
    messageIds: jsonb().$type<string[]>().notNull().default([]),
    createdAt: createdAt(),
  },
  (t) => [unique("analytics_schedule_runs_day_uq").on(t.scheduleId, t.runOn)],
);
