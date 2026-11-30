import type { CashAccountType, SortSpec } from "@supershop/shared";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  like,
  lte,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbOrTx, Tx } from "../../db/client";
import { accounts, accountTransfers, branches, cashAccounts, users } from "../../db/schema";

export type CashAccountRow = typeof cashAccounts.$inferSelect;

/**
 * The ledger balance of what a cash account holds: its ledger account's lines, at its branch
 * when it belongs to one (the default till and safe share the system accounts across branches).
 */
function balanceSql(options: { before?: string; on?: string } = {}) {
  const dateCondition = options.before
    ? sql`and jl.business_date < ${options.before}::date`
    : options.on
      ? sql`and jl.business_date = ${options.on}::date`
      : sql``;
  return {
    net: sql<string>`(select coalesce(sum(jl.debit_paisa - jl.credit_paisa), 0)::text from journal_lines jl
      where jl.account_id = ${cashAccounts.ledgerAccountId}
      and (${cashAccounts.branchId} is null or jl.branch_id = ${cashAccounts.branchId}) ${dateCondition})`,
    debit: sql<string>`(select coalesce(sum(jl.debit_paisa), 0)::text from journal_lines jl
      where jl.account_id = ${cashAccounts.ledgerAccountId}
      and (${cashAccounts.branchId} is null or jl.branch_id = ${cashAccounts.branchId}) ${dateCondition})`,
    credit: sql<string>`(select coalesce(sum(jl.credit_paisa), 0)::text from journal_lines jl
      where jl.account_id = ${cashAccounts.ledgerAccountId}
      and (${cashAccounts.branchId} is null or jl.branch_id = ${cashAccounts.branchId}) ${dateCondition})`,
  };
}

function scopeCondition(branchIds: readonly string[] | "all"): SQL | undefined {
  if (branchIds === "all") return undefined;
  if (branchIds.length === 0) return isNull(cashAccounts.branchId);
  return or(isNull(cashAccounts.branchId), inArray(cashAccounts.branchId, [...branchIds]));
}

function viewSelect(database: DbOrTx) {
  return database
    .select({
      account: cashAccounts,
      branch: { id: branches.id, code: branches.code, name: branches.name },
      ledger: { id: accounts.id, code: accounts.code, name: accounts.name },
      balance: balanceSql().net,
    })
    .from(cashAccounts)
    .innerJoin(accounts, eq(accounts.id, cashAccounts.ledgerAccountId))
    .leftJoin(branches, eq(branches.id, cashAccounts.branchId));
}

export type CashAccountView = Awaited<ReturnType<typeof listAccounts>>[number];

export function listAccounts(
  database: DbOrTx,
  filters: {
    branchIds: readonly string[] | "all";
    branchId?: string | undefined;
    type?: CashAccountType | undefined;
    status: "active" | "inactive" | "all";
  },
) {
  return viewSelect(database)
    .where(
      and(
        scopeCondition(filters.branchIds),
        filters.branchId
          ? or(isNull(cashAccounts.branchId), eq(cashAccounts.branchId, filters.branchId))
          : undefined,
        filters.type ? eq(cashAccounts.type, filters.type) : undefined,
        filters.status === "all"
          ? undefined
          : eq(cashAccounts.isActive, filters.status === "active"),
      ),
    )
    .orderBy(
      sql`${cashAccounts.branchId} nulls first`,
      asc(cashAccounts.type),
      asc(cashAccounts.name),
    );
}

export async function accountView(database: DbOrTx, id: string) {
  const [row] = await viewSelect(database).where(eq(cashAccounts.id, id));
  return row;
}

export async function findAccount(database: DbOrTx, id: string) {
  const [row] = await database.select().from(cashAccounts).where(eq(cashAccounts.id, id));
  return row;
}

export async function lockAccounts(tx: Tx, ids: readonly string[]) {
  return tx
    .select()
    .from(cashAccounts)
    .where(inArray(cashAccounts.id, [...ids]))
    .orderBy(asc(cashAccounts.id))
    .for("update");
}

export async function balanceOf(database: DbOrTx, id: string): Promise<number> {
  const [row] = await database
    .select({ balance: balanceSql().net })
    .from(cashAccounts)
    .where(eq(cashAccounts.id, id));
  return Number(row?.balance ?? 0);
}

export async function insertAccount(tx: Tx, row: typeof cashAccounts.$inferInsert): Promise<void> {
  await tx.insert(cashAccounts).values(row);
}

export async function updateAccount(
  tx: Tx,
  id: string,
  values: Partial<typeof cashAccounts.$inferInsert>,
): Promise<void> {
  await tx.update(cashAccounts).set(values).where(eq(cashAccounts.id, id));
}

/** The next free sub-account code under a parent: parent code + two digits. */
export async function nextChildCode(tx: Tx, parentCode: string): Promise<string> {
  const rows = await tx
    .select({ code: accounts.code })
    .from(accounts)
    .where(like(accounts.code, `${parentCode}__`));
  const used = new Set(rows.map((row) => row.code));
  for (let n = 1; n < 100; n += 1) {
    const code = `${parentCode}${String(n).padStart(2, "0")}`;
    if (!used.has(code)) return code;
  }
  throw new Error(`no free sub-account code under ${parentCode}`);
}

export async function insertLedgerAccount(tx: Tx, row: typeof accounts.$inferInsert) {
  await tx.insert(accounts).values(row);
}

export async function systemAccount(tx: DbOrTx, key: string) {
  const [row] = await tx.select().from(accounts).where(eq(accounts.systemKey, key));
  return row;
}

/** PAY-04: the branch's own cash accounts with opening, in, out for one date. */
export function positionOf(database: DbOrTx, branchId: string, date: string) {
  return database
    .select({
      id: cashAccounts.id,
      name: cashAccounts.name,
      type: cashAccounts.type,
      opening: balanceSql({ before: date }).net,
      in: balanceSql({ on: date }).debit,
      out: balanceSql({ on: date }).credit,
    })
    .from(cashAccounts)
    .where(and(eq(cashAccounts.branchId, branchId), eq(cashAccounts.isActive, true)))
    .orderBy(asc(cashAccounts.type), asc(cashAccounts.name));
}

// ---------------------------------------------------------------------------------------------
// Transfers

export async function findTransfer(database: DbOrTx, id: string) {
  const [row] = await database.select().from(accountTransfers).where(eq(accountTransfers.id, id));
  return row;
}

export async function insertTransfer(tx: Tx, row: typeof accountTransfers.$inferInsert) {
  await tx.insert(accountTransfers).values(row);
}

const fromAccount = alias(cashAccounts, "from_account");
const toAccount = alias(cashAccounts, "to_account");
const creator = alias(users, "creator");

const isDepositSql = sql<boolean>`(${fromAccount.type} in ('safe', 'till') and ${toAccount.type} = 'bank')`;

function transferSelect(database: DbOrTx) {
  return database
    .select({
      transfer: accountTransfers,
      branch: { id: branches.id, code: branches.code, name: branches.name },
      from: { id: fromAccount.id, name: fromAccount.name, type: fromAccount.type },
      to: { id: toAccount.id, name: toAccount.name, type: toAccount.type },
      isDeposit: isDepositSql,
      creatorName: creator.name,
    })
    .from(accountTransfers)
    .innerJoin(fromAccount, eq(fromAccount.id, accountTransfers.fromAccountId))
    .innerJoin(toAccount, eq(toAccount.id, accountTransfers.toAccountId))
    .leftJoin(branches, eq(branches.id, accountTransfers.branchId))
    .leftJoin(creator, eq(creator.id, accountTransfers.createdBy));
}

export type TransferView = NonNullable<Awaited<ReturnType<typeof transferView>>>;

export async function transferView(database: DbOrTx, id: string) {
  const [row] = await transferSelect(database).where(eq(accountTransfers.id, id));
  return row;
}

const TRANSFER_SORT = {
  businessDate: accountTransfers.businessDate,
  createdAt: accountTransfers.createdAt,
  amountPaisa: accountTransfers.amountPaisa,
} as const;

export async function listTransfers(
  database: DbOrTx,
  filters: {
    branchIds: readonly string[] | "all";
    accountId?: string | undefined;
    kind: "all" | "deposit";
    from?: string | undefined;
    to?: string | undefined;
  },
  page: { limit: number; offset: number; sort: SortSpec<keyof typeof TRANSFER_SORT> },
) {
  const where = and(
    filters.branchIds === "all"
      ? undefined
      : filters.branchIds.length === 0
        ? sql`false`
        : inArray(accountTransfers.branchId, [...filters.branchIds]),
    filters.accountId
      ? or(
          eq(accountTransfers.fromAccountId, filters.accountId),
          eq(accountTransfers.toAccountId, filters.accountId),
        )
      : undefined,
    filters.kind === "deposit" ? isDepositSql : undefined,
    filters.from ? gte(accountTransfers.businessDate, filters.from) : undefined,
    filters.to ? lte(accountTransfers.businessDate, filters.to) : undefined,
  );
  const column = TRANSFER_SORT[page.sort.field];
  const rows = await transferSelect(database)
    .where(where)
    .orderBy(page.sort.direction === "desc" ? desc(column) : asc(column), desc(accountTransfers.id))
    .limit(page.limit)
    .offset(page.offset);
  const [count] = await database
    .select({ total: sql<number>`count(*)::int` })
    .from(accountTransfers)
    .innerJoin(fromAccount, eq(fromAccount.id, accountTransfers.fromAccountId))
    .innerJoin(toAccount, eq(toAccount.id, accountTransfers.toAccountId))
    .where(where);
  return { rows, total: count?.total ?? 0 };
}

export async function depositsOn(database: DbOrTx, branchId: string, date: string) {
  const [row] = await database
    .select({ total: sql<string>`coalesce(sum(${accountTransfers.amountPaisa}), 0)::text` })
    .from(accountTransfers)
    .innerJoin(fromAccount, eq(fromAccount.id, accountTransfers.fromAccountId))
    .innerJoin(toAccount, eq(toAccount.id, accountTransfers.toAccountId))
    .where(
      and(
        eq(accountTransfers.branchId, branchId),
        eq(accountTransfers.businessDate, date),
        isDepositSql,
      ),
    );
  return Number(row?.total ?? 0);
}
