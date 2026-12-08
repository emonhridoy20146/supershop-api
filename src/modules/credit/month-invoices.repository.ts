/** CRD-23 (D-199): queries for monthly consolidated credit invoices. */
import { and, asc, eq, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  businessCustomers,
  creditAccounts,
  creditMonthInvoiceSales,
  creditMonthInvoices,
  customers,
} from "../../db/schema";
import { num, rowsOf } from "../reports/report-kit";

export type MonthInvoiceRow = typeof creditMonthInvoices.$inferSelect;
export type MonthInvoiceSaleRow = typeof creditMonthInvoiceSales.$inferSelect;

export async function findInvoice(
  database: DbOrTx,
  id: string,
): Promise<MonthInvoiceRow | undefined> {
  const [row] = await database
    .select()
    .from(creditMonthInvoices)
    .where(eq(creditMonthInvoices.id, id));
  return row;
}

export async function findByPeriod(
  database: DbOrTx,
  customerId: string,
  period: string,
): Promise<MonthInvoiceRow | undefined> {
  const [row] = await database
    .select()
    .from(creditMonthInvoices)
    .where(
      and(eq(creditMonthInvoices.customerId, customerId), eq(creditMonthInvoices.period, period)),
    );
  return row;
}

export async function listInvoices(
  database: DbOrTx,
  where: SQL | undefined,
  order: SQL,
  window: { readonly limit: number; readonly offset: number },
): Promise<{ rows: MonthInvoiceRow[]; total: number }> {
  const [rows, totals] = await Promise.all([
    database
      .select()
      .from(creditMonthInvoices)
      .where(where)
      .orderBy(order, asc(creditMonthInvoices.id))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ count: sql<number>`count(*)::int` })
      .from(creditMonthInvoices)
      .where(where),
  ]);
  return { rows, total: totals[0]?.count ?? 0 };
}

export function salesOf(database: DbOrTx, invoiceId: string): Promise<MonthInvoiceSaleRow[]> {
  return database
    .select()
    .from(creditMonthInvoiceSales)
    .where(eq(creditMonthInvoiceSales.invoiceId, invoiceId))
    .orderBy(asc(creditMonthInvoiceSales.businessDate), asc(creditMonthInvoiceSales.invoiceNo));
}

/** The account, its customer and the customer's BIN (B2B), locked against a second issue. */
export async function lockAccount(tx: Tx, customerId: string) {
  const [row] = await tx
    .select({
      customerId: creditAccounts.customerId,
      accountType: creditAccounts.accountType,
      termsDays: creditAccounts.termsDays,
      code: customers.code,
      name: customers.name,
      homeBranchId: customers.homeBranchId,
      bin: businessCustomers.bin,
    })
    .from(creditAccounts)
    .innerJoin(customers, eq(customers.id, creditAccounts.customerId))
    .leftJoin(businessCustomers, eq(businessCustomers.customerId, customers.id))
    .where(eq(creditAccounts.customerId, customerId))
    .for("update", { of: creditAccounts });
  return row;
}

export async function customerRefs(database: DbOrTx, customerIds: readonly string[]) {
  if (customerIds.length === 0) return [];
  return database
    .select({
      id: customers.id,
      code: customers.code,
      name: customers.name,
      bin: businessCustomers.bin,
    })
    .from(customers)
    .leftJoin(businessCustomers, eq(businessCustomers.customerId, customers.id))
    .where(
      sql`${customers.id} in (${sql.join(
        customerIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})`,
    );
}

export interface MonthSaleFacts {
  readonly saleId: string;
  readonly saleSoldAt: Date;
  readonly invoiceNo: string;
  readonly businessDate: string;
  readonly branchId: string;
  readonly netPaisa: number;
  readonly vatPaisa: number;
  readonly totalPaisa: number;
  readonly creditPaisa: number;
}

/** The customer's credit sales of the month (voided ones left out). */
export async function monthSales(
  database: DbOrTx,
  customerId: string,
  from: string,
  to: string,
): Promise<MonthSaleFacts[]> {
  const rows = await rowsOf(
    database,
    sql`select s.id, s.sold_at, s.invoice_no, ci.business_date::text as business_date,
        s.branch_id, s.net_paisa, s.vat_paisa, s.total_paisa, ci.amount_paisa
      from credit_invoices ci
      join sales s on s.id = ci.sale_id and s.sold_at = ci.sale_sold_at
      where ci.customer_id = ${customerId}::uuid and ci.source = 'sale' and ci.status <> 'void'
        and ci.business_date between ${from}::date and ${to}::date
      order by ci.business_date, s.invoice_no`,
  );
  return rows.map((row) => ({
    saleId: String(row.id),
    saleSoldAt: new Date(String(row.sold_at)),
    invoiceNo: String(row.invoice_no),
    businessDate: String(row.business_date),
    branchId: String(row.branch_id),
    netPaisa: num(row.net_paisa),
    vatPaisa: num(row.vat_paisa),
    totalPaisa: num(row.total_paisa),
    creditPaisa: num(row.amount_paisa),
  }));
}

/** Net and VAT of the sales' lines by VAT rate. */
export async function vatByRate(
  database: DbOrTx,
  saleIds: readonly string[],
): Promise<{ vatRateBp: number; netPaisa: number; vatPaisa: number }[]> {
  if (saleIds.length === 0) return [];
  const rows = await rowsOf(
    database,
    sql`select vat_rate_bp, sum(net_paisa) as net, sum(vat_paisa) as vat
      from sale_items where sale_id in (${sql.join(
        saleIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
      group by vat_rate_bp order by vat_rate_bp`,
  );
  return rows.map((row) => ({
    vatRateBp: num(row.vat_rate_bp),
    netPaisa: num(row.net),
    vatPaisa: num(row.vat),
  }));
}

/** The customer ledger over the month: opening balance and the movements by kind. */
export async function ledgerOfMonth(
  database: DbOrTx,
  customerId: string,
  from: string,
  to: string,
) {
  const [row] = await rowsOf(
    database,
    sql`select
      coalesce((select balance_after_paisa from customer_ledger
        where customer_id = ${customerId}::uuid and business_date < ${from}::date
        order by business_date desc, created_at desc, id desc limit 1), 0) as opening,
      coalesce(sum(debit_paisa) filter (where type = 'sale'), 0) as sales,
      coalesce(sum(credit_paisa) filter (where type = 'return'), 0) as returns,
      coalesce(sum(credit_paisa) filter (where type = 'payment'), 0) as payments,
      coalesce(sum(debit_paisa - credit_paisa) filter (where type not in ('sale', 'return', 'payment')), 0) as other
    from customer_ledger
    where customer_id = ${customerId}::uuid
      and business_date between ${from}::date and ${to}::date`,
  );
  return {
    openingBalancePaisa: num(row?.opening),
    salesPaisa: num(row?.sales),
    returnsPaisa: num(row?.returns),
    paymentsPaisa: num(row?.payments),
    otherPaisa: num(row?.other),
  };
}

export async function insertInvoice(
  tx: Tx,
  row: typeof creditMonthInvoices.$inferInsert,
  lines: readonly (typeof creditMonthInvoiceSales.$inferInsert)[],
): Promise<void> {
  await tx.insert(creditMonthInvoices).values(row);
  if (lines.length > 0) await tx.insert(creditMonthInvoiceSales).values([...lines]);
}

/** Accounts of the types with credit sales in the month and no invoice for it yet. */
export async function dueAccounts(
  database: DbOrTx,
  accountTypes: readonly string[],
  period: string,
  from: string,
  to: string,
): Promise<string[]> {
  if (accountTypes.length === 0) return [];
  const rows = await rowsOf(
    database,
    sql`select a.customer_id from credit_accounts a
      where a.account_type::text in (${sql.join(
        accountTypes.map((type) => sql`${type}`),
        sql`, `,
      )})
        and exists (select 1 from credit_invoices ci where ci.customer_id = a.customer_id
          and ci.source = 'sale' and ci.status <> 'void'
          and ci.business_date between ${from}::date and ${to}::date)
        and not exists (select 1 from credit_month_invoices m
          where m.customer_id = a.customer_id and m.period = ${period})
      order by a.customer_id`,
  );
  return rows.map((row) => String(row.customer_id));
}
