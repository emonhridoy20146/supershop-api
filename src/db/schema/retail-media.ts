/**
 * Retail media (task 7.E20, ADS-01…02, D-224). Suppliers book ads (`ad_bookings`): pictures on the
 * counters' customer displays or in-store screens, which run through a display playlist made when
 * the booking is confirmed, or sponsored products in the storefront and app. `ad_events` counts
 * each sponsored product the server served (a view) and each tap on a served view (append-only,
 * trigger).
 */
import {
  AD_BILL_STATUSES,
  AD_BOOKING_STATUSES,
  AD_EVENT_KINDS,
  AD_PLACEMENTS,
  AD_PRICING,
  SPONSORED_SLOTS,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  check,
  date,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { products } from "./catalog";
import { createdAt, id, paisaColumn, restrict, timestamptz, updatedAt } from "./columns";
import { displayPlaylists } from "./display-ads";
import { journalEntries } from "./accounting";
import { files } from "./files";
import { branches } from "./org";
import { suppliers } from "./suppliers";
import { users } from "./users";

/** A booking's default weight against other playlists open at the same time. */
const DEFAULT_PRIORITY = 50;

export const adPlacement = pgEnum("ad_placement", AD_PLACEMENTS);
export const adBookingStatus = pgEnum("ad_booking_status", AD_BOOKING_STATUSES);
export const adPricing = pgEnum("ad_pricing", AD_PRICING);
export const sponsoredSlot = pgEnum("sponsored_slot", SPONSORED_SLOTS);
export const adEventKind = pgEnum("ad_event_kind", AD_EVENT_KINDS);
export const adBillStatus = pgEnum("ad_bill_status", AD_BILL_STATUSES);

export const adBookings = pgTable(
  "ad_bookings",
  {
    id: id(),
    number: text().notNull(),
    /** Books and bills the ad; `ad_booking_branches` are where it runs. */
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    name: text().notNull(),
    placement: adPlacement().notNull(),
    status: adBookingStatus().notNull().default("draft"),
    startsOn: date({ mode: "string" }).notNull(),
    endsOn: date({ mode: "string" }).notNull(),
    pricing: adPricing().notNull(),
    /** Fixed fee: the fee. Per thousand: the budget, the most billed. */
    amountPaisa: paisaColumn().notNull(),
    ratePerThousandPaisa: paisaColumn(),
    guaranteedUnits: integer(),
    priority: integer().notNull().default(DEFAULT_PRIORITY),
    slots: sponsoredSlot()
      .array()
      .notNull()
      .default(sql`'{}'::sponsored_slot[]`),
    keywords: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** Display placements: the playlist made on confirmation. */
    playlistId: uuid().references(() => displayPlaylists.id, restrict),
    note: text(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    updatedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    confirmedBy: uuid().references(() => users.id, restrict),
    confirmedAt: timestamptz(),
    cancelledBy: uuid().references(() => users.id, restrict),
    cancelledAt: timestamptz(),
    cancelReason: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("ad_bookings_number_uq").on(t.number),
    uniqueIndex("ad_bookings_playlist_uq").on(t.playlistId),
    index("ad_bookings_branch_idx").on(t.branchId, t.startsOn),
    index("ad_bookings_supplier_idx").on(t.supplierId, t.startsOn),
    index("ad_bookings_live_idx").on(t.placement, t.status, t.startsOn, t.endsOn),
    index("ad_bookings_created_by_idx").on(t.createdBy),
    index("ad_bookings_updated_by_idx").on(t.updatedBy),
    index("ad_bookings_confirmed_by_idx").on(t.confirmedBy),
    index("ad_bookings_cancelled_by_idx").on(t.cancelledBy),
    check("ad_bookings_range_ck", sql`${t.startsOn} <= ${t.endsOn}`),
    check("ad_bookings_amount_ck", sql`${t.amountPaisa} > 0`),
    check(
      "ad_bookings_rate_ck",
      sql`(${t.pricing}::text = 'flat') = (${t.ratePerThousandPaisa} is null)
        and (${t.ratePerThousandPaisa} is null or ${t.ratePerThousandPaisa} > 0)`,
    ),
    check("ad_bookings_units_ck", sql`${t.guaranteedUnits} is null or ${t.guaranteedUnits} > 0`),
    check("ad_bookings_priority_ck", sql`${t.priority} between 0 and 100`),
    check(
      "ad_bookings_playlist_ck",
      sql`${t.playlistId} is null or ${t.placement}::text <> 'sponsored_product'`,
    ),
    check(
      "ad_bookings_status_ck",
      sql`(${t.status}::text = 'draft' and ${t.confirmedAt} is null and ${t.cancelledAt} is null)
        or (${t.status}::text = 'confirmed' and ${t.confirmedAt} is not null
          and ${t.confirmedBy} is not null and ${t.cancelledAt} is null)
        or (${t.status}::text = 'cancelled' and ${t.cancelledAt} is not null
          and ${t.cancelledBy} is not null and ${t.cancelReason} is not null)`,
    ),
  ],
);

/** Where a booking runs; none: every branch. */
export const adBookingBranches = pgTable(
  "ad_booking_branches",
  {
    bookingId: uuid()
      .notNull()
      .references(() => adBookings.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
  },
  (t) => [
    primaryKey({ columns: [t.bookingId, t.branchId] }),
    index("ad_booking_branches_branch_idx").on(t.branchId),
  ],
);

/** A display booking's pictures; their ids become the playlist's image ids on confirmation. */
export const adBookingCreatives = pgTable(
  "ad_booking_creatives",
  {
    id: id(),
    bookingId: uuid()
      .notNull()
      .references(() => adBookings.id, restrict),
    position: integer().notNull(),
    fileId: uuid()
      .notNull()
      .references(() => files.id, restrict),
    durationSeconds: integer().notNull(),
    title: text(),
  },
  (t) => [
    index("ad_booking_creatives_booking_idx").on(t.bookingId, t.position),
    index("ad_booking_creatives_file_id_idx").on(t.fileId),
    check("ad_booking_creatives_duration_ck", sql`${t.durationSeconds} between 3 and 300`),
  ],
);

/** A sponsored booking's products. */
export const adBookingProducts = pgTable(
  "ad_booking_products",
  {
    bookingId: uuid()
      .notNull()
      .references(() => adBookings.id, restrict),
    productId: uuid()
      .notNull()
      .references(() => products.id, restrict),
    position: integer().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.bookingId, t.productId] }),
    index("ad_booking_products_product_idx").on(t.productId),
  ],
);

/**
 * Append-only (trigger): sponsored products served (`impression`, written by the server as it
 * serves them) and taps on a served view (`click`, at most one per view).
 */
export const adEvents = pgTable(
  "ad_events",
  {
    id: id(),
    kind: adEventKind().notNull(),
    bookingId: uuid()
      .notNull()
      .references(() => adBookings.id, restrict),
    productId: uuid()
      .notNull()
      .references(() => products.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    slot: sponsoredSlot().notNull(),
    /** A tap: the view it was on. */
    impressionId: uuid().references((): AnyPgColumn => adEvents.id, restrict),
    occurredAt: timestamptz().notNull(),
    businessDate: date({ mode: "string" }).notNull(),
    /**
     * D-227: who a view was served to, as an HMAC of the signed-in customer or the network
     * address (never the address itself). Null on taps and on views before 0165.
     */
    visitorHash: text(),
    /**
     * D-227: false for a view served again to the same visitor, booking and product within
     * `online.sponsoredViewDedupMinutes` — logged for the proof, never counted or billed.
     */
    counted: boolean().notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [
    index("ad_events_booking_idx").on(t.bookingId, t.kind, t.businessDate),
    index("ad_events_visitor_idx")
      .on(t.visitorHash, t.bookingId, t.productId, t.occurredAt)
      .where(sql`${t.visitorHash} is not null and ${t.counted}`),
    index("ad_events_branch_idx").on(t.branchId, t.businessDate),
    index("ad_events_product_idx").on(t.productId),
    uniqueIndex("ad_events_click_uq").on(t.impressionId),
    check("ad_events_click_ck", sql`(${t.kind}::text = 'click') = (${t.impressionId} is not null)`),
    check(
      "ad_events_counted_ck",
      sql`${t.kind}::text = 'impression' or (${t.counted} and ${t.visitorHash} is null)`,
    ),
  ],
);

/**
 * ADS-02 (D-225): a tax invoice (Mushak-6.3) to the supplier for an ad, set against what the shop
 * owes it: net to supplier income plus output VAT. Bills of a booking follow one another
 * (`units_from` is the last bill's `units_to`); only the latest may be cancelled, which reverses
 * its journal and supplier-ledger rows and shows in the VAT sales register as a return.
 */
export const adBookingBills = pgTable(
  "ad_booking_bills",
  {
    id: id(),
    number: text().notNull(),
    bookingId: uuid()
      .notNull()
      .references(() => adBookings.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    supplierId: uuid()
      .notNull()
      .references(() => suppliers.id, restrict),
    businessDate: date({ mode: "string" }).notNull(),
    throughDate: date({ mode: "string" }).notNull(),
    unitsFrom: integer().notNull(),
    unitsTo: integer().notNull(),
    netPaisa: paisaColumn().notNull(),
    vatRateBp: integer().notNull(),
    vatPaisa: paisaColumn().notNull(),
    totalPaisa: paisaColumn().notNull(),
    status: adBillStatus().notNull().default("posted"),
    note: text(),
    journalEntryId: uuid()
      .notNull()
      .references(() => journalEntries.id, restrict),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
    cancelledBy: uuid().references(() => users.id, restrict),
    cancelledAt: timestamptz(),
    cancelBusinessDate: date({ mode: "string" }),
    cancelReason: text(),
  },
  (t) => [
    uniqueIndex("ad_booking_bills_number_uq").on(t.number),
    index("ad_booking_bills_booking_idx").on(t.bookingId, t.throughDate),
    index("ad_booking_bills_supplier_idx").on(t.supplierId, t.businessDate),
    index("ad_booking_bills_branch_idx").on(t.branchId, t.businessDate),
    index("ad_booking_bills_cancel_date_idx").on(t.cancelBusinessDate),
    index("ad_booking_bills_journal_entry_id_idx").on(t.journalEntryId),
    index("ad_booking_bills_created_by_idx").on(t.createdBy),
    index("ad_booking_bills_cancelled_by_idx").on(t.cancelledBy),
    check(
      "ad_booking_bills_amounts_ck",
      sql`${t.netPaisa} > 0 and ${t.vatPaisa} >= 0
        and ${t.totalPaisa} = ${t.netPaisa} + ${t.vatPaisa}`,
    ),
    check("ad_booking_bills_units_ck", sql`${t.unitsFrom} >= 0 and ${t.unitsTo} >= ${t.unitsFrom}`),
    check(
      "ad_booking_bills_status_ck",
      sql`(${t.status}::text = 'posted' and ${t.cancelledAt} is null)
        or (${t.status}::text = 'cancelled' and ${t.cancelledAt} is not null
          and ${t.cancelledBy} is not null and ${t.cancelBusinessDate} is not null
          and ${t.cancelReason} is not null)`,
    ),
  ],
);
