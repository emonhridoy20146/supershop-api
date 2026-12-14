import { and, asc, desc, eq, gt, gte, inArray, lt, lte, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  branches,
  creditAccounts,
  creditInvoices,
  creditLimitChanges,
  customerLedger,
  customers,
  users,
} from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";
import { phoneCondition } from "../customers/customers.repository";
import { openPhone } from "../customers/sealed";

export const accountColumns = {
  account: creditAccounts,
  customerCode: customers.code,
  customerName: customers.name,
  /** Sealed (CUS-12); opened before it leaves the repository. */
  customerPhone: customers.phoneEnc,
  customerActive: customers.isActive,
};

function opened(row: AccountWithCustomer): AccountWithCustomer {
  return { ...row, customerPhone: openPhone(row.customerPhone) };
}

export type AccountWithCustomer = {
  account: typeof creditAccounts.$inferSelect;
  customerCode: string;
  customerName: string;
  customerPhone: string | null;
  customerActive: boolean;
};

export async function findWithCustomer(
  database: DbOrTx,
  customerId: string,
): Promise<AccountWithCustomer | undefined> {
  const [row] = await database
    .select(accountColumns)
    .from(creditAccounts)
    .innerJoin(customers, eq(customers.id, creditAccounts.customerId))
    .where(eq(creditAccounts.customerId, customerId));
  return row && opened(row);
}

export async function findCustomer(database: DbOrTx, id: string) {
  const [row] = await database
    .select({ id: customers.id, isActive: customers.isActive })
    .from(customers)
    .where(eq(customers.id, id));
  return row;
}

/** Locks the customer row so the account is opened once, by one request. */
export async function lockCustomer(tx: Tx, id: string) {
  const [row] = await tx
    .select({ id: customers.id, isActive: customers.isActive, nameGiven: customers.nameGiven })
    .from(customers)
    .where(eq(customers.id, id))
    .for("update");
  return row;
}

export async function insertAccount(
  tx: Tx,
  row: typeof creditAccounts.$inferInsert,
): Promise<void> {
  await tx.insert(creditAccounts).values(row);
}

export async function insertLimitChange(
  tx: Tx,
  row: typeof creditLimitChanges.$inferInsert,
): Promise<void> {
  await tx.insert(creditLimitChanges).values(row);
}

export function limitChanges(database: DbOrTx, customerId: string) {
  return database
    .select({ change: creditLimitChanges, userName: users.name })
    .from(creditLimitChanges)
    .leftJoin(users, eq(users.id, creditLimitChanges.changedBy))
    .where(eq(creditLimitChanges.customerId, customerId))
    .orderBy(desc(creditLimitChanges.createdAt), desc(creditLimitChanges.id));
}

export async function openItemCounts(
  database: DbOrTx,
  customerIds: readonly string[],
): Promise<Map<string, number>> {
  if (customerIds.length === 0) return new Map();
  const rows = await database
    .select({ customerId: creditInvoices.customerId, count: sql<number>`count(*)::int` })
    .from(creditInvoices)
    .where(
      and(inArray(creditInvoices.customerId, [...customerIds]), eq(creditInvoices.status, "open")),
    )
    .groupBy(creditInvoices.customerId);
  return new Map(rows.map((row) => [row.customerId, row.count]));
}

export async function listAccounts(
  database: DbOrTx,
  filters: {
    readonly status: "active" | "hold" | "blocked" | "all";
    readonly overdue?: boolean | undefined;
    readonly withBalance?: boolean | undefined;
    readonly q?: string | undefined;
  },
  page: {
    readonly page: number;
    readonly pageSize: number;
    readonly sort: {
      readonly field: "name" | "balance" | "overdueSince" | "createdAt";
      readonly direction: "asc" | "desc";
    };
  },
) {
  let search: SQL | undefined;
  if (filters.q) {
    const pattern = likePattern(filters.q);
    const byPhone = await phoneCondition(database, filters.q);
    search = sql`(${customers.name} ilike ${pattern} or ${customers.code} ilike ${pattern}${
      byPhone ? sql` or ${byPhone}` : sql``
    })`;
  }
  const where = and(
    filters.status === "all" ? undefined : eq(creditAccounts.status, filters.status),
    filters.overdue === undefined
      ? undefined
      : filters.overdue
        ? sql`${creditAccounts.overdueSince} is not null`
        : sql`${creditAccounts.overdueSince} is null`,
    filters.withBalance === undefined
      ? undefined
      : filters.withBalance
        ? gt(creditAccounts.balancePaisa, 0)
        : eq(creditAccounts.balancePaisa, 0),
    search,
  );
  const column = {
    name: customers.name,
    balance: creditAccounts.balancePaisa,
    overdueSince: creditAccounts.overdueSince,
    createdAt: creditAccounts.createdAt,
  }[page.sort.field];
  const order = page.sort.direction === "asc" ? asc(column) : desc(column);
  const { limit, offset } = pageWindow(page);
  const [rows, [count]] = await Promise.all([
    database
      .select(accountColumns)
      .from(creditAccounts)
      .innerJoin(customers, eq(customers.id, creditAccounts.customerId))
      .where(where)
      .orderBy(sql`${order} nulls last`, asc(creditAccounts.customerId))
      .limit(limit)
      .offset(offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(creditAccounts)
      .innerJoin(customers, eq(customers.id, creditAccounts.customerId))
      .where(where),
  ]);
  return { rows: rows.map(opened), total: count?.total ?? 0 };
}

// ---------------------------------------------------------------------------------------------
// Ledger and open items

/** The balance after the last entry before `from` (0 when there is none). */
export async function balanceBefore(
  database: DbOrTx,
  customerId: string,
  from: string,
): Promise<number> {
  const [row] = await database
    .select({ balance: customerLedger.balanceAfterPaisa })
    .from(customerLedger)
    .where(and(eq(customerLedger.customerId, customerId), lt(customerLedger.businessDate, from)))
    .orderBy(desc(customerLedger.createdAt), desc(customerLedger.id))
    .limit(1);
  return row?.balance ?? 0;
}

/** The balance after the last entry on or before `to` (null when there is none). */
export async function balanceAtEnd(
  database: DbOrTx,
  customerId: string,
  to?: string,
): Promise<number | null> {
  const [row] = await database
    .select({ balance: customerLedger.balanceAfterPaisa })
    .from(customerLedger)
    .where(
      and(
        eq(customerLedger.customerId, customerId),
        to ? lte(customerLedger.businessDate, to) : undefined,
      ),
    )
    .orderBy(desc(customerLedger.createdAt), desc(customerLedger.id))
    .limit(1);
  return row?.balance ?? null;
}

export async function ledgerEntries(
  database: DbOrTx,
  customerId: string,
  filters: { readonly from?: string | undefined; readonly to?: string | undefined },
  page: {
    readonly page: number;
    readonly pageSize: number;
    readonly sort: { readonly direction: "asc" | "desc" };
  },
) {
  const where = and(
    eq(customerLedger.customerId, customerId),
    filters.from ? gte(customerLedger.businessDate, filters.from) : undefined,
    filters.to ? lte(customerLedger.businessDate, filters.to) : undefined,
  );
  const { limit, offset } = pageWindow(page);
  const order =
    page.sort.direction === "asc"
      ? [asc(customerLedger.createdAt), asc(customerLedger.id)]
      : [desc(customerLedger.createdAt), desc(customerLedger.id)];
  const [rows, [count]] = await Promise.all([
    database
      .select({
        entry: customerLedger,
        branchCode: branches.code,
        branchName: branches.name,
        userName: users.name,
      })
      .from(customerLedger)
      .leftJoin(branches, eq(branches.id, customerLedger.branchId))
      .leftJoin(users, eq(users.id, customerLedger.createdBy))
      .where(where)
      .orderBy(...order)
      .limit(limit)
      .offset(offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(customerLedger)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

export async function items(
  database: DbOrTx,
  customerId: string,
  filters: { readonly status: "open" | "paid" | "written_off" | "void" | "all" },
  page: {
    readonly page: number;
    readonly pageSize: number;
    readonly sort: {
      readonly field: "dueDate" | "businessDate";
      readonly direction: "asc" | "desc";
    };
  },
) {
  const where = and(
    eq(creditInvoices.customerId, customerId),
    filters.status === "all" ? undefined : eq(creditInvoices.status, filters.status),
  );
  const column =
    page.sort.field === "dueDate" ? creditInvoices.dueDate : creditInvoices.businessDate;
  const { limit, offset } = pageWindow(page);
  const [rows, [count]] = await Promise.all([
    database
      .select({ item: creditInvoices, branchCode: branches.code, branchName: branches.name })
      .from(creditInvoices)
      .innerJoin(branches, eq(branches.id, creditInvoices.branchId))
      .where(where)
      .orderBy(
        page.sort.direction === "asc" ? asc(column) : desc(column),
        asc(creditInvoices.businessDate),
        asc(creditInvoices.id),
      )
      .limit(limit)
      .offset(offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(creditInvoices)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}
