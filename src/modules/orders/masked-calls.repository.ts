/** ONL-29 (D-210): queries for masked calls. */
import { and, desc, eq, gte, inArray, or, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { maskedCalls, orders, users } from "../../db/schema";
import type { OrderRow } from "./orders.repository";

export type MaskedCallRow = typeof maskedCalls.$inferSelect;

export async function findCall(database: DbOrTx, id: string): Promise<MaskedCallRow | undefined> {
  const [row] = await database.select().from(maskedCalls).where(eq(maskedCalls.id, id));
  return row;
}

export async function lockCall(tx: Tx, id: string): Promise<MaskedCallRow | undefined> {
  const [row] = await tx.select().from(maskedCalls).where(eq(maskedCalls.id, id)).for("update");
  return row;
}

export async function insertCall(tx: Tx, row: typeof maskedCalls.$inferInsert): Promise<void> {
  await tx.insert(maskedCalls).values(row);
}

export async function updateCall(
  tx: DbOrTx,
  id: string,
  set: Partial<typeof maskedCalls.$inferInsert>,
): Promise<void> {
  await tx
    .update(maskedCalls)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(maskedCalls.id, id));
}

/** Calls one person started for one order since a time. */
export async function countRecent(
  database: DbOrTx,
  orderId: string,
  staffId: string,
  since: Date,
): Promise<number> {
  const [row] = await database
    .select({ n: sql<number>`count(*)::int` })
    .from(maskedCalls)
    .where(
      and(
        eq(maskedCalls.orderId, orderId),
        eq(maskedCalls.staffId, staffId),
        gte(maskedCalls.requestedAt, since),
      ),
    );
  return row?.n ?? 0;
}

export function callsOf(database: DbOrTx, orderId: string) {
  return database
    .select({ call: maskedCalls, staffName: users.name })
    .from(maskedCalls)
    .leftJoin(users, eq(users.id, maskedCalls.staffId))
    .where(eq(maskedCalls.orderId, orderId))
    .orderBy(desc(maskedCalls.requestedAt));
}

/** The customer's orders out for delivery, or delivered since a time, newest first. */
export function reachableOrdersOf(
  database: DbOrTx,
  phone: string,
  deliveredSince: Date,
): Promise<OrderRow[]> {
  return database
    .select()
    .from(orders)
    .where(
      and(
        eq(orders.contactPhone, phone),
        eq(orders.fulfilment, "delivery"),
        or(
          inArray(orders.status, ["out_for_delivery"]),
          and(eq(orders.status, "delivered"), gte(orders.deliveredAt, deliveredSince)),
        ),
      ),
    )
    .orderBy(desc(orders.updatedAt));
}
