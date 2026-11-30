import type { SortSpec } from "@supershop/shared";
import { and, asc, desc, eq, gte, inArray, lte, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { branches, cashAccounts, ownerTransactions, users } from "../../db/schema";

export async function findTransaction(database: DbOrTx, id: string) {
  const [row] = await database.select().from(ownerTransactions).where(eq(ownerTransactions.id, id));
  return row;
}

export async function insertTransaction(tx: Tx, row: typeof ownerTransactions.$inferInsert) {
  await tx.insert(ownerTransactions).values(row);
}

function select(database: DbOrTx) {
  return database
    .select({
      row: ownerTransactions,
      branch: { id: branches.id, code: branches.code, name: branches.name },
      cashAccount: { id: cashAccounts.id, name: cashAccounts.name, type: cashAccounts.type },
      creatorName: users.name,
    })
    .from(ownerTransactions)
    .innerJoin(cashAccounts, eq(cashAccounts.id, ownerTransactions.cashAccountId))
    .leftJoin(branches, eq(branches.id, ownerTransactions.branchId))
    .leftJoin(users, eq(users.id, ownerTransactions.createdBy));
}

export type OwnerTransactionView = NonNullable<Awaited<ReturnType<typeof view>>>;

export async function view(database: DbOrTx, id: string) {
  const [row] = await select(database).where(eq(ownerTransactions.id, id));
  return row;
}

const SORT = {
  businessDate: ownerTransactions.businessDate,
  createdAt: ownerTransactions.createdAt,
  amountPaisa: ownerTransactions.amountPaisa,
} as const;

export async function list(
  database: DbOrTx,
  filters: {
    branchIds: readonly string[] | "all";
    type?: "drawing" | "capital" | undefined;
    from?: string | undefined;
    to?: string | undefined;
  },
  page: { limit: number; offset: number; sort: SortSpec<keyof typeof SORT> },
) {
  const where: SQL | undefined = and(
    filters.branchIds === "all"
      ? undefined
      : filters.branchIds.length === 0
        ? sql`false`
        : inArray(ownerTransactions.branchId, [...filters.branchIds]),
    filters.type ? eq(ownerTransactions.type, filters.type) : undefined,
    filters.from ? gte(ownerTransactions.businessDate, filters.from) : undefined,
    filters.to ? lte(ownerTransactions.businessDate, filters.to) : undefined,
  );
  const column = SORT[page.sort.field];
  const rows = await select(database)
    .where(where)
    .orderBy(
      page.sort.direction === "desc" ? desc(column) : asc(column),
      desc(ownerTransactions.id),
    )
    .limit(page.limit)
    .offset(page.offset);
  const [count] = await database
    .select({ total: sql<number>`count(*)::int` })
    .from(ownerTransactions)
    .where(where);
  return { rows, total: count?.total ?? 0 };
}
