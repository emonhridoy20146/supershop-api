/** CRD-21 (D-198): the facts the credit-limit review weighs, for every account at once. */
import { sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { num, rowsOf } from "../reports/report-kit";

export interface ReviewFactsRow {
  readonly customerId: string;
  readonly code: string;
  readonly name: string;
  readonly limitPaisa: number;
  readonly termsDays: number;
  readonly graceDays: number;
  readonly balancePaisa: number;
  readonly overdueDays: number;
  readonly peakBalancePaisa: number;
  readonly busiestMonthPaisa: number;
  readonly activeMonths: number;
  readonly avgDaysToPay: number | null;
  readonly maxDaysLate: number;
}

function uuidList(ids: readonly string[]): SQL {
  return sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
}

/** Accounts of customers based at, or billed at, one of the branches. */
function branchScope(branches: readonly string[] | "all"): SQL {
  if (branches === "all") return sql`true`;
  if (branches.length === 0) return sql`false`;
  return sql`(c.home_branch_id in (${uuidList(branches)}) or exists (
    select 1 from credit_invoices bi where bi.customer_id = a.customer_id
      and bi.branch_id in (${uuidList(branches)})))`;
}

/**
 * One row per credit account: limit and terms, the balance and how overdue it is today, and over
 * `from`…`to` the peak balance, the busiest month's credit buying, the months with buying, the
 * days bills took to pay (weighted by amount) and the latest payment past its due date.
 */
export async function reviewFacts(
  database: DbOrTx,
  options: {
    readonly from: string;
    readonly to: string;
    readonly branches: readonly string[] | "all";
    readonly customerId?: string;
  },
): Promise<ReviewFactsRow[]> {
  const { from, to } = options;
  const scope = branchScope(options.branches);
  const one = options.customerId ? sql`a.customer_id = ${options.customerId}::uuid` : sql`true`;
  const rows = await rowsOf(
    database,
    sql`with months as (
        select customer_id, date_trunc('month', business_date) as month, sum(amount_paisa) as amount
        from credit_invoices
        where source = 'sale' and business_date between ${from}::date and ${to}::date
        group by 1, 2),
      buying as (
        select customer_id, max(amount) as busiest, count(*) as active from months group by 1),
      peaks as (
        select customer_id, max(balance_after_paisa) as peak from customer_ledger
        where business_date between ${from}::date and ${to}::date group by 1),
      pays as (
        select i.customer_id,
          round(sum(al.amount_paisa::numeric * (p.business_date - i.business_date))
            / nullif(sum(al.amount_paisa), 0))::int as avg_days,
          max(greatest(p.business_date - i.due_date, 0)) as max_late
        from customer_payment_allocations al
        join customer_payments p on p.id = al.customer_payment_id
        join credit_invoices i on i.id = al.credit_invoice_id
        where p.business_date between ${from}::date and ${to}::date
        group by 1)
      select a.customer_id, c.code, c.name, a.limit_paisa, a.terms_days, a.grace_days,
        a.balance_paisa,
        case when a.overdue_since is null then 0
          else greatest(${to}::date - a.overdue_since, 0) end as overdue_days,
        greatest(coalesce(pk.peak, 0), a.balance_paisa) as peak,
        coalesce(b.busiest, 0) as busiest, coalesce(b.active, 0) as active,
        py.avg_days, coalesce(py.max_late, 0) as max_late
      from credit_accounts a
      join customers c on c.id = a.customer_id
      left join buying b on b.customer_id = a.customer_id
      left join peaks pk on pk.customer_id = a.customer_id
      left join pays py on py.customer_id = a.customer_id
      where c.merged_into_id is null and ${scope} and ${one}
      order by c.name, a.customer_id`,
  );
  return rows.map((row) => ({
    customerId: String(row.customer_id),
    code: String(row.code),
    name: String(row.name),
    limitPaisa: num(row.limit_paisa),
    termsDays: num(row.terms_days),
    graceDays: num(row.grace_days),
    balancePaisa: num(row.balance_paisa),
    overdueDays: num(row.overdue_days),
    peakBalancePaisa: num(row.peak),
    busiestMonthPaisa: num(row.busiest),
    activeMonths: num(row.active),
    avgDaysToPay: row.avg_days === null ? null : num(row.avg_days),
    maxDaysLate: num(row.max_late),
  }));
}
