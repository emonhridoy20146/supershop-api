import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbOrTx, Tx } from "../../db/client";
import {
  branches,
  cashAccounts,
  orders,
  paymentIntents,
  paymentRefunds,
  paymentSettlementLines,
  paymentSettlements,
  users,
} from "../../db/schema";

export type IntentRow = typeof paymentIntents.$inferSelect;
export type RefundRow = typeof paymentRefunds.$inferSelect;
export type SettlementRow = typeof paymentSettlements.$inferSelect;

export async function branchName(database: DbOrTx, id: string): Promise<string> {
  const [row] = await database
    .select({ name: branches.name })
    .from(branches)
    .where(eq(branches.id, id));
  return row?.name ?? "";
}

// Intents ---------------------------------------------------------------------------------------

export async function insertIntent(tx: Tx, row: typeof paymentIntents.$inferInsert) {
  await tx.insert(paymentIntents).values(row);
}

export async function findIntent(database: DbOrTx, id: string) {
  const [row] = await database.select().from(paymentIntents).where(eq(paymentIntents.id, id));
  return row ?? null;
}

export async function lockIntent(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(paymentIntents)
    .where(eq(paymentIntents.id, id))
    .for("update");
  return row ?? null;
}

export async function findByReference(database: DbOrTx, reference: string) {
  const [row] = await database
    .select()
    .from(paymentIntents)
    .where(eq(paymentIntents.reference, reference));
  return row ?? null;
}

/** A transaction id already used by another payment of the provider. */
export async function findByTransaction(
  database: DbOrTx,
  provider: IntentRow["provider"],
  transactionId: string,
) {
  const [row] = await database
    .select()
    .from(paymentIntents)
    .where(
      and(eq(paymentIntents.provider, provider), eq(paymentIntents.transactionId, transactionId)),
    );
  return row ?? null;
}

export async function updateIntent(
  tx: Tx,
  id: string,
  set: Partial<typeof paymentIntents.$inferInsert>,
) {
  await tx
    .update(paymentIntents)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(paymentIntents.id, id));
}

/** An order's attempts, newest first, locked. */
export async function lockIntentsOfOrder(tx: Tx, orderId: string) {
  return tx
    .select()
    .from(paymentIntents)
    .where(eq(paymentIntents.orderId, orderId))
    .orderBy(desc(paymentIntents.createdAt), desc(paymentIntents.id))
    .for("update");
}

/** CRD-19 (D-201): a customer's repayment attempts, newest first, locked. */
export async function lockRepaymentsOf(tx: Tx, customerId: string) {
  return tx
    .select()
    .from(paymentIntents)
    .where(
      and(
        eq(paymentIntents.customerId, customerId),
        eq(paymentIntents.purpose, "credit_repayment"),
      ),
    )
    .orderBy(desc(paymentIntents.createdAt), desc(paymentIntents.id))
    .for("update");
}

/** CRD-19: a customer's latest repayment attempts, newest first. */
export async function repaymentsOf(database: DbOrTx, customerId: string, limit: number) {
  return database
    .select()
    .from(paymentIntents)
    .where(
      and(
        eq(paymentIntents.customerId, customerId),
        eq(paymentIntents.purpose, "credit_repayment"),
      ),
    )
    .orderBy(desc(paymentIntents.createdAt), desc(paymentIntents.id))
    .limit(limit);
}

export async function intentsOfOrders(database: DbOrTx, orderIds: readonly string[]) {
  if (orderIds.length === 0) return [];
  return database
    .select()
    .from(paymentIntents)
    .where(inArray(paymentIntents.orderId, [...orderIds]))
    .orderBy(desc(paymentIntents.createdAt), desc(paymentIntents.id));
}

/** Open attempts past their time (`created` / `pending`). */
export async function dueToExpire(database: DbOrTx, now: Date, limit: number) {
  return database
    .select()
    .from(paymentIntents)
    .where(
      and(
        inArray(paymentIntents.status, ["created", "pending"]),
        lte(paymentIntents.expiresAt, now),
      ),
    )
    .orderBy(asc(paymentIntents.expiresAt))
    .limit(limit);
}

/** ONL-23: holds no longer wanted (cancelled, lapsed or failed) and not yet released. */
export async function holdsToRelease(database: DbOrTx, limit: number) {
  return database
    .select()
    .from(paymentIntents)
    .where(
      and(
        isNotNull(paymentIntents.authorizedPaisa),
        isNull(paymentIntents.voidedAt),
        inArray(paymentIntents.status, ["cancelled", "expired", "failed"]),
      ),
    )
    .orderBy(asc(paymentIntents.authorizedAt))
    .limit(limit);
}

/** ONL-23: holds taken on or before `before` and still neither taken nor released. */
export async function lapsedHolds(database: DbOrTx, before: Date, limit: number) {
  return database
    .select({ id: paymentIntents.id })
    .from(paymentIntents)
    .where(and(eq(paymentIntents.status, "authorized"), lte(paymentIntents.authorizedAt, before)))
    .orderBy(asc(paymentIntents.authorizedAt))
    .limit(limit);
}

const confirmer = alias(users, "confirmer");

export async function listIntents(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: { limit: number; offset: number },
) {
  const [rows, [count]] = await Promise.all([
    database
      .select({
        intent: paymentIntents,
        branchCode: branches.code,
        branchName: branches.name,
        orderNumber: orders.number,
        confirmedByName: confirmer.name,
      })
      .from(paymentIntents)
      .innerJoin(branches, eq(branches.id, paymentIntents.branchId))
      .leftJoin(orders, eq(orders.id, paymentIntents.orderId))
      .leftJoin(confirmer, eq(confirmer.id, paymentIntents.confirmedBy))
      .where(where)
      .orderBy(...orderBy, desc(paymentIntents.id))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(paymentIntents)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

// Refunds ---------------------------------------------------------------------------------------

export async function insertRefund(tx: Tx, row: typeof paymentRefunds.$inferInsert) {
  await tx.insert(paymentRefunds).values(row);
}

export async function findRefund(database: DbOrTx, id: string) {
  const [row] = await database.select().from(paymentRefunds).where(eq(paymentRefunds.id, id));
  return row ?? null;
}

export async function lockRefund(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(paymentRefunds)
    .where(eq(paymentRefunds.id, id))
    .for("update");
  return row ?? null;
}

export async function updateRefund(
  tx: Tx,
  id: string,
  set: Partial<typeof paymentRefunds.$inferInsert>,
) {
  await tx
    .update(paymentRefunds)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(paymentRefunds.id, id));
}

/** Refunds to send (or ask about) now; claimed one at a time by the refunds job. */
export async function dueRefunds(database: DbOrTx, now: Date, limit: number) {
  return database
    .select({ id: paymentRefunds.id })
    .from(paymentRefunds)
    .where(
      and(
        inArray(paymentRefunds.status, ["requested", "processing"]),
        lte(paymentRefunds.nextAttemptAt, now),
      ),
    )
    .orderBy(asc(paymentRefunds.nextAttemptAt))
    .limit(limit);
}

const requester = alias(users, "requester");
const refundIntent = alias(paymentIntents, "refund_intent");

export async function listRefunds(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: { limit: number; offset: number },
) {
  const base = database
    .select({
      refund: paymentRefunds,
      provider: refundIntent.provider,
      orderId: refundIntent.orderId,
      orderNumber: orders.number,
      branchCode: branches.code,
      branchName: branches.name,
      requestedByName: requester.name,
    })
    .from(paymentRefunds)
    .innerJoin(refundIntent, eq(refundIntent.id, paymentRefunds.intentId))
    .innerJoin(branches, eq(branches.id, paymentRefunds.branchId))
    .leftJoin(orders, eq(orders.id, refundIntent.orderId))
    .leftJoin(requester, eq(requester.id, paymentRefunds.requestedBy));
  const [rows, [count]] = await Promise.all([
    base
      .where(where)
      .orderBy(...orderBy, desc(paymentRefunds.id))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(paymentRefunds)
      .innerJoin(refundIntent, eq(refundIntent.id, paymentRefunds.intentId))
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

export { refundIntent };

// Settlements (PAY-07) --------------------------------------------------------------------------

export async function insertSettlement(
  tx: Tx,
  row: typeof paymentSettlements.$inferInsert,
  lines: readonly (typeof paymentSettlementLines.$inferInsert)[],
) {
  await tx.insert(paymentSettlements).values(row);
  if (lines.length > 0) await tx.insert(paymentSettlementLines).values([...lines]);
}

export async function findSettlementByReference(
  database: DbOrTx,
  provider: SettlementRow["provider"],
  reference: string,
) {
  const [row] = await database
    .select()
    .from(paymentSettlements)
    .where(
      and(
        eq(paymentSettlements.provider, provider),
        sql`lower(${paymentSettlements.reference}) = lower(${reference})`,
      ),
    );
  return row ?? null;
}

export async function findSettlement(database: DbOrTx, id: string) {
  const [row] = await database
    .select()
    .from(paymentSettlements)
    .where(eq(paymentSettlements.id, id));
  return row ?? null;
}

export async function lockSettlement(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(paymentSettlements)
    .where(eq(paymentSettlements.id, id))
    .for("update");
  return row ?? null;
}

export async function updateSettlement(
  tx: Tx,
  id: string,
  set: Partial<typeof paymentSettlements.$inferInsert>,
) {
  await tx
    .update(paymentSettlements)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(paymentSettlements.id, id));
}

export async function settlementLines(database: DbOrTx, settlementId: string) {
  return database
    .select({
      line: paymentSettlementLines,
      branchCode: branches.code,
      branchName: branches.name,
    })
    .from(paymentSettlementLines)
    .leftJoin(branches, eq(branches.id, paymentSettlementLines.branchId))
    .where(eq(paymentSettlementLines.settlementId, settlementId))
    .orderBy(asc(paymentSettlementLines.lineNo));
}

/** Paid intents of the provider by transaction id (upper case), with whether already settled. */
export async function intentsByTransaction(
  database: DbOrTx,
  provider: IntentRow["provider"],
  transactionIds: readonly string[],
) {
  if (transactionIds.length === 0) return [];
  return database
    .select()
    .from(paymentIntents)
    .where(
      and(
        eq(paymentIntents.provider, provider),
        inArray(sql<string>`upper(${paymentIntents.transactionId})`, [...transactionIds]),
      ),
    );
}

export async function refundsByProviderRef(
  database: DbOrTx,
  provider: IntentRow["provider"],
  refs: readonly string[],
) {
  if (refs.length === 0) return [];
  return database
    .select({ refund: paymentRefunds })
    .from(paymentRefunds)
    .innerJoin(paymentIntents, eq(paymentIntents.id, paymentRefunds.intentId))
    .where(
      and(
        eq(paymentIntents.provider, provider),
        eq(paymentRefunds.status, "succeeded"),
        inArray(sql<string>`upper(${paymentRefunds.providerRef})`, [...refs]),
      ),
    );
}

export async function markSettled(
  tx: Tx,
  settlementId: string,
  intentIds: readonly string[],
  refundIds: readonly string[],
) {
  if (intentIds.length > 0) {
    await tx
      .update(paymentIntents)
      .set({ settlementId, updatedAt: new Date() })
      .where(and(inArray(paymentIntents.id, [...intentIds]), isNull(paymentIntents.settlementId)));
  }
  if (refundIds.length > 0) {
    await tx
      .update(paymentRefunds)
      .set({ settlementId, updatedAt: new Date() })
      .where(and(inArray(paymentRefunds.id, [...refundIds]), isNull(paymentRefunds.settlementId)));
  }
}

const poster = alias(users, "poster");
const creator = alias(users, "creator");

export async function listSettlements(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: { limit: number; offset: number },
) {
  const [rows, [count]] = await Promise.all([
    database
      .select({
        settlement: paymentSettlements,
        cashAccountName: cashAccounts.name,
        createdByName: creator.name,
        postedByName: poster.name,
      })
      .from(paymentSettlements)
      .innerJoin(cashAccounts, eq(cashAccounts.id, paymentSettlements.cashAccountId))
      .innerJoin(creator, eq(creator.id, paymentSettlements.createdBy))
      .leftJoin(poster, eq(poster.id, paymentSettlements.postedBy))
      .where(where)
      .orderBy(...orderBy, desc(paymentSettlements.id))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(paymentSettlements)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

/** PAY-07: per provider, what was paid, refunded and settled in the period. */
export async function reconciliation(database: DbOrTx, from: Date, to: Date, overdueBefore: Date) {
  const paid = await database
    .select({
      provider: paymentIntents.provider,
      paidPaisa: sql<string>`coalesce(sum(${paymentIntents.amountPaisa}), 0)`,
      unsettledPaisa: sql<string>`coalesce(sum(${paymentIntents.amountPaisa}) filter (where ${paymentIntents.settlementId} is null), 0)`,
      unsettledCount: sql<number>`(count(*) filter (where ${paymentIntents.settlementId} is null))::int`,
      overdueCount: sql<number>`(count(*) filter (where ${paymentIntents.settlementId} is null and ${paymentIntents.paidAt} < ${overdueBefore}))::int`,
    })
    .from(paymentIntents)
    .where(
      and(
        sql`${paymentIntents.paidAt} >= ${from} and ${paymentIntents.paidAt} < ${to}`,
        ne(paymentIntents.status, "failed"),
      ),
    )
    .groupBy(paymentIntents.provider);
  const refunded = await database
    .select({
      provider: paymentIntents.provider,
      refundedPaisa: sql<string>`coalesce(sum(${paymentRefunds.amountPaisa}), 0)`,
      unsettledPaisa: sql<string>`coalesce(sum(${paymentRefunds.amountPaisa}) filter (where ${paymentRefunds.settlementId} is null), 0)`,
    })
    .from(paymentRefunds)
    .innerJoin(paymentIntents, eq(paymentIntents.id, paymentRefunds.intentId))
    .where(
      and(
        eq(paymentRefunds.status, "succeeded"),
        sql`${paymentRefunds.completedAt} >= ${from} and ${paymentRefunds.completedAt} < ${to}`,
      ),
    )
    .groupBy(paymentIntents.provider);
  const settled = await database
    .select({
      provider: paymentSettlements.provider,
      grossPaisa: sql<string>`coalesce(sum(${paymentSettlements.grossPaisa}), 0)`,
      feePaisa: sql<string>`coalesce(sum(${paymentSettlements.feePaisa}), 0)`,
    })
    .from(paymentSettlements)
    .where(
      and(
        eq(paymentSettlements.status, "posted"),
        sql`${paymentSettlements.settledOn} >= (${from} at time zone 'Asia/Dhaka')::date and ${paymentSettlements.settledOn} < (${to} at time zone 'Asia/Dhaka')::date`,
      ),
    )
    .groupBy(paymentSettlements.provider);
  return { paid, refunded, settled };
}

/** ONL-30 (D-210): an order's door QRs still waiting to be paid. */
export function openOrderQrs(tx: Tx, orderId: string) {
  return tx
    .select()
    .from(paymentIntents)
    .where(
      and(
        eq(paymentIntents.orderId, orderId),
        eq(paymentIntents.purpose, "order_cod"),
        eq(paymentIntents.status, "pending"),
      ),
    )
    .for("update");
}
