import { DEFAULT_CHART_OF_ACCOUNTS, type SystemAccountKey } from "@supershop/shared";
import { and, asc, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  accounts,
  branches,
  business,
  fiscalYears,
  journalEntries,
  journalLines,
} from "../../db/schema";
import { newId } from "../../lib/ids";

/** Creates the default system accounts that are missing (by system key and code). */
export async function ensureSystemAccounts(tx: DbOrTx): Promise<number> {
  const rows = await tx
    .insert(accounts)
    .values(
      DEFAULT_CHART_OF_ACCOUNTS.map((account) => ({
        id: newId(),
        code: account.code,
        name: account.name,
        type: account.type,
        systemKey: account.systemKey,
      })),
    )
    .onConflictDoNothing()
    .returning({ id: accounts.id });
  return rows.length;
}

export async function accountsByKey(
  database: DbOrTx,
  keys: readonly SystemAccountKey[],
): Promise<Map<string, { id: string; isActive: boolean }>> {
  if (keys.length === 0) return new Map();
  const rows = await database
    .select({ id: accounts.id, key: accounts.systemKey, isActive: accounts.isActive })
    .from(accounts)
    .where(inArray(accounts.systemKey, [...new Set(keys)]));
  return new Map(
    rows.flatMap((row) => (row.key ? [[row.key, { id: row.id, isActive: row.isActive }]] : [])),
  );
}

export async function accountsById(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return new Map<string, { id: string; isActive: boolean }>();
  const rows = await database
    .select({ id: accounts.id, isActive: accounts.isActive })
    .from(accounts)
    .where(inArray(accounts.id, [...new Set(ids)]));
  return new Map(rows.map((row) => [row.id, row]));
}

export async function periodLockDate(database: DbOrTx): Promise<string | null> {
  const [row] = await database.select({ date: business.periodLockDate }).from(business).limit(1);
  return row?.date ?? null;
}

/** The original (not reversed) entry that posted a document. */
export async function findOriginal(database: DbOrTx, sourceType: string, sourceId: string) {
  const [row] = await database
    .select()
    .from(journalEntries)
    .where(
      and(
        eq(journalEntries.sourceType, sourceType),
        eq(journalEntries.sourceId, sourceId),
        isNull(journalEntries.reversalOfId),
      ),
    );
  return row;
}

export async function findReversal(database: DbOrTx, entryId: string) {
  const [row] = await database
    .select()
    .from(journalEntries)
    .where(eq(journalEntries.reversalOfId, entryId));
  return row;
}

export function linesOf(database: DbOrTx, entryId: string) {
  return database.select().from(journalLines).where(eq(journalLines.journalEntryId, entryId));
}

/** The entry's debits, leaving out the inter-branch lines the posting service added (D-119). */
export async function debitsOf(database: DbOrTx, entryId: string): Promise<number> {
  const [row] = await database
    .select({ debit: sql<string>`coalesce(sum(${journalLines.debitPaisa}), 0)::text` })
    .from(journalLines)
    .innerJoin(accounts, eq(accounts.id, journalLines.accountId))
    .where(
      and(
        eq(journalLines.journalEntryId, entryId),
        sql`${accounts.systemKey} is distinct from 'inter_branch'`,
      ),
    );
  return Number(row?.debit ?? 0);
}

export async function insertEntry(
  tx: Tx,
  entry: typeof journalEntries.$inferInsert,
  lines: readonly (typeof journalLines.$inferInsert)[],
): Promise<void> {
  await tx.insert(journalEntries).values(entry);
  await tx.insert(journalLines).values([...lines]);
}

/** The oldest branch by code (numbers company-level entries). */
export async function firstBranchId(database: DbOrTx): Promise<string | null> {
  const [row] = await database
    .select({ id: branches.id })
    .from(branches)
    .orderBy(asc(branches.createdAt), asc(branches.code))
    .limit(1);
  return row?.id ?? null;
}

/** FIN-10: is the day inside a fiscal year that is being closed (audit adjustments allowed)? */
export async function isClosingYear(database: DbOrTx, businessDate: string): Promise<boolean> {
  const [row] = await database
    .select({ id: fiscalYears.id })
    .from(fiscalYears)
    .where(
      and(
        eq(fiscalYears.status, "closing"),
        lte(fiscalYears.startOn, businessDate),
        gte(fiscalYears.endOn, businessDate),
      ),
    )
    .limit(1);
  return row !== undefined;
}
