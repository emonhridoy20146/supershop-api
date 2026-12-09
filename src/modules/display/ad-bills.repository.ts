/**
 * ADS-02 (D-225): proof-of-play figures and ad bills. Every query names its columns, so the same
 * functions run for staff and inside the supplier portal's row-level-security transaction.
 */
import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { adBookingBills, adBookingCreatives, adBookings, suppliers } from "../../db/schema";
import { num, rowsOf } from "../reports/report-kit";

export type BillRow = typeof adBookingBills.$inferSelect;

export interface BillListRow extends BillRow {
  readonly bookingNumber: string;
  readonly bookingName: string;
  readonly placement: (typeof adBookings.$inferSelect)["placement"];
  readonly supplierName: string;
  readonly supplierBin: string | null;
}

/** The booking columns the portal may read (migration 0163). */
export const BOOKING_COLUMNS = {
  id: adBookings.id,
  number: adBookings.number,
  branchId: adBookings.branchId,
  supplierId: adBookings.supplierId,
  name: adBookings.name,
  placement: adBookings.placement,
  status: adBookings.status,
  startsOn: adBookings.startsOn,
  endsOn: adBookings.endsOn,
  pricing: adBookings.pricing,
  amountPaisa: adBookings.amountPaisa,
  ratePerThousandPaisa: adBookings.ratePerThousandPaisa,
  guaranteedUnits: adBookings.guaranteedUnits,
  slots: adBookings.slots,
  keywords: adBookings.keywords,
  playlistId: adBookings.playlistId,
  cancelledAt: adBookings.cancelledAt,
};

export interface PortalBookingRow {
  readonly id: string;
  readonly number: string;
  readonly branchId: string;
  readonly supplierId: string;
  readonly name: string;
  readonly placement: BillListRow["placement"];
  readonly status: (typeof adBookings.$inferSelect)["status"];
  readonly startsOn: string;
  readonly endsOn: string;
  readonly pricing: (typeof adBookings.$inferSelect)["pricing"];
  readonly amountPaisa: number;
  readonly ratePerThousandPaisa: number | null;
  readonly guaranteedUnits: number | null;
  readonly slots: (typeof adBookings.$inferSelect)["slots"];
  readonly keywords: string[];
  readonly playlistId: string | null;
  readonly cancelledAt: Date | null;
}

export async function findBookingColumns(
  database: DbOrTx,
  id: string,
): Promise<PortalBookingRow | undefined> {
  const [row] = await database
    .select(BOOKING_COLUMNS)
    .from(adBookings)
    .where(eq(adBookings.id, id));
  return row;
}

export async function listBookingColumns(
  database: DbOrTx,
  where: SQL | undefined,
  order: SQL,
  window: { readonly limit: number; readonly offset: number },
): Promise<{ rows: PortalBookingRow[]; total: number }> {
  const [rows, totals] = await Promise.all([
    database
      .select(BOOKING_COLUMNS)
      .from(adBookings)
      .where(where)
      .orderBy(order, asc(adBookings.id))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ count: sql<number>`count(*)::int` })
      .from(adBookings)
      .where(where),
  ]);
  return { rows, total: totals[0]?.count ?? 0 };
}

export interface DeliveryRow {
  readonly date: string;
  readonly branchId: string;
  /** Completed plays or counted views. */
  readonly units: number;
  /** D-227: views served again to the same visitor within the window (not counted). */
  readonly excluded: number;
  readonly started: number;
  readonly playedMs: number;
  readonly clicks: number;
}

/** What a booking delivered per day and branch between two dates (inclusive). */
export async function deliveries(
  database: DbOrTx,
  booking: Pick<PortalBookingRow, "id" | "placement" | "playlistId">,
  from: string,
  to: string,
): Promise<DeliveryRow[]> {
  const sponsored = booking.placement === "sponsored_product";
  if (!sponsored && booking.playlistId === null) return [];
  const query = sponsored
    ? sql`select e.business_date::text as date, e.branch_id,
          count(*) filter (where e.kind = 'impression' and e.counted) as units,
          count(*) filter (where e.kind = 'impression' and not e.counted) as excluded,
          0 as started, 0 as played_ms,
          count(*) filter (where e.kind = 'click') as clicks
        from ad_events e
        where e.booking_id = ${booking.id}
          and e.business_date between ${from}::date and ${to}::date
        group by 1, 2`
    : sql`select p.business_date::text as date, p.branch_id,
          count(*) filter (where p.completed) as units, 0 as excluded, count(*) as started,
          coalesce(sum(p.played_ms), 0) as played_ms, 0 as clicks
        from display_plays p
        where p.playlist_id = ${booking.playlistId}
          and p.business_date between ${from}::date and ${to}::date
        group by 1, 2`;
  const rows = await rowsOf(database, sql`${query} order by 1, 2`);
  return rows.map((row) => ({
    date: String(row.date),
    branchId: String(row.branch_id),
    units: num(row.units),
    excluded: num(row.excluded),
    started: num(row.started),
    playedMs: num(row.played_ms),
    clicks: num(row.clicks),
  }));
}

/** Units delivered from the start of the booking up to a date. */
export async function unitsThrough(
  database: DbOrTx,
  booking: Pick<PortalBookingRow, "id" | "placement" | "playlistId" | "startsOn">,
  through: string,
): Promise<number> {
  const rows = await deliveries(database, booking, booking.startsOn, through);
  return rows.reduce((total, row) => total + row.units, 0);
}

const BILL_SELECT = {
  bill: adBookingBills,
  bookingNumber: adBookings.number,
  bookingName: adBookings.name,
  placement: adBookings.placement,
  supplierName: suppliers.name,
  supplierBin: suppliers.bin,
};

function billRow(row: {
  bill: BillRow;
  bookingNumber: string;
  bookingName: string;
  placement: BillListRow["placement"];
  supplierName: string;
  supplierBin: string | null;
}): BillListRow {
  return {
    ...row.bill,
    bookingNumber: row.bookingNumber,
    bookingName: row.bookingName,
    placement: row.placement,
    supplierName: row.supplierName,
    supplierBin: row.supplierBin,
  };
}

export async function findBill(database: DbOrTx, id: string): Promise<BillListRow | undefined> {
  const [row] = await database
    .select(BILL_SELECT)
    .from(adBookingBills)
    .innerJoin(adBookings, eq(adBookings.id, adBookingBills.bookingId))
    .innerJoin(suppliers, eq(suppliers.id, adBookingBills.supplierId))
    .where(eq(adBookingBills.id, id));
  return row ? billRow(row) : undefined;
}

export async function listBills(
  database: DbOrTx,
  where: SQL | undefined,
  order: SQL,
  window: { readonly limit: number; readonly offset: number },
): Promise<{ rows: BillListRow[]; total: number }> {
  const [rows, totals] = await Promise.all([
    database
      .select(BILL_SELECT)
      .from(adBookingBills)
      .innerJoin(adBookings, eq(adBookings.id, adBookingBills.bookingId))
      .innerJoin(suppliers, eq(suppliers.id, adBookingBills.supplierId))
      .where(where)
      .orderBy(order, desc(adBookingBills.id))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ count: sql<number>`count(*)::int` })
      .from(adBookingBills)
      .where(where),
  ]);
  return { rows: rows.map(billRow), total: totals[0]?.count ?? 0 };
}

/** The booking's bills not cancelled, latest first (locked when in a transaction that asks). */
export async function postedBills(database: DbOrTx, bookingId: string): Promise<BillRow[]> {
  return database
    .select()
    .from(adBookingBills)
    .where(and(eq(adBookingBills.bookingId, bookingId), eq(adBookingBills.status, "posted")))
    .orderBy(desc(adBookingBills.unitsTo), desc(adBookingBills.createdAt));
}

export async function lockBill(tx: Tx, id: string): Promise<BillRow | undefined> {
  const [row] = await tx
    .select()
    .from(adBookingBills)
    .where(eq(adBookingBills.id, id))
    .for("update");
  return row;
}

export async function insertBill(tx: Tx, row: typeof adBookingBills.$inferInsert): Promise<void> {
  await tx.insert(adBookingBills).values(row);
}

export async function updateBill(
  tx: Tx,
  id: string,
  patch: Partial<typeof adBookingBills.$inferInsert>,
): Promise<void> {
  await tx.update(adBookingBills).set(patch).where(eq(adBookingBills.id, id));
}

/** Bills booked at one of the branches. */
export function billBranchIn(branchIds: readonly string[]): SQL {
  return branchIds.length === 0 ? sql`false` : inArray(adBookingBills.branchId, [...branchIds]);
}

/** Serialises billing of one booking (two bills at once would both count the same units). */
export async function lockBookingForBill(tx: Tx, id: string): Promise<{ id: string } | undefined> {
  const [row] = await tx
    .select({ id: adBookings.id })
    .from(adBookings)
    .where(eq(adBookings.id, id))
    .for("update");
  return row;
}

/** A booking's pictures without their files (the supplier portal may not read files). */
export async function creativeColumns(
  database: DbOrTx,
  bookingIds: readonly string[],
): Promise<{ id: string; bookingId: string; durationSeconds: number; title: string | null }[]> {
  if (bookingIds.length === 0) return [];
  return database
    .select({
      id: adBookingCreatives.id,
      bookingId: adBookingCreatives.bookingId,
      durationSeconds: adBookingCreatives.durationSeconds,
      title: adBookingCreatives.title,
    })
    .from(adBookingCreatives)
    .where(inArray(adBookingCreatives.bookingId, [...bookingIds]))
    .orderBy(asc(adBookingCreatives.bookingId), asc(adBookingCreatives.position));
}
