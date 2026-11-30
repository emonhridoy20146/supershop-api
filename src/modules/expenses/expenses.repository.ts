import type { SortSpec } from "@supershop/shared";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbOrTx, Tx } from "../../db/client";
import {
  accounts,
  branches,
  cashAccounts,
  expenseCategories,
  expenses,
  recurringExpenses,
  users,
} from "../../db/schema";

export type ExpenseRow = typeof expenses.$inferSelect;
export type CategoryRow = typeof expenseCategories.$inferSelect;
export type RecurringRow = typeof recurringExpenses.$inferSelect;

// Categories ----------------------------------------------------------------------------------

export function listCategories(database: DbOrTx) {
  return database
    .select({
      category: expenseCategories,
      account: { id: accounts.id, code: accounts.code, name: accounts.name },
    })
    .from(expenseCategories)
    .innerJoin(accounts, eq(accounts.id, expenseCategories.accountId))
    .orderBy(asc(expenseCategories.name));
}

export async function findCategory(database: DbOrTx, id: string) {
  const [row] = await database
    .select({ category: expenseCategories, account: accounts })
    .from(expenseCategories)
    .innerJoin(accounts, eq(accounts.id, expenseCategories.accountId))
    .where(eq(expenseCategories.id, id));
  return row;
}

export async function insertCategories(
  tx: Tx,
  rows: readonly (typeof expenseCategories.$inferInsert)[],
): Promise<void> {
  if (rows.length > 0)
    await tx
      .insert(expenseCategories)
      .values([...rows])
      .onConflictDoNothing();
}

export async function insertCategory(tx: Tx, row: typeof expenseCategories.$inferInsert) {
  await tx.insert(expenseCategories).values(row);
}

export async function updateCategory(
  tx: Tx,
  id: string,
  values: Partial<typeof expenseCategories.$inferInsert>,
) {
  await tx.update(expenseCategories).set(values).where(eq(expenseCategories.id, id));
}

export async function countCategories(database: DbOrTx): Promise<number> {
  const [row] = await database.select({ n: sql<number>`count(*)::int` }).from(expenseCategories);
  return row?.n ?? 0;
}

export async function accountsByKeys(database: DbOrTx, keys: readonly string[]) {
  return database
    .select({ id: accounts.id, key: accounts.systemKey })
    .from(accounts)
    .where(inArray(accounts.systemKey, [...keys]));
}

export async function findLedgerAccount(database: DbOrTx, id: string) {
  const [row] = await database.select().from(accounts).where(eq(accounts.id, id));
  return row;
}

export async function findStaff(database: DbOrTx, id: string) {
  const [row] = await database
    .select({ id: users.id, name: users.name, type: users.type, isActive: users.isActive })
    .from(users)
    .where(eq(users.id, id));
  return row;
}

// Expenses ------------------------------------------------------------------------------------

export async function findExpense(database: DbOrTx, id: string) {
  const [row] = await database.select().from(expenses).where(eq(expenses.id, id));
  return row;
}

export async function lockExpense(tx: Tx, id: string) {
  const [row] = await tx.select().from(expenses).where(eq(expenses.id, id)).for("update");
  return row;
}

export async function insertExpense(tx: Tx, row: typeof expenses.$inferInsert) {
  await tx.insert(expenses).values(row);
}

export async function markReversed(
  tx: Tx,
  id: string,
  values: { reversedAt: Date; reversedBy: string | null; reversalReason: string },
) {
  await tx.update(expenses).set(values).where(eq(expenses.id, id));
}

const staffUser = alias(users, "staff_user");
const creator = alias(users, "creator");
const reverser = alias(users, "reverser");

function expenseSelect(database: DbOrTx) {
  return database
    .select({
      expense: expenses,
      branch: { id: branches.id, code: branches.code, name: branches.name },
      category: { id: expenseCategories.id, name: expenseCategories.name },
      cashAccount: { id: cashAccounts.id, name: cashAccounts.name, type: cashAccounts.type },
      staffName: staffUser.name,
      creatorName: creator.name,
      reverserName: reverser.name,
    })
    .from(expenses)
    .innerJoin(branches, eq(branches.id, expenses.branchId))
    .innerJoin(expenseCategories, eq(expenseCategories.id, expenses.categoryId))
    .innerJoin(cashAccounts, eq(cashAccounts.id, expenses.cashAccountId))
    .leftJoin(staffUser, eq(staffUser.id, expenses.staffUserId))
    .leftJoin(creator, eq(creator.id, expenses.createdBy))
    .leftJoin(reverser, eq(reverser.id, expenses.reversedBy));
}

export type ExpenseView = NonNullable<Awaited<ReturnType<typeof expenseView>>>;

export async function expenseView(database: DbOrTx, id: string) {
  const [row] = await expenseSelect(database).where(eq(expenses.id, id));
  return row;
}

const EXPENSE_SORT = {
  businessDate: expenses.businessDate,
  createdAt: expenses.createdAt,
  amountPaisa: expenses.amountPaisa,
} as const;

export interface ExpenseFilters {
  readonly branchIds: readonly string[] | "all";
  readonly kind?: ExpenseRow["kind"] | undefined;
  readonly categoryId?: string | undefined;
  readonly staffUserId?: string | undefined;
  readonly state: "all" | "active" | "reversed";
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly q?: string | undefined;
}

export async function listExpenses(
  database: DbOrTx,
  filters: ExpenseFilters,
  page: { limit: number; offset: number; sort: SortSpec<keyof typeof EXPENSE_SORT> },
) {
  const where: SQL | undefined = and(
    filters.branchIds === "all"
      ? undefined
      : filters.branchIds.length === 0
        ? sql`false`
        : inArray(expenses.branchId, [...filters.branchIds]),
    filters.kind ? eq(expenses.kind, filters.kind) : undefined,
    filters.categoryId ? eq(expenses.categoryId, filters.categoryId) : undefined,
    filters.staffUserId ? eq(expenses.staffUserId, filters.staffUserId) : undefined,
    filters.state === "active" ? isNull(expenses.reversedAt) : undefined,
    filters.state === "reversed" ? isNotNull(expenses.reversedAt) : undefined,
    filters.from ? gte(expenses.businessDate, filters.from) : undefined,
    filters.to ? lte(expenses.businessDate, filters.to) : undefined,
    filters.q
      ? sql`(${expenses.number} ilike ${`%${filters.q}%`} or ${expenses.payee} ilike ${`%${filters.q}%`})`
      : undefined,
  );
  const column = EXPENSE_SORT[page.sort.field];
  const rows = await expenseSelect(database)
    .where(where)
    .orderBy(page.sort.direction === "desc" ? desc(column) : asc(column), desc(expenses.id))
    .limit(page.limit)
    .offset(page.offset);
  const [count] = await database
    .select({
      total: sql<number>`count(*)::int`,
      amount: sql<string>`coalesce(sum(${expenses.amountPaisa}) filter (where ${expenses.reversedAt} is null), 0)::text`,
    })
    .from(expenses)
    .where(where);
  return { rows, total: count?.total ?? 0, activePaisa: Number(count?.amount ?? 0) };
}

// Recurring -----------------------------------------------------------------------------------

function recurringSelect(database: DbOrTx) {
  return database
    .select({
      recurring: recurringExpenses,
      branch: { id: branches.id, code: branches.code, name: branches.name },
      category: { id: expenseCategories.id, name: expenseCategories.name },
      cashAccount: { id: cashAccounts.id, name: cashAccounts.name, type: cashAccounts.type },
    })
    .from(recurringExpenses)
    .innerJoin(branches, eq(branches.id, recurringExpenses.branchId))
    .innerJoin(expenseCategories, eq(expenseCategories.id, recurringExpenses.categoryId))
    .innerJoin(cashAccounts, eq(cashAccounts.id, recurringExpenses.cashAccountId));
}

export type RecurringView = NonNullable<Awaited<ReturnType<typeof recurringView>>>;

export async function recurringView(database: DbOrTx, id: string) {
  const [row] = await recurringSelect(database).where(eq(recurringExpenses.id, id));
  return row;
}

export function listRecurring(
  database: DbOrTx,
  filters: { branchIds: readonly string[] | "all"; status: "active" | "inactive" | "all" },
) {
  return recurringSelect(database)
    .where(
      and(
        filters.branchIds === "all"
          ? undefined
          : filters.branchIds.length === 0
            ? sql`false`
            : inArray(recurringExpenses.branchId, [...filters.branchIds]),
        filters.status === "all"
          ? undefined
          : eq(recurringExpenses.isActive, filters.status === "active"),
      ),
    )
    .orderBy(asc(recurringExpenses.dayOfMonth), asc(expenseCategories.name));
}

export async function findRecurring(database: DbOrTx, id: string) {
  const [row] = await database.select().from(recurringExpenses).where(eq(recurringExpenses.id, id));
  return row;
}

export async function lockRecurring(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(recurringExpenses)
    .where(eq(recurringExpenses.id, id))
    .for("update");
  return row;
}

export async function insertRecurring(tx: Tx, row: typeof recurringExpenses.$inferInsert) {
  await tx.insert(recurringExpenses).values(row);
}

export async function updateRecurring(
  tx: Tx,
  id: string,
  values: Partial<typeof recurringExpenses.$inferInsert>,
) {
  await tx.update(recurringExpenses).set(values).where(eq(recurringExpenses.id, id));
}

export async function activeRecurringIds(
  database: DbOrTx,
  branchIds: readonly string[] | "all",
): Promise<string[]> {
  const rows = await database
    .select({ id: recurringExpenses.id })
    .from(recurringExpenses)
    .where(
      and(
        eq(recurringExpenses.isActive, true),
        branchIds === "all"
          ? undefined
          : branchIds.length === 0
            ? sql`false`
            : inArray(recurringExpenses.branchId, [...branchIds]),
      ),
    )
    .orderBy(asc(recurringExpenses.id));
  return rows.map((row) => row.id);
}
