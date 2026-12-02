import type { SortSpec } from "@supershop/shared";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gte,
  inArray,
  isNull,
  lte,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbOrTx } from "../../db/client";
import {
  accounts,
  branches,
  costCentres,
  journalEntries,
  journalLines,
  users,
} from "../../db/schema";

const reversal = alias(journalEntries, "reversal");

export interface JournalFilters {
  readonly branchIds: readonly string[] | "all";
  readonly branchId?: string | undefined;
  readonly sourceType?: string | undefined;
  readonly accountId?: string | undefined;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly q?: string | undefined;
}

function whereOf(filters: JournalFilters): SQL | undefined {
  return and(
    // Company-level entries are for all-branch users.
    filters.branchIds === "all"
      ? undefined
      : filters.branchIds.length === 0
        ? sql`false`
        : inArray(journalEntries.branchId, [...filters.branchIds]),
    filters.branchId ? eq(journalEntries.branchId, filters.branchId) : undefined,
    filters.sourceType ? eq(journalEntries.sourceType, filters.sourceType) : undefined,
    filters.accountId
      ? exists(
          sql`select 1 from ${journalLines} where ${journalLines.journalEntryId} = ${journalEntries.id} and ${journalLines.accountId} = ${filters.accountId}`,
        )
      : undefined,
    filters.from ? gte(journalEntries.businessDate, filters.from) : undefined,
    filters.to ? lte(journalEntries.businessDate, filters.to) : undefined,
    filters.q
      ? or(
          sql`${journalEntries.number} ilike ${`%${filters.q}%`}`,
          sql`${journalEntries.memo} ilike ${`%${filters.q}%`}`,
        )
      : undefined,
  );
}

function entrySelect(database: DbOrTx) {
  return database
    .select({
      entry: journalEntries,
      branch: { id: branches.id, code: branches.code, name: branches.name },
      postedByName: users.name,
      reversedById: reversal.id,
      total: sql<string>`(select coalesce(sum(${journalLines.debitPaisa}), 0)::text from ${journalLines} where ${journalLines.journalEntryId} = ${journalEntries.id})`,
    })
    .from(journalEntries)
    .leftJoin(branches, eq(branches.id, journalEntries.branchId))
    .leftJoin(users, eq(users.id, journalEntries.postedBy))
    .leftJoin(reversal, eq(reversal.reversalOfId, journalEntries.id));
}

export type EntryView = NonNullable<Awaited<ReturnType<typeof entryView>>>;

export async function entryView(database: DbOrTx, id: string) {
  const [row] = await entrySelect(database).where(eq(journalEntries.id, id));
  return row;
}

export async function entryBySource(database: DbOrTx, sourceType: string, sourceId: string) {
  const [row] = await entrySelect(database).where(
    and(
      eq(journalEntries.sourceType, sourceType),
      eq(journalEntries.sourceId, sourceId),
      isNull(journalEntries.reversalOfId),
    ),
  );
  return row;
}

const SORT = {
  businessDate: journalEntries.businessDate,
  postedAt: journalEntries.postedAt,
  number: journalEntries.number,
} as const;

export async function listEntries(
  database: DbOrTx,
  filters: JournalFilters,
  page: { limit: number; offset: number; sort: SortSpec<keyof typeof SORT> },
) {
  const where = whereOf(filters);
  const column = SORT[page.sort.field];
  const rows = await entrySelect(database)
    .where(where)
    .orderBy(page.sort.direction === "desc" ? desc(column) : asc(column), desc(journalEntries.id))
    .limit(page.limit)
    .offset(page.offset);
  const [count] = await database
    .select({ total: sql<number>`count(*)::int` })
    .from(journalEntries)
    .where(where);
  return { rows, total: count?.total ?? 0 };
}

export function linesOfEntries(database: DbOrTx, entryIds: readonly string[]) {
  if (entryIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      entryId: journalLines.journalEntryId,
      lineNo: journalLines.lineNo,
      account: { id: accounts.id, code: accounts.code, name: accounts.name },
      branchId: journalLines.branchId,
      debitPaisa: journalLines.debitPaisa,
      creditPaisa: journalLines.creditPaisa,
      memo: journalLines.memo,
      costCentre: { id: costCentres.id, code: costCentres.code, name: costCentres.name },
    })
    .from(journalLines)
    .innerJoin(accounts, eq(accounts.id, journalLines.accountId))
    .leftJoin(costCentres, eq(costCentres.id, journalLines.costCentreId))
    .where(inArray(journalLines.journalEntryId, [...entryIds]))
    .orderBy(asc(journalLines.journalEntryId), asc(journalLines.lineNo));
}

export function accountsByIds(database: DbOrTx, ids: readonly string[]) {
  return database
    .select()
    .from(accounts)
    .where(inArray(accounts.id, [...new Set(ids)]));
}
