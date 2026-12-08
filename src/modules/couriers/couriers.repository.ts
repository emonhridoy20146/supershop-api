import { and, desc, eq, inArray, isNull, lte, notInArray, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbOrTx, Tx } from "../../db/client";
import {
  courierRiskChecks,
  branches,
  cashAccounts,
  courierBookings,
  courierRemittanceLines,
  courierRemittances,
  orderItems,
  orders,
  products,
  users,
  variants,
} from "../../db/schema";
import type { CourierProvider } from "@supershop/shared";

export type BookingRow = typeof courierBookings.$inferSelect;
export type RemittanceRow = typeof courierRemittances.$inferSelect;

const booker = alias(users, "booker");
const riskAcceptor = alias(users, "risk_acceptor");
const creator = alias(users, "remittance_creator");
const poster = alias(users, "remittance_poster");

// Bookings ---------------------------------------------------------------------------------------

export async function insertBooking(tx: Tx, row: typeof courierBookings.$inferInsert) {
  await tx.insert(courierBookings).values(row);
}

export async function findBooking(database: DbOrTx, id: string) {
  const [row] = await database.select().from(courierBookings).where(eq(courierBookings.id, id));
  return row ?? null;
}

export async function lockBooking(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(courierBookings)
    .where(eq(courierBookings.id, id))
    .for("update");
  return row ?? null;
}

export async function updateBooking(
  tx: Tx,
  id: string,
  values: Partial<typeof courierBookings.$inferInsert>,
) {
  await tx
    .update(courierBookings)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(courierBookings.id, id));
}

/** The order's live booking (not failed or cancelled), locked. */
export async function lockLiveBookingOf(tx: Tx, orderId: string) {
  const [row] = await tx
    .select()
    .from(courierBookings)
    .where(
      and(
        eq(courierBookings.orderId, orderId),
        notInArray(courierBookings.status, ["cancelled", "failed"]),
      ),
    )
    .for("update");
  return row ?? null;
}

export async function findByConsignment(
  database: DbOrTx,
  courier: CourierProvider,
  consignmentIds: readonly string[],
) {
  if (consignmentIds.length === 0) return [];
  const upper = consignmentIds.map((value) => value.toUpperCase());
  return database
    .select()
    .from(courierBookings)
    .where(
      and(
        eq(courierBookings.courier, courier),
        or(
          inArray(sql`upper(${courierBookings.consignmentId})`, upper),
          inArray(sql`upper(${courierBookings.trackingCode})`, upper),
        ),
      ),
    );
}

/** The latest booking of each order (live first, else the newest). */
export async function bookingsOfOrders(database: DbOrTx, orderIds: readonly string[]) {
  if (orderIds.length === 0) return [];
  return database
    .select()
    .from(courierBookings)
    .where(inArray(courierBookings.orderId, [...orderIds]))
    .orderBy(desc(courierBookings.createdAt));
}

/** Parcels the courier still has: asked about by the tracking job, least recently first. */
export async function dueForTracking(database: DbOrTx, checkedBefore: Date, limit: number) {
  return database
    .select()
    .from(courierBookings)
    .where(
      and(
        inArray(courierBookings.status, ["booked", "picked_up", "in_transit"]),
        or(
          isNull(courierBookings.lastCheckedAt),
          lte(courierBookings.lastCheckedAt, checkedBefore),
        ),
      ),
    )
    .orderBy(sql`${courierBookings.lastCheckedAt} asc nulls first`)
    .limit(limit);
}

export async function listBookings(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: { limit: number; offset: number },
) {
  const [rows, [count]] = await Promise.all([
    database
      .select({
        booking: courierBookings,
        orderNumber: orders.number,
        contactName: orders.contactName,
        contactPhone: orders.contactPhone,
        address: orders.address,
        branchCode: branches.code,
        branchName: branches.name,
        bookedByName: booker.name,
        riskCheck: courierRiskChecks,
        riskAcceptedByName: riskAcceptor.name,
      })
      .from(courierBookings)
      .innerJoin(orders, eq(orders.id, courierBookings.orderId))
      .innerJoin(branches, eq(branches.id, courierBookings.branchId))
      .leftJoin(booker, eq(booker.id, courierBookings.bookedBy))
      .leftJoin(courierRiskChecks, eq(courierRiskChecks.id, courierBookings.riskCheckId))
      .leftJoin(riskAcceptor, eq(riskAcceptor.id, courierBookings.riskAcceptedBy))
      .where(where)
      .orderBy(...orderBy, desc(courierBookings.id))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(courierBookings)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

// Remittances ------------------------------------------------------------------------------------

export async function insertRemittance(
  tx: Tx,
  row: typeof courierRemittances.$inferInsert,
  lines: (typeof courierRemittanceLines.$inferInsert)[],
) {
  await tx.insert(courierRemittances).values(row);
  if (lines.length > 0) await tx.insert(courierRemittanceLines).values(lines);
}

export async function findRemittance(database: DbOrTx, id: string) {
  const [row] = await database
    .select()
    .from(courierRemittances)
    .where(eq(courierRemittances.id, id));
  return row ?? null;
}

export async function findRemittanceByReference(
  database: DbOrTx,
  courier: CourierProvider,
  reference: string,
) {
  const [row] = await database
    .select()
    .from(courierRemittances)
    .where(
      and(
        eq(courierRemittances.courier, courier),
        sql`lower(${courierRemittances.reference}) = lower(${reference})`,
      ),
    );
  return row ?? null;
}

export async function lockRemittance(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(courierRemittances)
    .where(eq(courierRemittances.id, id))
    .for("update");
  return row ?? null;
}

export async function updateRemittance(
  tx: Tx,
  id: string,
  values: Partial<typeof courierRemittances.$inferInsert>,
) {
  await tx
    .update(courierRemittances)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(courierRemittances.id, id));
}

export async function remittanceLines(database: DbOrTx, remittanceId: string) {
  return database
    .select({
      line: courierRemittanceLines,
      orderId: orders.id,
      orderNumber: orders.number,
      branchCode: branches.code,
      branchName: branches.name,
    })
    .from(courierRemittanceLines)
    .leftJoin(courierBookings, eq(courierBookings.id, courierRemittanceLines.bookingId))
    .leftJoin(orders, eq(orders.id, courierBookings.orderId))
    .leftJoin(branches, eq(branches.id, courierRemittanceLines.branchId))
    .where(eq(courierRemittanceLines.remittanceId, remittanceId))
    .orderBy(courierRemittanceLines.lineNo);
}

export async function markRemitted(tx: Tx, remittanceId: string, bookingIds: readonly string[]) {
  if (bookingIds.length === 0) return;
  await tx
    .update(courierBookings)
    .set({ remittanceId, updatedAt: new Date() })
    .where(and(inArray(courierBookings.id, [...bookingIds]), isNull(courierBookings.remittanceId)));
}

export async function listRemittances(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: { limit: number; offset: number },
) {
  const [rows, [count]] = await Promise.all([
    database
      .select({
        remittance: courierRemittances,
        cashAccountName: cashAccounts.name,
        createdByName: creator.name,
        postedByName: poster.name,
      })
      .from(courierRemittances)
      .innerJoin(cashAccounts, eq(cashAccounts.id, courierRemittances.cashAccountId))
      .innerJoin(creator, eq(creator.id, courierRemittances.createdBy))
      .leftJoin(poster, eq(poster.id, courierRemittances.postedBy))
      .where(where)
      .orderBy(...orderBy, desc(courierRemittances.id))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(courierRemittances)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

/** CAT-23: the courier facts of each product on an order. */
export async function courierFactsOfOrder(database: DbOrTx, orderId: string) {
  return database
    .selectDistinct({
      productName: products.name,
      courierSafe: products.courierSafe,
      courierHazards: products.courierHazards,
      storageCondition: products.storageCondition,
    })
    .from(orderItems)
    .innerJoin(variants, eq(variants.id, orderItems.variantId))
    .innerJoin(products, eq(products.id, variants.productId))
    .where(eq(orderItems.orderId, orderId));
}
