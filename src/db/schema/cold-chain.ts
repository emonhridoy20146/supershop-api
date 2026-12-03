import {
  COLD_DEVIATION_KINDS,
  COLD_DEVIATION_SEVERITIES,
  COLD_DEVIATION_STATUSES,
  COLD_DISPATCH_CONDITIONS,
  COLD_PRODUCT_ACTIONS,
  COLD_UNIT_KINDS,
  TEMPERATURE_SOURCES,
} from "@supershop/shared";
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
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, restrict, timestamptz, updatedAt } from "./columns";
import { orders } from "./orders";
import { branches } from "./org";
import { users } from "./users";

export const coldUnitKind = pgEnum("cold_unit_kind", COLD_UNIT_KINDS);
export const temperatureSource = pgEnum("temperature_source", TEMPERATURE_SOURCES);
export const coldDeviationKind = pgEnum("cold_deviation_kind", COLD_DEVIATION_KINDS);
export const coldDeviationStatus = pgEnum("cold_deviation_status", COLD_DEVIATION_STATUSES);
export const coldDeviationSeverity = pgEnum("cold_deviation_severity", COLD_DEVIATION_SEVERITIES);
export const coldProductAction = pgEnum("cold_product_action", COLD_PRODUCT_ACTIONS);
export const coldDispatchCondition = pgEnum("cold_dispatch_condition", COLD_DISPATCH_CONDITIONS);

/** CLD-01 (D-156): a chiller, freezer, cold room or delivery cool box with its safe range. */
export const coldUnits = pgTable(
  "cold_units",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    code: text().notNull(),
    name: text().notNull(),
    kind: coldUnitKind().notNull(),
    /** Tenths of a degree Celsius. */
    minTempDeci: integer().notNull(),
    maxTempDeci: integer().notNull(),
    sensorId: text(),
    logIntervalMinutes: integer().notNull().default(240),
    alertDelayMinutes: integer().notNull().default(0),
    location: text(),
    note: text(),
    isActive: boolean().notNull().default(true),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("cold_units_code_uq").on(t.branchId, t.code),
    uniqueIndex("cold_units_sensor_uq")
      .on(t.sensorId)
      .where(sql`${t.sensorId} is not null`),
    index("cold_units_created_by_idx").on(t.createdBy),
    check("cold_units_range_ck", sql`${t.maxTempDeci} > ${t.minTempDeci}`),
    check(
      "cold_units_minutes_ck",
      sql`${t.logIntervalMinutes} between 5 and 1440 and ${t.alertDelayMinutes} between 0 and 240`,
    ),
  ],
);

/** CLD-02 (D-156): a period out of range (or without readings) and what was done about it. */
export const coldDeviations = pgTable(
  "cold_deviations",
  {
    id: id(),
    number: text().notNull(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    unitId: uuid()
      .notNull()
      .references(() => coldUnits.id, restrict),
    kind: coldDeviationKind().notNull(),
    severity: coldDeviationSeverity().notNull().default("minor"),
    status: coldDeviationStatus().notNull().default("open"),
    minTempDeci: integer().notNull(),
    maxTempDeci: integer().notNull(),
    firstReadingDeci: integer(),
    peakReadingDeci: integer(),
    readingCount: integer().notNull().default(0),
    openedAt: timestamptz().notNull(),
    backInRangeAt: timestamptz(),
    escalatedAt: timestamptz(),
    acknowledgedAt: timestamptz(),
    acknowledgedBy: uuid().references(() => users.id, restrict),
    acknowledgeNote: text(),
    resolvedAt: timestamptz(),
    resolvedBy: uuid().references(() => users.id, restrict),
    correctiveAction: text(),
    rootCause: text(),
    productAction: coldProductAction(),
    stockDocumentType: text(),
    stockDocumentId: uuid(),
    fileIds: jsonb().$type<string[]>().notNull().default([]),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("cold_deviations_number_uq").on(t.number),
    uniqueIndex("cold_deviations_open_uq")
      .on(t.unitId, t.kind)
      .where(sql`${t.status} <> 'resolved'`),
    index("cold_deviations_branch_status_idx").on(t.branchId, t.status, t.openedAt),
    index("cold_deviations_unit_idx").on(t.unitId, t.openedAt),
    index("cold_deviations_acknowledged_by_idx").on(t.acknowledgedBy),
    index("cold_deviations_resolved_by_idx").on(t.resolvedBy),
    check(
      "cold_deviations_resolved_ck",
      sql`(${t.status} = 'resolved') = (${t.resolvedAt} is not null and ${t.correctiveAction} is not null and ${t.productAction} is not null)`,
    ),
    check(
      "cold_deviations_stock_document_ck",
      sql`(${t.stockDocumentType} is null) = (${t.stockDocumentId} is null) and (${t.stockDocumentType} is null or ${t.stockDocumentType} in ('adjustment', 'destruction'))`,
    ),
  ],
);

/** CLD-01 (D-156): every reading, append-only, with the unit's range at the time. */
export const temperatureLogs = pgTable(
  "temperature_logs",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    unitId: uuid()
      .notNull()
      .references(() => coldUnits.id, restrict),
    temperatureDeci: integer().notNull(),
    minTempDeci: integer().notNull(),
    maxTempDeci: integer().notNull(),
    readAt: timestamptz().notNull(),
    source: temperatureSource().notNull(),
    deviationId: uuid().references(() => coldDeviations.id, restrict),
    fileIds: jsonb().$type<string[]>().notNull().default([]),
    note: text(),
    recordedAt: timestamptz().notNull().defaultNow(),
    recordedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("temperature_logs_unit_read_idx").on(t.unitId, t.readAt),
    index("temperature_logs_branch_read_idx").on(t.branchId, t.readAt),
    index("temperature_logs_deviation_id_idx").on(t.deviationId),
    index("temperature_logs_recorded_by_idx").on(t.recordedBy),
    uniqueIndex("temperature_logs_sensor_uq")
      .on(t.unitId, t.readAt)
      .where(sql`${t.source} = 'sensor'`),
  ],
);

/** CLD-03 (D-156): the cool-box temperature checked before a delivery order leaves. */
export const coldDispatchChecks = pgTable(
  "cold_dispatch_checks",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    orderId: uuid()
      .notNull()
      .references(() => orders.id, restrict),
    condition: coldDispatchCondition().notNull(),
    unitId: uuid().references(() => coldUnits.id, restrict),
    temperatureDeci: integer().notNull(),
    minTempDeci: integer().notNull(),
    maxTempDeci: integer().notNull(),
    passed: boolean().notNull(),
    coolantPacks: integer(),
    note: text(),
    checkedAt: timestamptz().notNull().defaultNow(),
    checkedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("cold_dispatch_checks_order_idx").on(t.orderId, t.condition, t.checkedAt),
    index("cold_dispatch_checks_branch_idx").on(t.branchId, t.checkedAt),
    index("cold_dispatch_checks_unit_id_idx").on(t.unitId),
    index("cold_dispatch_checks_checked_by_idx").on(t.checkedBy),
  ],
);
