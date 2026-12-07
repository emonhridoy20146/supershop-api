import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  branches,
  customers,
  giftCardBatches,
  giftCardLedger,
  giftCards,
  saleReturns,
  storedValueTransactions,
  users,
} from "../../db/schema";

export type GiftCardRow = typeof giftCards.$inferSelect;
export type GiftCardEntryRow = typeof giftCardLedger.$inferSelect;
export type StoredValueRow = typeof storedValueTransactions.$inferSelect;

export async function insertBatch(tx: Tx, row: typeof giftCardBatches.$inferInsert) {
  await tx.insert(giftCardBatches).values(row);
}

export async function findBatch(database: DbOrTx, id: string) {
  const [row] = await database.select().from(giftCardBatches).where(eq(giftCardBatches.id, id));
  return row ?? null;
}

/** Inserts cards whose number hash is new; returns the hashes that were taken already. */
export async function insertCards(
  tx: Tx,
  rows: readonly (typeof giftCards.$inferInsert)[],
): Promise<Set<string>> {
  if (rows.length === 0) return new Set();
  const inserted = await tx
    .insert(giftCards)
    .values([...rows])
    .onConflictDoNothing({ target: giftCards.codeHash })
    .returning({ codeHash: giftCards.codeHash });
  const done = new Set(inserted.map((row) => row.codeHash));
  return new Set(rows.map((row) => row.codeHash).filter((hash) => !done.has(hash)));
}

export async function lockByHash(tx: Tx, codeHash: string): Promise<GiftCardRow | null> {
  const [row] = await tx
    .select()
    .from(giftCards)
    .where(eq(giftCards.codeHash, codeHash))
    .for("update");
  return row ?? null;
}

export async function lockById(tx: Tx, id: string): Promise<GiftCardRow | null> {
  const [row] = await tx.select().from(giftCards).where(eq(giftCards.id, id)).for("update");
  return row ?? null;
}

export async function findByHash(database: DbOrTx, codeHash: string) {
  const [row] = await database.select().from(giftCards).where(eq(giftCards.codeHash, codeHash));
  return row ?? null;
}

export async function updateCard(tx: Tx, id: string, set: Partial<typeof giftCards.$inferInsert>) {
  await tx
    .update(giftCards)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(giftCards.id, id));
}

export async function insertEntry(tx: Tx, row: typeof giftCardLedger.$inferInsert) {
  await tx.insert(giftCardLedger).values(row);
}

export async function entryExists(database: DbOrTx, refType: string, refId: string) {
  const [row] = await database
    .select({ id: giftCardLedger.id })
    .from(giftCardLedger)
    .where(and(eq(giftCardLedger.refType, refType), eq(giftCardLedger.refId, refId)))
    .limit(1);
  return row !== undefined;
}

const cardColumns = {
  card: giftCards,
  customerName: customers.name,
  branch: { id: branches.id, code: branches.code, name: branches.name },
};

export async function cardsWithNames(database: DbOrTx, where: SQL | undefined) {
  return database
    .select(cardColumns)
    .from(giftCards)
    .leftJoin(customers, eq(customers.id, giftCards.customerId))
    .leftJoin(branches, eq(branches.id, giftCards.soldBranchId))
    .where(where);
}

export async function listCards(
  database: DbOrTx,
  where: SQL | undefined,
  order: SQL[],
  page: { limit: number; offset: number },
) {
  const rows = await database
    .select(cardColumns)
    .from(giftCards)
    .leftJoin(customers, eq(customers.id, giftCards.customerId))
    .leftJoin(branches, eq(branches.id, giftCards.soldBranchId))
    .where(where)
    .orderBy(...order, asc(giftCards.id))
    .limit(page.limit)
    .offset(page.offset);
  const [count] = await database
    .select({ total: sql<number>`count(*)::int` })
    .from(giftCards)
    .where(where);
  return { rows, total: count?.total ?? 0 };
}

export async function entriesOf(
  database: DbOrTx,
  cardId: string,
  ascending: boolean,
  page: { limit: number; offset: number },
) {
  const where = eq(giftCardLedger.giftCardId, cardId);
  const rows = await database
    .select({
      entry: giftCardLedger,
      branch: { id: branches.id, code: branches.code, name: branches.name },
      userName: users.name,
    })
    .from(giftCardLedger)
    .leftJoin(branches, eq(branches.id, giftCardLedger.branchId))
    .leftJoin(users, eq(users.id, giftCardLedger.createdBy))
    .where(where)
    .orderBy(
      ascending ? asc(giftCardLedger.createdAt) : desc(giftCardLedger.createdAt),
      asc(giftCardLedger.id),
    )
    .limit(page.limit)
    .offset(page.offset);
  const [count] = await database
    .select({ total: sql<number>`count(*)::int` })
    .from(giftCardLedger)
    .where(where);
  return { rows, total: count?.total ?? 0 };
}

/** Per card, in the order paid: what a sale took from it, less what its returns put back. */
export async function saleCardBalances(
  tx: Tx,
  saleId: string,
): Promise<{ giftCardId: string; redeemedPaisa: number; refundedPaisa: number }[]> {
  const redeemed = await tx
    .select({
      giftCardId: giftCardLedger.giftCardId,
      paisa: sql<string>`-sum(${giftCardLedger.amountPaisa})`,
      firstAt: sql<string>`min(${giftCardLedger.createdAt})`,
    })
    .from(giftCardLedger)
    .where(
      and(
        eq(giftCardLedger.kind, "redeem"),
        eq(giftCardLedger.refType, "sale"),
        eq(giftCardLedger.refId, saleId),
      ),
    )
    .groupBy(giftCardLedger.giftCardId)
    .orderBy(sql`min(${giftCardLedger.createdAt})`, asc(giftCardLedger.giftCardId));
  if (redeemed.length === 0) return [];
  const refunded = await tx
    .select({
      giftCardId: giftCardLedger.giftCardId,
      paisa: sql<string>`sum(${giftCardLedger.amountPaisa})`,
    })
    .from(giftCardLedger)
    .innerJoin(saleReturns, eq(saleReturns.id, giftCardLedger.refId))
    .where(
      and(
        eq(giftCardLedger.kind, "refund"),
        eq(giftCardLedger.refType, "sale_return"),
        eq(saleReturns.originalSaleId, saleId),
      ),
    )
    .groupBy(giftCardLedger.giftCardId);
  const back = new Map(refunded.map((row) => [row.giftCardId, Number(row.paisa)]));
  return redeemed.map((row) => ({
    giftCardId: row.giftCardId,
    redeemedPaisa: Number(row.paisa),
    refundedPaisa: back.get(row.giftCardId) ?? 0,
  }));
}

/** Cards holding money past their expiry date (any status but never-sold). */
export async function dueForExpiry(database: DbOrTx, today: string): Promise<string[]> {
  const rows = await database
    .select({ id: giftCards.id })
    .from(giftCards)
    .where(
      and(
        sql`${giftCards.balancePaisa} > 0`,
        sql`${giftCards.expiresOn} < ${today}::date`,
        inArray(giftCards.status, ["active", "blocked", "expired"]),
      ),
    )
    .orderBy(asc(giftCards.expiresOn), asc(giftCards.id))
    .limit(5000);
  return rows.map((row) => row.id);
}

export async function insertTransaction(tx: Tx, row: typeof storedValueTransactions.$inferInsert) {
  await tx.insert(storedValueTransactions).values(row);
}

export async function findTransaction(database: DbOrTx, id: string) {
  const [row] = await database
    .select({
      tx: storedValueTransactions,
      branch: { id: branches.id, code: branches.code, name: branches.name },
      customerName: customers.name,
      userName: users.name,
    })
    .from(storedValueTransactions)
    .innerJoin(branches, eq(branches.id, storedValueTransactions.branchId))
    .leftJoin(customers, eq(customers.id, storedValueTransactions.customerId))
    .leftJoin(users, eq(users.id, storedValueTransactions.createdBy))
    .where(eq(storedValueTransactions.id, id));
  return row ?? null;
}

/** The cards a sale or issue document loaded, in order. */
export async function cardsOfTransaction(database: DbOrTx, transactionId: string) {
  return database
    .select({
      id: giftCards.id,
      last4: giftCards.last4,
      expiresOn: giftCards.expiresOn,
      amountPaisa: giftCardLedger.amountPaisa,
    })
    .from(giftCardLedger)
    .innerJoin(giftCards, eq(giftCards.id, giftCardLedger.giftCardId))
    .where(and(eq(giftCardLedger.refType, "stored_value"), eq(giftCardLedger.refId, transactionId)))
    .orderBy(asc(giftCardLedger.createdAt), asc(giftCardLedger.id));
}
