/**
 * RPT-01: the owner's dashboard — the day against the day before and the same weekday a week
 * before, for the caller's branches (or one), and each branch beside the others. Gross profit is
 * shown only to users with `report.profit` (it reveals cost).
 */
import {
  addBusinessDays,
  addPaisa,
  businessDateOf,
  divRoundHalfUp,
  paisa,
  subtractPaisa,
  type DashboardBranchDto,
  type DashboardDayDto,
  type DashboardDto,
} from "@supershop/shared";
import { sql, type SQL } from "drizzle-orm";
import { db } from "../../db/client";
import type { AuthedContext } from "../../lib/request-context";
import { assertBranchInScope } from "../inventory/scope";
import * as mfsRepository from "../payments/mfs.repository";
import * as paymentsRepository from "../payments/supplier-payments.repository";
import { listBranchScope } from "../purchasing/common";
import { costTimesQty, inBranches, num, rowsOf, soldWithin } from "./report-kit";

type DayFigures = Map<string, { sales: number; bills: number; returns: number; margin: number }>;

/** Per branch: net sales, bills, returns and margin of each of the days. */
async function dayFigures(branchIds: readonly string[] | "all", dates: readonly string[]) {
  const list = sql.join(
    dates.map((date) => sql`${date}::date`),
    sql`, `,
  );
  const sorted = [...dates].sort();
  const first = sorted[0] ?? businessDateOf(new Date());
  const last = sorted.at(-1) ?? first;
  const sold = (columnSql: SQL) => soldWithin(columnSql, first, last);
  const [sales, cost, returns] = await Promise.all([
    rowsOf(
      db,
      sql`
    select s.branch_id, s.business_date::text as date, count(*)::int as bills,
      sum(s.net_paisa)::text as net, sum(s.vat_paisa)::text as vat
    from sales s
    where s.status = 'completed' and s.business_date in (${list}) and ${sold(sql`s.sold_at`)}
      and ${inBranches(sql`s.branch_id`, branchIds)}
    group by 1, 2`,
    ),
    rowsOf(
      db,
      sql`
    select s.branch_id, s.business_date::text as date,
      sum(round(${costTimesQty(sql`i.unit_cost_paisa`, sql`i.qty_milli`)}))::text as cost
    from sale_items i join sales s on s.id = i.sale_id and s.sold_at = i.sold_at
    where s.status = 'completed' and s.business_date in (${list})
      and ${sold(sql`s.sold_at`)} and ${sold(sql`i.sold_at`)}
      and ${inBranches(sql`s.branch_id`, branchIds)}
    group by 1, 2`,
    ),
    rowsOf(
      db,
      sql`
    select r.branch_id, r.business_date::text as date, sum(r.amount_paisa)::text as amount,
      sum(r.vat_paisa)::text as vat,
      (select coalesce(sum(round(${costTimesQty(sql`ri.unit_cost_paisa`, sql`ri.qty_milli`)})), 0)
        from sale_return_items ri join sale_returns r2 on r2.id = ri.sale_return_id
        where r2.branch_id = r.branch_id and r2.business_date = r.business_date)::text as cost
    from sale_returns r
    where r.business_date in (${list}) and ${inBranches(sql`r.branch_id`, branchIds)}
    group by r.branch_id, r.business_date`,
    ),
  ]);
  const figures = new Map<string, DayFigures>();
  const slot = (branchId: string, date: string) => {
    const byDate = figures.get(branchId) ?? new Map();
    figures.set(branchId, byDate);
    const entry = byDate.get(date) ?? { sales: 0, bills: 0, returns: 0, margin: 0 };
    byDate.set(date, entry);
    return entry;
  };
  for (const row of sales) {
    const entry = slot(String(row.branch_id), String(row.date));
    entry.sales = num(row.net);
    entry.bills = num(row.bills);
    entry.margin = addPaisa(
      paisa(entry.margin),
      subtractPaisa(paisa(num(row.net)), paisa(num(row.vat))),
    );
  }
  for (const row of cost) {
    const entry = slot(String(row.branch_id), String(row.date));
    entry.margin = subtractPaisa(paisa(entry.margin), paisa(num(row.cost)));
  }
  for (const row of returns) {
    const entry = slot(String(row.branch_id), String(row.date));
    entry.returns = num(row.amount);
    // A return gives back its sales value without VAT and takes back its cost.
    entry.margin = addPaisa(
      subtractPaisa(
        paisa(entry.margin),
        subtractPaisa(paisa(num(row.amount)), paisa(num(row.vat))),
      ),
      paisa(num(row.cost)),
    );
  }
  return figures;
}

function dayDto(
  date: string,
  parts: readonly { sales: number; bills: number; returns: number; margin: number }[],
  showProfit: boolean,
): DashboardDayDto {
  const sales = addPaisa(...parts.map((part) => paisa(part.sales)));
  const bills = parts.reduce((count, part) => count + part.bills, 0);
  return {
    date,
    salesPaisa: sales,
    bills,
    averageBasketPaisa: bills > 0 ? Number(divRoundHalfUp(BigInt(sales), BigInt(bills))) : 0,
    returnsPaisa: addPaisa(...parts.map((part) => paisa(part.returns))),
    grossProfitPaisa: showProfit ? addPaisa(...parts.map((part) => paisa(part.margin))) : null,
  };
}

export async function dashboard(
  context: AuthedContext,
  query: { date?: string | undefined; branchId?: string | undefined },
): Promise<DashboardDto> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const branchIds = listBranchScope(context, query.branchId);
  const date = query.date ?? businessDateOf(new Date());
  const yesterday = addBusinessDays(date, -1);
  const lastWeek = addBusinessDays(date, -7);
  const showProfit = context.actor.permissions.has("report.profit");

  const [figures, branchRows, cashRows, shiftRows, receivable, openBills, advances, hourly, top] =
    await Promise.all([
      dayFigures(branchIds, [date, yesterday, lastWeek]),
      rowsOf(
        db,
        sql`select id, code, name from branches b
        where b.is_active and ${inBranches(sql`b.id`, branchIds)} order by code`,
      ),
      rowsOf(
        db,
        sql`
        select l.branch_id, coalesce(sum(l.debit_paisa - l.credit_paisa), 0)::text as balance
        from journal_lines l join accounts a on a.id = l.account_id
        where a.system_key in ('cash_tills', 'cash_safe') and l.business_date <= ${date}::date
          and ${inBranches(sql`l.branch_id`, branchIds)}
        group by 1`,
      ),
      rowsOf(
        db,
        sql`select branch_id, count(*)::int as n from shifts
        where status = 'open' and ${inBranches(sql`branch_id`, branchIds)} group by 1`,
      ),
      rowsOf(
        db,
        sql`
        select coalesce(sum(amount_paisa - paid_paisa - credited_paisa), 0)::text as open
        from credit_invoices where status = 'open' and ${inBranches(sql`branch_id`, branchIds)}`,
      ),
      paymentsRepository.openBills(db, { branchIds }),
      paymentsRepository.advancesBySupplier(db, branchIds),
      rowsOf(
        db,
        sql`
        select extract(hour from s.sold_at at time zone 'Asia/Dhaka')::int as hour,
          coalesce(sum(s.net_paisa) filter (where s.business_date = ${date}::date), 0)::text as today,
          coalesce(sum(s.net_paisa) filter (where s.business_date = ${yesterday}::date), 0)::text as yesterday
        from sales s
        where s.status = 'completed' and s.business_date in (${date}::date, ${yesterday}::date)
          and ${soldWithin(sql`s.sold_at`, yesterday, date)}
          and ${inBranches(sql`s.branch_id`, branchIds)}
        group by 1`,
      ),
      rowsOf(
        db,
        sql`
        select v.id, p.name || case when v.name = 'Standard' then '' else ' — ' || v.name end as name,
          sum(i.qty_milli)::text as qty, sum(i.net_paisa)::text as net
        from sale_items i
        join sales s on s.id = i.sale_id and s.sold_at = i.sold_at
        join variants v on v.id = i.variant_id join products p on p.id = v.product_id
        where s.status = 'completed' and s.business_date = ${date}::date
          and ${soldWithin(sql`s.sold_at`, date, date)} and ${soldWithin(sql`i.sold_at`, date, date)}
          and ${inBranches(sql`s.branch_id`, branchIds)}
        group by v.id, p.name, v.name order by sum(i.net_paisa) desc limit 10`,
      ),
    ]);

  const unverified = await mfsRepository.unverifiedOn(
    db,
    query.branchId ? [query.branchId] : branchRows.map((row) => String(row.id)),
    date,
  );

  const cashOf = new Map(cashRows.map((row) => [String(row.branch_id), num(row.balance)]));
  const shiftsOf = new Map(shiftRows.map((row) => [String(row.branch_id), num(row.n)]));
  const partsFor = (day: string, ids: readonly string[]) =>
    ids.map((id) => figures.get(id)?.get(day) ?? { sales: 0, bills: 0, returns: 0, margin: 0 });
  const ids = branchRows.map((row) => String(row.id));
  const byBranch: DashboardBranchDto[] = branchRows.map((row) => {
    const id = String(row.id);
    return {
      branch: { id, code: String(row.code), name: String(row.name) },
      today: dayDto(date, partsFor(date, [id]), showProfit),
      yesterday: dayDto(yesterday, partsFor(yesterday, [id]), showProfit),
      lastWeek: dayDto(lastWeek, partsFor(lastWeek, [id]), showProfit),
      cashInHandPaisa: cashOf.get(id) ?? 0,
      openShifts: shiftsOf.get(id) ?? 0,
    };
  });
  const hours = new Map(hourly.map((row) => [num(row.hour), row]));
  return {
    date,
    branchId: query.branchId ?? null,
    today: dayDto(date, partsFor(date, ids), showProfit),
    yesterday: dayDto(yesterday, partsFor(yesterday, ids), showProfit),
    lastWeek: dayDto(lastWeek, partsFor(lastWeek, ids), showProfit),
    cashInHandPaisa: addPaisa(...ids.map((id) => paisa(cashOf.get(id) ?? 0))),
    receivablePaisa: num(receivable[0]?.open),
    payablePaisa: addPaisa(
      ...openBills.map((bill) =>
        subtractPaisa(
          paisa(bill.receipt.totalPaisa),
          addPaisa(paisa(Number(bill.returnedPaisa)), paisa(Number(bill.paidPaisa))),
        ),
      ),
    ),
    supplierAdvancesPaisa: addPaisa(...[...advances.values()].map((value) => paisa(value))),
    unverifiedMfs: unverified,
    openShifts: ids.reduce((count, id) => count + (shiftsOf.get(id) ?? 0), 0),
    hourly: Array.from({ length: 24 }, (_, hour) => ({
      hour,
      todayPaisa: num(hours.get(hour)?.today),
      yesterdayPaisa: num(hours.get(hour)?.yesterday),
    })),
    topProducts: top.map((row) => ({
      variantId: String(row.id),
      name: String(row.name),
      qtyMilli: num(row.qty),
      salesPaisa: num(row.net),
    })),
    byBranch,
    generatedAt: new Date().toISOString(),
  };
}
