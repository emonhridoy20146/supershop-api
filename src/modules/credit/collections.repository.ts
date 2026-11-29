import { and, asc, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  branches,
  creditInvoices,
  customerPaymentAllocations,
  customerPayments,
  customers,
  users,
} from "../../db/schema";
import { pageWindow } from "../../lib/pagination";

export async function findPayment(database: DbOrTx, id: string) {
  const [row] = await database
    .select({
      payment: customerPayments,
      customerCode: customers.code,
      customerName: customers.name,
      branchCode: branches.code,
      branchName: branches.name,
      userName: users.name,
    })
    .from(customerPayments)
    .innerJoin(customers, eq(customers.id, customerPayments.customerId))
    .innerJoin(branches, eq(branches.id, customerPayments.branchId))
    .leftJoin(users, eq(users.id, customerPayments.createdBy))
    .where(eq(customerPayments.id, id));
  return row;
}

export function allocationsOf(database: DbOrTx, paymentIds: readonly string[]) {
  if (paymentIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      paymentId: customerPaymentAllocations.customerPaymentId,
      itemId: customerPaymentAllocations.creditInvoiceId,
      amountPaisa: customerPaymentAllocations.amountPaisa,
      reference: creditInvoices.invoiceNo,
      dueDate: creditInvoices.dueDate,
    })
    .from(customerPaymentAllocations)
    .innerJoin(creditInvoices, eq(creditInvoices.id, customerPaymentAllocations.creditInvoiceId))
    .where(inArray(customerPaymentAllocations.customerPaymentId, [...paymentIds]))
    .orderBy(asc(creditInvoices.dueDate), asc(creditInvoices.id));
}

export async function insertPayment(
  tx: Tx,
  row: typeof customerPayments.$inferInsert,
): Promise<void> {
  await tx.insert(customerPayments).values(row);
}

export async function insertAllocations(
  tx: Tx,
  rows: (typeof customerPaymentAllocations.$inferInsert)[],
): Promise<void> {
  if (rows.length > 0) await tx.insert(customerPaymentAllocations).values(rows);
}

export async function listPayments(
  database: DbOrTx,
  filters: {
    readonly from?: string | undefined;
    readonly to?: string | undefined;
    readonly customerId?: string | undefined;
    readonly method?: (typeof customerPayments.$inferSelect)["method"] | undefined;
    readonly branchIds: readonly string[] | "all";
    readonly branchId?: string | undefined;
  },
  page: {
    readonly page: number;
    readonly pageSize: number;
    readonly sort: {
      readonly field: "createdAt" | "amountPaisa";
      readonly direction: "asc" | "desc";
    };
  },
) {
  const where = and(
    filters.from ? gte(customerPayments.businessDate, filters.from) : undefined,
    filters.to ? lte(customerPayments.businessDate, filters.to) : undefined,
    filters.customerId ? eq(customerPayments.customerId, filters.customerId) : undefined,
    filters.method ? eq(customerPayments.method, filters.method) : undefined,
    filters.branchId ? eq(customerPayments.branchId, filters.branchId) : undefined,
    filters.branchIds === "all"
      ? undefined
      : filters.branchIds.length === 0
        ? sql`false`
        : inArray(customerPayments.branchId, [...filters.branchIds]),
  );
  const column =
    page.sort.field === "createdAt" ? customerPayments.createdAt : customerPayments.amountPaisa;
  const { limit, offset } = pageWindow(page);
  const [rows, [count]] = await Promise.all([
    database
      .select({ id: customerPayments.id })
      .from(customerPayments)
      .where(where)
      .orderBy(page.sort.direction === "asc" ? asc(column) : desc(column), asc(customerPayments.id))
      .limit(limit)
      .offset(offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(customerPayments)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}
