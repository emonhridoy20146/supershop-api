import {
  COURIER_LOCATION_LEVELS,
  COURIER_RISK_LEVELS,
  COURIER_BOOKING_STATUSES,
  COURIER_PROVIDERS,
  COURIER_REMITTANCE_STATUSES,
  REMITTANCE_LINE_MATCHES,
  type CourierBookingStatus,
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
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { cashAccounts } from "./accounting";
import { createdAt, id, paisaColumn, restrict, timestamptz, updatedAt } from "./columns";
import { orders } from "./orders";
import { branches } from "./org";
import { users } from "./users";

export const courierProvider = pgEnum("courier_provider", COURIER_PROVIDERS);
export const courierBookingStatus = pgEnum("courier_booking_status", COURIER_BOOKING_STATUSES);
export const courierRemittanceStatus = pgEnum(
  "courier_remittance_status",
  COURIER_REMITTANCE_STATUSES,
);
export const courierLocationLevel = pgEnum("courier_location_level", COURIER_LOCATION_LEVELS);
export const courierRiskLevel = pgEnum("courier_risk_level", COURIER_RISK_LEVELS);
export const remittanceLineMatch = pgEnum("remittance_line_match", REMITTANCE_LINE_MATCHES);

export interface CourierEventRow {
  readonly status: CourierBookingStatus;
  readonly note: string | null;
  readonly at: string;
}

/**
 * INT-03, ONL-18 (task 7.9, D-171): one parcel booked with a courier for a courier order. At
 * most one live booking per order; a failed or cancelled one stays for the record. The courier
 * collects `cod_paisa` (whole taka, never more than the order's cash due); `rounding_paisa` is
 * the part under one taka, written off when the courier pays.
 */
export const courierBookings = pgTable(
  "courier_bookings",
  {
    id: id(),
    orderId: uuid()
      .notNull()
      .references(() => orders.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    courier: courierProvider().notNull(),
    status: courierBookingStatus().notNull().default("requested"),
    consignmentId: text(),
    trackingCode: text(),
    codPaisa: paisaColumn().notNull(),
    roundingPaisa: paisaColumn().notNull().default(0),
    collectedPaisa: paisaColumn(),
    chargePaisa: paisaColumn(),
    weightGrams: integer().notNull(),
    instructions: text(),
    error: text(),
    events: jsonb().$type<CourierEventRow[]>().notNull().default([]),
    /** INT-13 (D-215): the phone check made before booking, and who accepted a high risk. */
    riskCheckId: uuid().references((): AnyPgColumn => courierRiskChecks.id, restrict),
    riskAcceptedBy: uuid().references(() => users.id, restrict),
    /** The courier remittance that paid this parcel's cash in (INT-03). */
    remittanceId: uuid().references((): AnyPgColumn => courierRemittances.id, restrict),
    bookedBy: uuid().references(() => users.id, restrict),
    bookedAt: timestamptz(),
    pickedUpAt: timestamptz(),
    deliveredAt: timestamptz(),
    returnedAt: timestamptz(),
    cancelledAt: timestamptz(),
    lastCheckedAt: timestamptz(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("courier_bookings_live_uq")
      .on(table.orderId)
      .where(sql`${table.status} not in ('cancelled', 'failed')`),
    uniqueIndex("courier_bookings_consignment_uq")
      .on(table.courier, sql`upper(${table.consignmentId})`)
      .where(sql`${table.consignmentId} is not null`),
    index("courier_bookings_branch_created_idx").on(table.branchId, table.createdAt),
    index("courier_bookings_status_idx").on(table.status, table.lastCheckedAt),
    index("courier_bookings_booked_by_idx").on(table.bookedBy),
    index("courier_bookings_remittance_id_idx").on(table.remittanceId),
    index("courier_bookings_risk_check_id_idx").on(table.riskCheckId),
    index("courier_bookings_risk_accepted_by_idx").on(table.riskAcceptedBy),
    check("courier_bookings_cod_ck", sql`${table.codPaisa} >= 0 and ${table.roundingPaisa} >= 0`),
    check("courier_bookings_weight_ck", sql`${table.weightGrams} > 0`),
  ],
);

/** INT-03 (D-171): the courier's cash-on-delivery payout into the bank, one line per parcel. */
export const courierRemittances = pgTable(
  "courier_remittances",
  {
    id: id(),
    courier: courierProvider().notNull(),
    paidOn: date({ mode: "string" }).notNull(),
    reference: text().notNull(),
    cashAccountId: uuid()
      .notNull()
      .references(() => cashAccounts.id, restrict),
    status: courierRemittanceStatus().notNull().default("draft"),
    codPaisa: paisaColumn().notNull(),
    feePaisa: paisaColumn().notNull(),
    netPaisa: paisaColumn().notNull(),
    matchedLines: integer().notNull().default(0),
    exceptionLines: integer().notNull().default(0),
    note: text(),
    journalEntryId: uuid(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    postedBy: uuid().references(() => users.id, restrict),
    postedAt: timestamptz(),
    cancelledAt: timestamptz(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("courier_remittances_reference_uq").on(
      table.courier,
      sql`lower(${table.reference})`,
    ),
    index("courier_remittances_paid_on_idx").on(table.paidOn),
    index("courier_remittances_cash_account_id_idx").on(table.cashAccountId),
    index("courier_remittances_created_by_idx").on(table.createdBy),
    index("courier_remittances_posted_by_idx").on(table.postedBy),
    check(
      "courier_remittances_net_ck",
      sql`${table.netPaisa} = ${table.codPaisa} - ${table.feePaisa} and ${table.feePaisa} >= 0 and ${table.codPaisa} >= 0`,
    ),
  ],
);

export const courierRemittanceLines = pgTable(
  "courier_remittance_lines",
  {
    id: id(),
    remittanceId: uuid()
      .notNull()
      .references(() => courierRemittances.id, restrict),
    lineNo: integer().notNull(),
    consignmentId: text().notNull(),
    codPaisa: paisaColumn().notNull(),
    feePaisa: paisaColumn().notNull().default(0),
    match: remittanceLineMatch().notNull(),
    bookingId: uuid().references(() => courierBookings.id, restrict),
    expectedPaisa: paisaColumn(),
    branchId: uuid().references(() => branches.id, restrict),
  },
  (table) => [
    uniqueIndex("courier_remittance_lines_no_uq").on(table.remittanceId, table.lineNo),
    index("courier_remittance_lines_booking_id_idx").on(table.bookingId),
    index("courier_remittance_lines_branch_id_idx").on(table.branchId),
    check(
      "courier_remittance_lines_amount_ck",
      sql`${table.codPaisa} >= 0 and ${table.feePaisa} >= 0`,
    ),
  ],
);

/**
 * INT-14 (D-215): a courier's own location list (city / zone / area ids), pulled from its API or
 * imported from its file. Rows the courier no longer lists are switched off, never deleted, so
 * mappings to them stay readable.
 */
export const courierLocations = pgTable(
  "courier_locations",
  {
    courier: courierProvider().notNull(),
    level: courierLocationLevel().notNull(),
    externalId: text().notNull(),
    name: text().notNull(),
    parentId: text(),
    postcode: text(),
    isActive: boolean().notNull().default(true),
    syncedAt: timestamptz().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.courier, table.level, table.externalId] }),
    index("courier_locations_parent_idx").on(table.courier, table.level, table.parentId),
  ],
);

/**
 * INT-14 (D-215): our district / upazila / area → the courier's ids. The most specific mapping of
 * an address wins. Places are matched without regard to case or surrounding spaces.
 */
export const courierLocationMaps = pgTable(
  "courier_location_maps",
  {
    id: id(),
    courier: courierProvider().notNull(),
    district: text().notNull(),
    upazila: text(),
    area: text(),
    cityId: text(),
    zoneId: text(),
    areaId: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (table) => [
    uniqueIndex("courier_location_maps_place_uq").on(
      table.courier,
      sql`lower(${table.district})`,
      sql`lower(coalesce(${table.upazila}, ''))`,
      sql`lower(coalesce(${table.area}, ''))`,
    ),
    index("courier_location_maps_created_by_idx").on(table.createdBy),
    index("courier_location_maps_updated_by_idx").on(table.updatedBy),
    check(
      "courier_location_maps_place_ck",
      sql`(${table.area} is null or ${table.upazila} is not null)
        and num_nonnulls(${table.cityId}, ${table.zoneId}, ${table.areaId}) > 0`,
    ),
  ],
);

/**
 * INT-13 (D-215): a customer's delivery record from the courier network's phone check, kept as
 * asked (insert-only). A recent one is reused; bookings point at the one they relied on.
 */
export const courierRiskChecks = pgTable(
  "courier_risk_checks",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    provider: courierProvider().notNull(),
    phone: text().notNull(),
    parcels: integer().notNull(),
    delivered: integer().notNull(),
    returned: integer().notNull(),
    successBp: integer(),
    level: courierRiskLevel().notNull(),
    note: text(),
    checkedBy: uuid().references(() => users.id, restrict),
    checkedAt: timestamptz().notNull(),
  },
  (table) => [
    index("courier_risk_checks_phone_idx").on(table.phone, table.checkedAt),
    index("courier_risk_checks_branch_idx").on(table.branchId, table.checkedAt),
    index("courier_risk_checks_checked_by_idx").on(table.checkedBy),
    check(
      "courier_risk_checks_counts_ck",
      sql`${table.parcels} >= 0 and ${table.delivered} >= 0 and ${table.returned} >= 0
        and coalesce(${table.successBp} between 0 and 10000, true)`,
    ),
  ],
);
