/**
 * BIZ-01: rebuilds the reporting store (`fact_*`, D-174) for a range of business dates from the
 * posted documents and the stock ledger. Each statement replaces every row of the range; the
 * caller runs them in one transaction under an advisory lock so two rebuilds never interleave.
 */
import { sql } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { costTimesQty } from "../reports/report-kit";

/** Serialises rebuilds: a nightly job and a manual rebuild never write the same rows at once. */
export async function lockStore(tx: DbOrTx): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('fact-refresh'))`);
}

/** Sales lines of completed bills and returns booked in the range, per product and channel. */
export async function rebuildSales(tx: DbOrTx, from: string, to: string): Promise<number> {
  await tx.execute(
    sql`delete from fact_sales_daily where business_date between ${from}::date and ${to}::date`,
  );
  const result = await tx.execute(sql`
    insert into fact_sales_daily (
      business_date, branch_id, variant_id, channel, qty_milli, gross_paisa, discount_paisa,
      net_paisa, vat_paisa, cost_paisa, returns_qty_milli, returns_paisa, returns_vat_paisa,
      returns_cost_paisa, lines
    )
    select x.business_date, x.branch_id, x.variant_id, x.channel,
      sum(x.qty)::bigint, sum(x.gross)::bigint, sum(x.discount)::bigint, sum(x.net)::bigint,
      sum(x.vat)::bigint, round(sum(x.cost))::bigint, sum(x.r_qty)::bigint, sum(x.r_amount)::bigint,
      sum(x.r_vat)::bigint, round(sum(x.r_cost))::bigint, sum(x.lines)::int
    from (
      select s.business_date, s.branch_id, si.variant_id, s.channel,
        si.qty_milli as qty, si.gross_paisa as gross,
        si.discount_paisa + si.bill_discount_paisa as discount,
        si.net_paisa as net, si.vat_paisa as vat,
        ${costTimesQty(sql`si.unit_cost_paisa`, sql`si.qty_milli`)} as cost,
        0 as r_qty, 0 as r_amount, 0 as r_vat, 0::numeric as r_cost, 1 as lines
      from sales s
      join sale_items si on si.sale_id = s.id and si.sold_at = s.sold_at
      where s.status = 'completed' and s.business_date between ${from}::date and ${to}::date
      union all
      select r.business_date, r.branch_id, ri.variant_id, s.channel,
        0, 0, 0, 0, 0, 0::numeric,
        ri.qty_milli, ri.amount_paisa, ri.vat_paisa,
        ${costTimesQty(sql`ri.unit_cost_paisa`, sql`ri.qty_milli`)}, 0
      from sale_returns r
      join sale_return_items ri on ri.sale_return_id = r.id
      join sales s on s.id = r.original_sale_id and s.sold_at = r.original_sold_at
      where r.business_date between ${from}::date and ${to}::date
    ) x
    group by x.business_date, x.branch_id, x.variant_id, x.channel`);
  return result.rowCount ?? 0;
}

/** Completed bills per branch, day and channel. */
export async function rebuildBaskets(tx: DbOrTx, from: string, to: string): Promise<number> {
  await tx.execute(
    sql`delete from fact_basket_daily where business_date between ${from}::date and ${to}::date`,
  );
  const result = await tx.execute(sql`
    insert into fact_basket_daily (business_date, branch_id, channel, bills, items_milli, net_paisa)
    select s.business_date, s.branch_id, s.channel, count(distinct s.id)::int,
      sum(si.qty_milli)::bigint, sum(si.net_paisa)::bigint
    from sales s
    join sale_items si on si.sale_id = s.id and si.sold_at = s.sold_at
    where s.status = 'completed' and s.business_date between ${from}::date and ${to}::date
    group by s.business_date, s.branch_id, s.channel`);
  return result.rowCount ?? 0;
}

/**
 * Closing stock per product, branch and day, valued like INV-08: Σ quantity × the cost each
 * movement carried, plus landed costs capitalised after the receipt (D-138), up to the day.
 */
export async function rebuildStock(tx: DbOrTx, from: string, to: string): Promise<number> {
  await tx.execute(
    sql`delete from fact_stock_daily where business_date between ${from}::date and ${to}::date`,
  );
  const result = await tx.execute(sql`
    with moves as (
      select sm.branch_id, sm.variant_id, sm.business_date, sm.qty_milli::numeric as qty,
        ${costTimesQty(sql`sm.unit_cost_paisa`, sql`sm.qty_milli`)} as value
      from stock_movements sm
      where sm.business_date <= ${to}::date
      union all
      select gr.branch_id, gri.variant_id, lc.business_date, 0, lcl.capitalised_paisa::numeric
      from landed_cost_lines lcl
      join landed_costs lc on lc.id = lcl.landed_cost_id
      join goods_receipt_items gri on gri.id = lcl.goods_receipt_item_id
      join goods_receipts gr on gr.id = gri.goods_receipt_id
      where lcl.capitalised_paisa <> 0 and lc.business_date <= ${to}::date
    ),
    opening as (
      select branch_id, variant_id, sum(qty) as qty, sum(value) as value
      from moves where business_date < ${from}::date
      group by branch_id, variant_id
      having sum(qty) <> 0 or round(sum(value)) <> 0
    ),
    deltas as (
      select branch_id, variant_id, business_date, sum(qty) as qty, sum(value) as value
      from moves where business_date >= ${from}::date
      group by branch_id, variant_id, business_date
    ),
    keys as (
      select branch_id, variant_id from opening
      union
      select branch_id, variant_id from deltas
    ),
    days as (
      select generate_series(${from}::date, ${to}::date, interval '1 day')::date as day
    ),
    grid as (
      select d.day, k.branch_id, k.variant_id,
        coalesce(o.qty, 0) + coalesce(sum(m.qty) over w, 0) as qty,
        coalesce(o.value, 0) + coalesce(sum(m.value) over w, 0) as value
      from keys k
      cross join days d
      left join opening o on o.branch_id = k.branch_id and o.variant_id = k.variant_id
      left join deltas m
        on m.branch_id = k.branch_id and m.variant_id = k.variant_id and m.business_date = d.day
      window w as (partition by k.branch_id, k.variant_id order by d.day)
    )
    insert into fact_stock_daily (business_date, branch_id, variant_id, qty_milli, value_paisa)
    select day, branch_id, variant_id, qty::bigint, round(value)::bigint
    from grid
    where qty <> 0 or round(value) <> 0`);
  return result.rowCount ?? 0;
}

export async function recordRefresh(
  tx: DbOrTx,
  row: {
    id: string;
    fromDate: string;
    toDate: string;
    salesRows: number;
    basketRows: number;
    stockRows: number;
    refreshedBy: string | null;
    durationMs: number;
  },
): Promise<void> {
  await tx.execute(sql`
    insert into fact_refreshes
      (id, from_date, to_date, sales_rows, basket_rows, stock_rows, refreshed_by, duration_ms)
    values (${row.id}, ${row.fromDate}::date, ${row.toDate}::date, ${row.salesRows},
      ${row.basketRows}, ${row.stockRows}, ${row.refreshedBy}, ${row.durationMs})`);
}

export interface StoreStatusRow {
  readonly refreshedThrough: string | null;
  readonly refreshedAt: Date | null;
  readonly salesRows: number;
  readonly basketRows: number;
  readonly stockRows: number;
}

export async function storeStatus(database: DbOrTx): Promise<StoreStatusRow> {
  const result = await database.execute<{
    through: string | null;
    at: Date | string | null;
    sales: string;
    baskets: string;
    stock: string;
  }>(sql`
    select (select max(to_date)::text from fact_refreshes) as through,
      (select max(created_at) from fact_refreshes) as at,
      (select count(*) from fact_sales_daily)::text as sales,
      (select count(*) from fact_basket_daily)::text as baskets,
      (select count(*) from fact_stock_daily)::text as stock`);
  const row = result.rows[0];
  return {
    refreshedThrough: row?.through ?? null,
    refreshedAt: row?.at ? new Date(row.at) : null,
    salesRows: Number(row?.sales ?? 0),
    basketRows: Number(row?.baskets ?? 0),
    stockRows: Number(row?.stock ?? 0),
  };
}
