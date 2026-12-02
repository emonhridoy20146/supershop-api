import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  sql,
  type SQL,
} from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  bankStatementLines,
  bankStatements,
  cashAccounts,
  journalEntries,
  journalLines,
} from "../../db/schema";
import { pageWindow } from "../../lib/pagination";

export type BankStatementRow = typeof bankStatements.$inferSelect;
export type BankLineRow = typeof bankStatementLines.$inferSelect;

export const MATCH_REF_TYPE = "journal_line";

export async function findCashAccount(database: DbOrTx, id: string) {
  const [row] = await database.select().from(cashAccounts).where(eq(cashAccounts.id, id));
  return row;
}

export async function findStatement(database: DbOrTx, id: string) {
  const [row] = await database.select().from(bankStatements).where(eq(bankStatements.id, id));
  return row;
}

export async function lockStatement(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(bankStatements)
    .where(eq(bankStatements.id, id))
    .for("update");
  return row;
}

/** A statement of the account that shares at least a day with the period. */
export async function overlapping(
  database: DbOrTx,
  cashAccountId: string,
  from: string,
  to: string,
) {
  const [row] = await database
    .select({ id: bankStatements.id })
    .from(bankStatements)
    .where(
      and(
        eq(bankStatements.cashAccountId, cashAccountId),
        lte(bankStatements.periodFrom, to),
        sql`${bankStatements.periodTo} >= ${from}`,
      ),
    )
    .limit(1);
  return row;
}

export async function insertStatement(
  tx: Tx,
  row: typeof bankStatements.$inferInsert,
  lines: (typeof bankStatementLines.$inferInsert)[],
) {
  await tx.insert(bankStatements).values(row);
  for (let start = 0; start < lines.length; start += 1000) {
    await tx.insert(bankStatementLines).values(lines.slice(start, start + 1000));
  }
}

export async function markReconciled(tx: Tx, id: string, userId: string) {
  await tx
    .update(bankStatements)
    .set({ reconciledAt: new Date(), reconciledBy: userId })
    .where(eq(bankStatements.id, id));
}

export function linesOf(database: DbOrTx, statementId: string) {
  return database
    .select()
    .from(bankStatementLines)
    .where(eq(bankStatementLines.statementId, statementId))
    .orderBy(asc(bankStatementLines.lineNo));
}

export async function lockLine(tx: Tx, statementId: string, lineId: string) {
  const [row] = await tx
    .select()
    .from(bankStatementLines)
    .where(and(eq(bankStatementLines.id, lineId), eq(bankStatementLines.statementId, statementId)))
    .for("update");
  return row;
}

export async function setLine(
  tx: Tx,
  id: string,
  values: Pick<
    typeof bankStatementLines.$inferInsert,
    "status" | "matchedRefType" | "matchedRefId" | "matchedAt" | "matchedBy"
  >,
) {
  await tx.update(bankStatementLines).set(values).where(eq(bankStatementLines.id, id));
}

export async function counts(database: DbOrTx, statementIds: readonly string[]) {
  const result = new Map<string, { unmatched: number; matched: number; ignored: number }>();
  if (statementIds.length === 0) return result;
  const rows = await database
    .select({
      statementId: bankStatementLines.statementId,
      status: bankStatementLines.status,
      n: count(),
    })
    .from(bankStatementLines)
    .where(inArray(bankStatementLines.statementId, [...statementIds]))
    .groupBy(bankStatementLines.statementId, bankStatementLines.status);
  for (const id of statementIds) result.set(id, { unmatched: 0, matched: 0, ignored: 0 });
  for (const row of rows) {
    const entry = result.get(row.statementId);
    if (entry) entry[row.status] = row.n;
  }
  return result;
}

const lineAmount = sql<string>`(${journalLines.debitPaisa} - ${journalLines.creditPaisa})::text`;

/** Journal lines on a ledger account, with what they are, optionally only those not matched. */
export async function bookLines(
  database: DbOrTx,
  filters: {
    ledgerAccountId: string;
    from?: string | undefined;
    to?: string | undefined;
    ids?: readonly string[] | undefined;
    unmatchedOnly: boolean;
  },
) {
  const matched = database
    .select({ id: bankStatementLines.matchedRefId })
    .from(bankStatementLines)
    .where(
      and(
        eq(bankStatementLines.status, "matched"),
        eq(bankStatementLines.matchedRefType, MATCH_REF_TYPE),
        isNotNull(bankStatementLines.matchedRefId),
      ),
    );
  const rows = await database
    .select({
      journalLineId: journalLines.id,
      journalEntryId: journalLines.journalEntryId,
      businessDate: journalLines.businessDate,
      sourceType: journalEntries.sourceType,
      memo: sql<string | null>`coalesce(${journalLines.memo}, ${journalEntries.memo})`,
      entryMemo: journalEntries.memo,
      amount: lineAmount,
    })
    .from(journalLines)
    .innerJoin(journalEntries, eq(journalEntries.id, journalLines.journalEntryId))
    .where(
      and(
        eq(journalLines.accountId, filters.ledgerAccountId),
        filters.from ? sql`${journalLines.businessDate} >= ${filters.from}` : undefined,
        filters.to ? lte(journalLines.businessDate, filters.to) : undefined,
        filters.ids ? inArray(journalLines.id, [...filters.ids]) : undefined,
        filters.unmatchedOnly ? sql`${journalLines.id} not in (${matched})` : undefined,
      ),
    )
    .orderBy(asc(journalLines.businessDate), asc(journalLines.id));
  return rows.map((row) => ({
    journalLineId: row.journalLineId,
    journalEntryId: row.journalEntryId,
    businessDate: row.businessDate,
    sourceType: row.sourceType,
    memo: row.memo,
    text: `${row.memo ?? ""} ${row.entryMemo ?? ""}`,
    amountPaisa: Number(row.amount),
  }));
}

/** Is this journal line matched to any statement line already? */
export async function isMatched(database: DbOrTx, journalLineId: string): Promise<boolean> {
  const [row] = await database
    .select({ id: bankStatementLines.id })
    .from(bankStatementLines)
    .where(
      and(
        eq(bankStatementLines.status, "matched"),
        eq(bankStatementLines.matchedRefType, MATCH_REF_TYPE),
        eq(bankStatementLines.matchedRefId, journalLineId),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** The ledger account's balance (debit − credit) through a day. */
export async function bookBalance(database: DbOrTx, ledgerAccountId: string, through: string) {
  const [row] = await database
    .select({ balance: sql<string>`coalesce(sum(${lineAmount}::bigint), 0)::text` })
    .from(journalLines)
    .where(
      and(eq(journalLines.accountId, ledgerAccountId), lte(journalLines.businessDate, through)),
    );
  return Number(row?.balance ?? 0);
}

export async function listStatements(
  database: DbOrTx,
  filters: {
    accountIds: readonly string[] | "all";
    cashAccountId?: string | undefined;
    reconciled: "yes" | "no" | "all";
  },
  page: { page: number; pageSize: number; sort: { direction: "asc" | "desc" } },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.accountIds !== "all") {
    if (filters.accountIds.length === 0) return { rows: [], total: 0 };
    conditions.push(inArray(bankStatements.cashAccountId, [...filters.accountIds]));
  }
  if (filters.cashAccountId) {
    conditions.push(eq(bankStatements.cashAccountId, filters.cashAccountId));
  }
  if (filters.reconciled === "yes") conditions.push(isNotNull(bankStatements.reconciledAt));
  if (filters.reconciled === "no") conditions.push(isNull(bankStatements.reconciledAt));
  const where = and(...conditions);
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select()
      .from(bankStatements)
      .where(where)
      .orderBy(direction(bankStatements.periodTo), asc(bankStatements.id))
      .limit(limit)
      .offset(offset),
    database.select({ n: count() }).from(bankStatements).where(where),
  ]);
  return { rows, total: total?.n ?? 0 };
}

/** Bank accounts the caller may reconcile: business-wide ones and those of visible branches. */
export async function bankAccountsVisible(
  database: DbOrTx,
  branchIds: ReadonlySet<string> | "all",
) {
  const rows = await database
    .select({ id: cashAccounts.id, branchId: cashAccounts.branchId })
    .from(cashAccounts)
    .where(eq(cashAccounts.type, "bank"));
  return rows
    .filter((row) => branchIds === "all" || row.branchId === null || branchIds.has(row.branchId))
    .map((row) => row.id);
}
