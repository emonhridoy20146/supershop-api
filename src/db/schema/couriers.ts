import {
  COURIER_BOOKING_STATUSES,
  COURIER_PROVIDERS,
  COURIER_REMITTANCE_STATUSES,
  REMITTANCE_LINE_MATCHES,
  type CourierBookingStatus,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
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
