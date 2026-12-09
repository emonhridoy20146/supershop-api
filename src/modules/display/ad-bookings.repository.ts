/** ADS-01 (D-224): queries for supplier ad bookings, sponsored serving and ad events. */
import type { SponsoredSlot } from "@supershop/shared";
import { and, asc, desc, eq, gt, inArray, lte, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  adBookingBranches,
  adBookingCreatives,
  adBookingProducts,
  adBookings,
  adEvents,
  displayPlaylistItems,
  files,
  products,
  suppliers,
} from "../../db/schema";
import { likePattern } from "../../lib/pagination";
import { num, rowsOf } from "../reports/report-kit";

export type BookingRow = typeof adBookings.$inferSelect;
export type CreativeRow = typeof adBookingCreatives.$inferSelect;
export type EventRow = typeof adEvents.$inferSelect;

export interface BookingListRow extends BookingRow {
  readonly supplierName: string;
}

export interface CreativeWithFile extends CreativeRow {
  readonly file: { id: string; storageKey: string; visibility: "public" | "private" };
}

export interface BookingProductRow {
  readonly bookingId: string;
  readonly productId: string;
  readonly name: string;
}

const LIST_SELECT = { booking: adBookings, supplierName: suppliers.name };

export async function findBooking(database: DbOrTx, id: string): Promise<BookingRow | undefined> {
  const [row] = await database.select().from(adBookings).where(eq(adBookings.id, id));
  return row;
}

export async function lockBooking(tx: Tx, id: string): Promise<BookingRow | undefined> {
  const [row] = await tx.select().from(adBookings).where(eq(adBookings.id, id)).for("update");
  return row;
}

export async function insertBooking(tx: Tx, row: typeof adBookings.$inferInsert): Promise<void> {
  await tx.insert(adBookings).values(row);
}

export async function updateBooking(
  tx: Tx,
  id: string,
  patch: Partial<typeof adBookings.$inferInsert>,
): Promise<void> {
  await tx
    .update(adBookings)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(adBookings.id, id));
}

/** Bookings that run at one of the branches, at every branch, or are booked by one of them. */
export function touchesBranches(branchIds: readonly string[]): SQL {
  const list = sql.join(
    branchIds.map((branchId) => sql`${branchId}::uuid`),
    sql`, `,
  );
  return sql`(${adBookings.branchId} in (${list})
    or not exists (select 1 from ad_booking_branches x where x.booking_id = ${adBookings.id})
    or exists (select 1 from ad_booking_branches x where x.booking_id = ${adBookings.id}
      and x.branch_id in (${list})))`;
}

/** Bookings that run at the branch (listed, or at every branch). */
export function runsAt(branchId: string): SQL {
  return sql`(not exists (select 1 from ad_booking_branches x where x.booking_id = ${adBookings.id})
    or exists (select 1 from ad_booking_branches x where x.booking_id = ${adBookings.id}
      and x.branch_id = ${branchId}::uuid))`;
}

/** Confirmed and running on the date. */
export function liveOn(date: string): SQL {
  return sql`(${adBookings.status} = 'confirmed' and ${adBookings.startsOn} <= ${date}::date
    and ${adBookings.endsOn} >= ${date}::date)`;
}

export function matchesText(q: string): SQL {
  const pattern = likePattern(q);
  return sql`(${adBookings.name} ilike ${pattern} or ${adBookings.number} ilike ${pattern}
    or ${suppliers.name} ilike ${pattern})`;
}

export async function findListRow(
  database: DbOrTx,
  id: string,
): Promise<BookingListRow | undefined> {
  const [row] = await database
    .select(LIST_SELECT)
    .from(adBookings)
    .innerJoin(suppliers, eq(suppliers.id, adBookings.supplierId))
    .where(eq(adBookings.id, id));
  return row ? { ...row.booking, supplierName: row.supplierName } : undefined;
}

export async function listBookings(
  database: DbOrTx,
  where: SQL | undefined,
  order: SQL,
  window: { readonly limit: number; readonly offset: number },
): Promise<{ rows: BookingListRow[]; total: number }> {
  const [rows, totals] = await Promise.all([
    database
      .select(LIST_SELECT)
      .from(adBookings)
      .innerJoin(suppliers, eq(suppliers.id, adBookings.supplierId))
      .where(where)
      .orderBy(order, asc(adBookings.id))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ count: sql<number>`count(*)::int` })
      .from(adBookings)
      .innerJoin(suppliers, eq(suppliers.id, adBookings.supplierId))
      .where(where),
  ]);
  return {
    rows: rows.map((row) => ({ ...row.booking, supplierName: row.supplierName })),
    total: totals[0]?.count ?? 0,
  };
}

export async function branchesOf(
  database: DbOrTx,
  bookingIds: readonly string[],
): Promise<{ bookingId: string; branchId: string }[]> {
  if (bookingIds.length === 0) return [];
  return database
    .select()
    .from(adBookingBranches)
    .where(inArray(adBookingBranches.bookingId, [...bookingIds]));
}

export async function creativesOf(
  database: DbOrTx,
  bookingIds: readonly string[],
): Promise<CreativeWithFile[]> {
  if (bookingIds.length === 0) return [];
  const rows = await database
    .select({
      creative: adBookingCreatives,
      file: { id: files.id, storageKey: files.storageKey, visibility: files.visibility },
    })
    .from(adBookingCreatives)
    .innerJoin(files, eq(files.id, adBookingCreatives.fileId))
    .where(inArray(adBookingCreatives.bookingId, [...bookingIds]))
    .orderBy(asc(adBookingCreatives.bookingId), asc(adBookingCreatives.position));
  return rows.map((row) => ({ ...row.creative, file: row.file }));
}

export async function productsOf(
  database: DbOrTx,
  bookingIds: readonly string[],
): Promise<BookingProductRow[]> {
  if (bookingIds.length === 0) return [];
  return database
    .select({
      bookingId: adBookingProducts.bookingId,
      productId: adBookingProducts.productId,
      name: products.name,
    })
    .from(adBookingProducts)
    .innerJoin(products, eq(products.id, adBookingProducts.productId))
    .where(inArray(adBookingProducts.bookingId, [...bookingIds]))
    .orderBy(asc(adBookingProducts.bookingId), asc(adBookingProducts.position));
}

/** Replaces a draft's branches, pictures and products (drafts only: nothing refers to them). */
export async function replaceChildren(
  tx: Tx,
  bookingId: string,
  children: {
    readonly branchIds: readonly string[];
    readonly creatives: readonly (typeof adBookingCreatives.$inferInsert)[];
    readonly productIds: readonly string[];
  },
): Promise<void> {
  await tx.delete(adBookingBranches).where(eq(adBookingBranches.bookingId, bookingId));
  await tx.delete(adBookingCreatives).where(eq(adBookingCreatives.bookingId, bookingId));
  await tx.delete(adBookingProducts).where(eq(adBookingProducts.bookingId, bookingId));
  if (children.branchIds.length > 0) {
    await tx
      .insert(adBookingBranches)
      .values(children.branchIds.map((branchId) => ({ bookingId, branchId })));
  }
  if (children.creatives.length > 0) {
    await tx.insert(adBookingCreatives).values([...children.creatives]);
  }
  if (children.productIds.length > 0) {
    await tx
      .insert(adBookingProducts)
      .values(
        children.productIds.map((productId, position) => ({ bookingId, productId, position })),
      );
  }
}

/** Picture ids already used by another booking or by any playlist image. */
export async function takenCreativeIds(
  database: DbOrTx,
  bookingId: string,
  ids: readonly string[],
): Promise<string[]> {
  if (ids.length === 0) return [];
  const [own, items] = await Promise.all([
    database
      .select({ id: adBookingCreatives.id, bookingId: adBookingCreatives.bookingId })
      .from(adBookingCreatives)
      .where(inArray(adBookingCreatives.id, [...ids])),
    database
      .select({ id: displayPlaylistItems.id })
      .from(displayPlaylistItems)
      .where(inArray(displayPlaylistItems.id, [...ids])),
  ]);
  return [
    ...own.filter((row) => row.bookingId !== bookingId).map((row) => row.id),
    ...items.map((row) => row.id),
  ];
}

/** The products with their selling state, to check a sponsored booking's list. */
export async function productStates(
  database: DbOrTx,
  ids: readonly string[],
): Promise<{ id: string; status: string; isOnline: boolean }[]> {
  if (ids.length === 0) return [];
  return database
    .select({ id: products.id, status: products.status, isOnline: products.isOnline })
    .from(products)
    .where(inArray(products.id, [...ids]));
}

export interface LiveSponsoredRow {
  readonly id: string;
  readonly pricing: string;
  readonly amountPaisa: number;
  readonly ratePerThousandPaisa: number | null;
  readonly keywords: readonly string[];
  readonly views: number;
}

/**
 * Confirmed sponsored bookings running today at the branch for the slot, the strongest first and,
 * among equals, the one shown least so far.
 */
export async function liveSponsored(
  database: DbOrTx,
  branchId: string,
  slot: SponsoredSlot,
  today: string,
): Promise<LiveSponsoredRow[]> {
  const rows = await rowsOf(
    database,
    sql`select b.id, b.pricing::text as pricing, b.amount_paisa, b.rate_per_thousand_paisa,
        b.keywords,
        (select count(*) from ad_events e
          where e.booking_id = b.id and e.kind = 'impression' and e.counted)::int as views
      from ad_bookings b
      where b.placement = 'sponsored_product' and b.status = 'confirmed'
        and b.starts_on <= ${today}::date and b.ends_on >= ${today}::date
        and ${slot}::sponsored_slot = any(b.slots)
        and (not exists (select 1 from ad_booking_branches x where x.booking_id = b.id)
          or exists (select 1 from ad_booking_branches x
            where x.booking_id = b.id and x.branch_id = ${branchId}::uuid))
      order by b.priority desc, views asc, b.id`,
  );
  return rows.map((row) => ({
    id: String(row.id),
    pricing: String(row.pricing),
    amountPaisa: num(row.amount_paisa),
    ratePerThousandPaisa:
      row.rate_per_thousand_paisa === null ? null : num(row.rate_per_thousand_paisa),
    keywords: Array.isArray(row.keywords) ? row.keywords.map(String) : [],
    views: num(row.views),
  }));
}

/**
 * D-227: serialises the views of one visitor, so two quick requests cannot both count the same
 * product (held until the transaction ends).
 */
export async function lockVisitor(tx: Tx, visitorHash: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${visitorHash}, 0))`);
}

/** D-227: the booking-product pairs already counted for the visitor since an instant. */
export async function countedViewKeys(
  tx: Tx,
  visitorHash: string,
  bookingIds: readonly string[],
  since: Date,
): Promise<Set<string>> {
  if (bookingIds.length === 0) return new Set();
  const rows = await tx
    .selectDistinct({ bookingId: adEvents.bookingId, productId: adEvents.productId })
    .from(adEvents)
    .where(
      and(
        eq(adEvents.visitorHash, visitorHash),
        eq(adEvents.counted, true),
        eq(adEvents.kind, "impression"),
        inArray(adEvents.bookingId, [...bookingIds]),
        gt(adEvents.occurredAt, since),
      ),
    );
  return new Set(rows.map((row) => `${row.bookingId}:${row.productId}`));
}

/** Inserts the events; a tap on a view already tapped is skipped. Returns the ids written. */
export async function insertEvents(
  tx: Tx,
  rows: readonly (typeof adEvents.$inferInsert)[],
): Promise<string[]> {
  if (rows.length === 0) return [];
  const written = await tx
    .insert(adEvents)
    .values([...rows])
    .onConflictDoNothing()
    .returning({ id: adEvents.id });
  return written.map((row) => row.id);
}

/**
 * D-227 addendum: the visitor's counted view of the same booking and product that an uncounted
 * view repeated, within the window before it (the latest one).
 */
export async function countedViewBehind(
  database: DbOrTx,
  view: EventRow,
  since: Date,
): Promise<EventRow | undefined> {
  if (view.visitorHash === null) return undefined;
  const [row] = await database
    .select()
    .from(adEvents)
    .where(
      and(
        eq(adEvents.kind, "impression"),
        eq(adEvents.counted, true),
        eq(adEvents.visitorHash, view.visitorHash),
        eq(adEvents.bookingId, view.bookingId),
        eq(adEvents.productId, view.productId),
        gt(adEvents.occurredAt, since),
        lte(adEvents.occurredAt, view.occurredAt),
      ),
    )
    .orderBy(desc(adEvents.occurredAt))
    .limit(1);
  return row;
}

export async function impressionsByIds(
  database: DbOrTx,
  ids: readonly string[],
): Promise<EventRow[]> {
  if (ids.length === 0) return [];
  return database
    .select()
    .from(adEvents)
    .where(and(inArray(adEvents.id, [...ids]), eq(adEvents.kind, "impression")));
}
