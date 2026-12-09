import type { SortSpec } from "@supershop/shared";
import { and, asc, desc, eq, inArray, lte, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { branches, business, creditAccounts, creditInvoices, customers } from "../../db/schema";
import { withPhone } from "../customers/sealed";

const outstanding = sql<number>`(${creditInvoices.amountPaisa} - ${creditInvoices.paidPaisa} - ${creditInvoices.creditedPaisa})`;

function scope(branchIds: readonly string[] | "all"): SQL | undefined {
  if (branchIds === "all") return undefined;
  if (branchIds.length === 0) return sql`false`;
  return inArray(creditInvoices.branchId, [...branchIds]);
}

function itemSelect(database: DbOrTx) {
  return database
    .select({
      item: creditInvoices,
      customer: {
        id: customers.id,
        code: customers.code,
        name: customers.name,
        phoneEnc: customers.phoneEnc,
      },
      branch: { id: branches.id, code: branches.code, name: branches.name },
    })
    .from(creditInvoices)
    .innerJoin(customers, eq(customers.id, creditInvoices.customerId))
    .innerJoin(branches, eq(branches.id, creditInvoices.branchId));
}

/** The customer's sealed number opened (CUS-12). */
function opened<T extends { customer: { phoneEnc: string | null } }>(row: T) {
  return { ...row, customer: withPhone(row.customer) };
}

export type OpenItemView = Awaited<ReturnType<typeof openItems>>[number];

/** Open bills (made on or before `asOf`) of the branches, oldest first. */
export async function openItems(
  database: DbOrTx,
  filters: { branchIds: readonly string[] | "all"; asOf: string; customerId?: string },
) {
  const rows = await itemSelect(database)
    .where(
      and(
        eq(creditInvoices.status, "open"),
        scope(filters.branchIds),
        lte(creditInvoices.businessDate, filters.asOf),
        filters.customerId ? eq(creditInvoices.customerId, filters.customerId) : undefined,
      ),
    )
    .orderBy(asc(creditInvoices.businessDate), asc(creditInvoices.id));
  return rows.map(opened);
}

const OVERDUE_SORT = { dueDate: creditInvoices.dueDate, outstandingPaisa: outstanding } as const;

export async function overdueItems(
  database: DbOrTx,
  filters: { branchIds: readonly string[] | "all"; dueBefore: string },
  page: { limit: number; offset: number; sort: SortSpec<keyof typeof OVERDUE_SORT> },
) {
  const where = and(
    eq(creditInvoices.status, "open"),
    scope(filters.branchIds),
    sql`${creditInvoices.dueDate} <= ${filters.dueBefore}::date`,
  );
  const column = OVERDUE_SORT[page.sort.field];
  const rows = await itemSelect(database)
    .where(where)
    .orderBy(page.sort.direction === "desc" ? desc(column) : asc(column), asc(creditInvoices.id))
    .limit(page.limit)
    .offset(page.offset);
  const [count] = await database
    .select({
      total: sql<number>`count(*)::int`,
      amount: sql<string>`coalesce(sum(${outstanding}), 0)::text`,
    })
    .from(creditInvoices)
    .where(where);
  return {
    rows: rows.map(opened),
    total: count?.total ?? 0,
    outstandingPaisa: Number(count?.amount ?? 0),
  };
}

export async function statementParties(database: DbOrTx, customerId: string) {
  const [row] = await database
    .select({
      customer: {
        id: customers.id,
        code: customers.code,
        name: customers.name,
        phoneEnc: customers.phoneEnc,
      },
      limitPaisa: creditAccounts.limitPaisa,
    })
    .from(creditAccounts)
    .innerJoin(customers, eq(customers.id, creditAccounts.customerId))
    .where(eq(creditAccounts.customerId, customerId));
  const [shop] = await database
    .select({
      name: business.name,
      address: business.address,
      phone: business.phone,
      bin: business.bin,
    })
    .from(business)
    .limit(1);
  return row
    ? { ...opened(row), business: shop ?? { name: "", address: null, phone: null, bin: null } }
    : undefined;
}
