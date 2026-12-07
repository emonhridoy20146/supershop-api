/** Cash-flow statement and cash forecast queries (FIN-07, task 7.14 part 2c, D-180). */
import { sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { inBranches, rowsOf, type SqlRow } from "../reports/report-kit";

type Branches = readonly string[] | "all";

const ids = (list: readonly string[]): SQL =>
  list.length === 0
    ? sql`null::uuid`
    : sql.join(
        list.map((id) => sql`${id}::uuid`),
        sql`, `,
      );

/** Every ledger account with its system key, parent and whether a cash account books to it. */
export async function accountsForCashFlow(database: DbOrTx): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`
    select a.id::text, a.code, a.name, a.type::text, a.system_key, a.parent_id::text,
      exists (select 1 from cash_accounts ca where ca.ledger_account_id = a.id) as books_cash
    from accounts a`,
  );
}

/** Σ (debit − credit) on cash accounts up to and including a day. */
export async function cashBalance(
  database: DbOrTx,
  input: { readonly cashIds: readonly string[]; readonly through: string; readonly branchIds: Branches },
): Promise<number> {
  const rows = await rowsOf(
    database,
    sql`
    select coalesce(sum(jl.debit_paisa - jl.credit_paisa), 0)::text as balance
    from journal_lines jl
    where jl.account_id in (${ids(input.cashIds)}) and jl.business_date <= ${input.through}::date
      and ${inBranches(sql`jl.branch_id`, input.branchIds)}`,
  );
  return Number(rows[0]?.balance ?? 0);
}

/**
 * The other side of every entry that moved cash in the period, per account: what came in
 * (credit) and went out (debit), entry by entry. Lines on cash accounts are left out, so
 * transfers between cash accounts cancel.
 */
export async function cashCounterparts(
  database: DbOrTx,
  input: {
    readonly cashIds: readonly string[];
    readonly from: string;
    readonly to: string;
    readonly branchIds: Branches;
  },
): Promise<SqlRow[]> {
  const branches = inBranches(sql`jl.branch_id`, input.branchIds);
  return rowsOf(
    database,
    sql`
    with moved as (
      select distinct jl.journal_entry_id from journal_lines jl
      where jl.account_id in (${ids(input.cashIds)})
        and jl.business_date between ${input.from}::date and ${input.to}::date and ${branches}
    ),
    per_entry as (
      select jl.account_id, jl.journal_entry_id, sum(jl.credit_paisa - jl.debit_paisa) as net
      from journal_lines jl join moved m on m.journal_entry_id = jl.journal_entry_id
      where jl.account_id not in (${ids(input.cashIds)})
        and jl.business_date between ${input.from}::date and ${input.to}::date and ${branches}
      group by jl.account_id, jl.journal_entry_id
    )
    select account_id::text, coalesce(sum(net) filter (where net > 0), 0)::text as inflow,
      coalesce(-sum(net) filter (where net < 0), 0)::text as outflow
    from per_entry group by account_id`,
  );
}

/** Open customer credit (amount less paid and credited) by due date. */
export async function receivablesDue(
  database: DbOrTx,
  input: { readonly until: string; readonly branchIds: Branches },
): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`
    select ci.due_date::text as day, sum(ci.amount_paisa - ci.paid_paisa - ci.credited_paisa)::text as amount
    from credit_invoices ci
    where ci.status = 'open' and ci.amount_paisa - ci.paid_paisa - ci.credited_paisa > 0
      and ci.due_date <= ${input.until}::date and ${inBranches(sql`ci.branch_id`, input.branchIds)}
    group by ci.due_date`,
  );
}

/** Pending cheques by due date and direction. */
export async function chequesDue(
  database: DbOrTx,
  input: { readonly until: string; readonly branchIds: Branches },
): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`
    select c.due_date::text as day, c.direction::text as direction, sum(c.amount_paisa)::text as amount
    from cheques c
    where c.status = 'pending' and c.due_date <= ${input.until}::date
      and ${inBranches(sql`c.branch_id`, input.branchIds)}
    group by c.due_date, c.direction`,
  );
}

/**
 * What is owed to suppliers, laid on their latest posted receipts (payments clear the oldest
 * first), each due on its receipt date plus the supplier's payment terms.
 */
export async function payablesDue(
  database: DbOrTx,
  input: { readonly until: string; readonly branchIds: Branches },
): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`
    with owed as (
      select sl.supplier_id, sum(sl.credit_paisa - sl.debit_paisa) as owed
      from supplier_ledger sl where ${inBranches(sql`sl.branch_id`, input.branchIds)}
      group by sl.supplier_id having sum(sl.credit_paisa - sl.debit_paisa) > 0
    ),
    receipts as (
      select g.supplier_id, g.business_date, g.total_paisa,
        coalesce(sum(g.total_paisa) over (partition by g.supplier_id
          order by g.business_date desc, g.id desc rows between unbounded preceding and 1 preceding), 0) as newer
      from goods_receipts g join owed o on o.supplier_id = g.supplier_id
      where g.status = 'posted' and not g.consignment and ${inBranches(sql`g.branch_id`, input.branchIds)}
    ),
    laid as (
      select r.supplier_id, (r.business_date + coalesce(s.payment_terms_days, 0))::date as day,
        least(r.total_paisa, o.owed - r.newer) as amount
      from receipts r join owed o on o.supplier_id = r.supplier_id join suppliers s on s.id = r.supplier_id
      where r.newer < o.owed
    ),
    unplaced as (
      select o.supplier_id, o.owed - coalesce((select sum(l.amount) from laid l
        where l.supplier_id = o.supplier_id), 0) as amount
      from owed o
    )
    select day::text, sum(amount)::text as amount from laid where day <= ${input.until}::date group by day
    union all
    select null, sum(amount)::text from unplaced where amount > 0`,
  );
}

/** Unpaid loan instalments by due date. */
export async function loansDue(
  database: DbOrTx,
  input: { readonly until: string; readonly branchIds: Branches },
): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`
    select ls.due_on::text as day, sum(ls.principal_paisa + ls.interest_paisa)::text as amount
    from loan_schedule ls join loans l on l.id = ls.loan_id
    where ls.paid_at is null and ls.due_on <= ${input.until}::date and l.is_active
      and ${inBranches(sql`l.branch_id`, input.branchIds)}
    group by ls.due_on`,
  );
}

export async function recurringExpenses(database: DbOrTx, branchIds: Branches): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`
    select re.day_of_month::int as day_of_month, re.amount_paisa::text as amount
    from recurring_expenses re
    where re.is_active and ${inBranches(sql`re.branch_id`, branchIds)}`,
  );
}

/** The latest approved or paid payroll run of each branch (or business-wide run). */
export async function lastPayroll(database: DbOrTx, branchIds: Branches): Promise<SqlRow[]> {
  const scope =
    branchIds === "all" ? sql`true` : sql`pr.branch_id is not null and ${inBranches(sql`pr.branch_id`, branchIds)}`;
  return rowsOf(
    database,
    sql`
    select distinct on (pr.branch_id) pr.net_paisa::text as amount, pr.pay_by_on::text as pay_by_on
    from payroll_runs pr
    where pr.status in ('approved', 'paid') and ${scope}
    order by pr.branch_id, pr.period desc`,
  );
}
