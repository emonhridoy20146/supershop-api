import { and, asc, eq, gte, lte, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { accounts, business, journalLines } from "../../db/schema";

export type AccountRow = typeof accounts.$inferSelect;

export function listAccounts(database: DbOrTx) {
  return database.select().from(accounts).orderBy(asc(accounts.code));
}

export async function findAccount(database: DbOrTx, id: string) {
  const [row] = await database.select().from(accounts).where(eq(accounts.id, id));
  return row;
}

export async function lockAccount(tx: Tx, id: string) {
  const [row] = await tx.select().from(accounts).where(eq(accounts.id, id)).for("update");
  return row;
}

export async function insertAccount(tx: Tx, row: typeof accounts.$inferInsert): Promise<void> {
  await tx.insert(accounts).values(row);
}

export async function updateAccount(
  tx: Tx,
  id: string,
  values: Partial<typeof accounts.$inferInsert>,
): Promise<void> {
  await tx.update(accounts).set(values).where(eq(accounts.id, id));
}

/** Σ debits and credits per account over the lines' business dates (and one branch). */
export function trialBalance(
  database: DbOrTx,
  filters: { from?: string | undefined; to?: string | undefined; branchId?: string | undefined },
) {
  const where: SQL | undefined = and(
    filters.from ? gte(journalLines.businessDate, filters.from) : undefined,
    filters.to ? lte(journalLines.businessDate, filters.to) : undefined,
    filters.branchId ? eq(journalLines.branchId, filters.branchId) : undefined,
  );
  return database
    .select({
      id: accounts.id,
      code: accounts.code,
      name: accounts.name,
      type: accounts.type,
      debit: sql<string>`coalesce(sum(${journalLines.debitPaisa}), 0)::text`,
      credit: sql<string>`coalesce(sum(${journalLines.creditPaisa}), 0)::text`,
    })
    .from(journalLines)
    .innerJoin(accounts, eq(accounts.id, journalLines.accountId))
    .where(where)
    .groupBy(accounts.id, accounts.code, accounts.name, accounts.type)
    .orderBy(asc(accounts.code));
}

export async function lockBusiness(tx: Tx) {
  const [row] = await tx.select().from(business).limit(1).for("update");
  return row;
}

export async function updatePeriod(
  tx: Tx,
  id: string,
  values: { fiscalYearStartMonth?: number; periodLockDate?: string | null },
): Promise<void> {
  await tx
    .update(business)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(business.id, id));
}
