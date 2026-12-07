/**
 * Scorecard facts (SRM-06 suppliers, WMS-12 warehouses, HRM-12 staff; task 7.14, D-177), read
 * from posted documents within the caller's branches. Sums come back as text.
 */
import { sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { inBranches, rowsOf, type SqlRow } from "../reports/report-kit";

type Branches = readonly string[] | "all";

interface Period {
  readonly from: string;
  readonly to: string;
  readonly branchIds: Branches;
}

const dhakaDate = (column: SQL) => sql`(${column} at time zone 'Asia/Dhaka')::date`;
const optionalId = (column: SQL, id: string | undefined) =>
  id ? sql`and ${column} = ${id}::uuid` : sql``;

/** Returns that count against a supplier's quality (not excess or "other"). */
const QUALITY_REASONS = sql`('damaged', 'expired', 'wrong_item', 'quality')`;

/**
 * Per supplier: orders due (expected date in the period, up to `dueThrough`) and how they were
 * delivered; receipts, quality returns, cost changes and claims in the period.
 */
export async function supplierFacts(
  database: DbOrTx,
  input: Period & { readonly dueThrough: string; readonly supplierId: string | undefined },
): Promise<SqlRow[]> {
  const period = (column: SQL) => sql`${column} between ${input.from}::date and ${input.to}::date`;
  const supplier = (column: SQL) => optionalId(column, input.supplierId);
  return rowsOf(
    database,
    sql`
    with due as (
      select po.id, po.supplier_id, po.expected_date
      from purchase_orders po
      where po.status in ('approved', 'partial', 'received', 'closed') and po.expected_date is not null
        and po.expected_date between ${input.from}::date and ${input.dueThrough}::date
        and ${inBranches(sql`po.branch_id`, input.branchIds)} ${supplier(sql`po.supplier_id`)}
    ),
    po_lines as (
      select d.supplier_id, d.id as po_id, i.qty_milli as ordered,
        least(i.received_milli, i.qty_milli) as received,
        least(coalesce((select sum(gi.qty_milli) from goods_receipt_items gi
          join goods_receipts g on g.id = gi.goods_receipt_id
          where gi.purchase_order_item_id = i.id and g.status = 'posted'
            and g.business_date <= d.expected_date), 0), i.qty_milli) as on_time_qty
      from due d join purchase_order_items i on i.purchase_order_id = d.id
    ),
    orders as (
      select supplier_id, po_id, sum(ordered) as ordered, sum(received) as received,
        bool_and(on_time_qty >= ordered) as on_time
      from po_lines group by supplier_id, po_id
    ),
    po_facts as (
      select supplier_id, count(*) as due, count(*) filter (where on_time) as on_time,
        sum(ordered) as ordered, sum(received) as received
      from orders group by supplier_id
    ),
    receipt_lines as (
      select g.supplier_id, gi.cost_paisa, gi.line_total_paisa,
        (select gi2.cost_paisa from goods_receipt_items gi2 join goods_receipts g2 on g2.id = gi2.goods_receipt_id
          where g2.supplier_id = g.supplier_id and gi2.variant_id = gi.variant_id and g2.status = 'posted'
            and (g2.posted_at, gi2.id) < (g.posted_at, gi.id)
          order by g2.posted_at desc, gi2.id desc limit 1) as prev_cost
      from goods_receipt_items gi join goods_receipts g on g.id = gi.goods_receipt_id
      where g.status = 'posted' and ${period(sql`g.business_date`)}
        and ${inBranches(sql`g.branch_id`, input.branchIds)} ${supplier(sql`g.supplier_id`)}
    ),
    price as (
      select supplier_id, count(*) as lines,
        count(*) filter (where prev_cost is not null and prev_cost <> cost_paisa) as changed,
        sum((cost_paisa - prev_cost)::numeric * 10000 / prev_cost * line_total_paisa)
          filter (where prev_cost > 0) as weighted_change,
        sum(line_total_paisa) filter (where prev_cost > 0) as weight
      from receipt_lines group by supplier_id
    ),
    receipts as (
      select g.supplier_id, sum(g.total_paisa) as purchases
      from goods_receipts g
      where g.status = 'posted' and ${period(sql`g.business_date`)}
        and ${inBranches(sql`g.branch_id`, input.branchIds)} ${supplier(sql`g.supplier_id`)}
      group by g.supplier_id
    ),
    rejects as (
      select pr.supplier_id, sum(pr.total_paisa) as rejected
      from purchase_returns pr
      where pr.status = 'posted' and pr.reason in ${QUALITY_REASONS} and ${period(sql`pr.business_date`)}
        and ${inBranches(sql`pr.branch_id`, input.branchIds)} ${supplier(sql`pr.supplier_id`)}
      group by pr.supplier_id
    ),
    claims as (
      select c.supplier_id, count(*) as claims, sum(c.amount_paisa) as amount
      from supplier_claims c
      where c.status <> 'rejected' and ${period(dhakaDate(sql`c.raised_at`))}
        and ${inBranches(sql`c.branch_id`, input.branchIds)} ${supplier(sql`c.supplier_id`)}
      group by c.supplier_id
    )
    select s.id::text, s.name,
      coalesce(pf.due, 0)::int as due, coalesce(pf.on_time, 0)::int as on_time,
      coalesce(pf.ordered, 0)::text as ordered, coalesce(pf.received, 0)::text as received,
      coalesce(r.purchases, 0)::text as purchases, coalesce(rj.rejected, 0)::text as rejected,
      coalesce(p.lines, 0)::int as lines, coalesce(p.changed, 0)::int as changed,
      case when p.weight > 0 then round(p.weighted_change / p.weight) end::text as avg_change,
      coalesce(c.claims, 0)::int as claims, coalesce(c.amount, 0)::text as claim_amount
    from suppliers s
      left join po_facts pf on pf.supplier_id = s.id
      left join receipts r on r.supplier_id = s.id
      left join rejects rj on rj.supplier_id = s.id
      left join price p on p.supplier_id = s.id
      left join claims c on c.supplier_id = s.id
    where (pf.supplier_id is not null or r.supplier_id is not null or c.supplier_id is not null
      or rj.supplier_id is not null)`,
  );
}

/** Per branch: picking in the period, putaway after receipts, and bin space now. */
export async function warehouseFacts(database: DbOrTx, input: Period): Promise<SqlRow[]> {
  const period = (column: SQL) =>
    sql`${dhakaDate(column)} between ${input.from}::date and ${input.to}::date`;
  return rowsOf(
    database,
    sql`
    with picks as (
      select pl.branch_id, count(distinct pl.id) as lists, count(*) as lines,
        count(*) filter (where pi.picked_milli = pi.qty_milli) as exact,
        sum(pi.qty_milli) as ordered, sum(least(pi.picked_milli, pi.qty_milli)) as picked
      from pick_lists pl join pick_list_items pi on pi.pick_list_id = pl.id
      where pl.status in ('picked', 'packed') and pl.picked_at is not null and ${period(sql`pl.picked_at`)}
      group by pl.branch_id
    ),
    putaways as (
      select t.branch_id, count(*) as done,
        round(avg(extract(epoch from (t.done_at - g.posted_at)) / 60)) as minutes
      from putaway_tasks t
        join goods_receipt_items gi on gi.id = t.goods_receipt_item_id
        join goods_receipts g on g.id = gi.goods_receipt_id
      where t.status = 'done' and t.done_at is not null and g.posted_at is not null
        and ${period(sql`t.done_at`)}
      group by t.branch_id
    ),
    space as (
      select b.branch_id, sum(b.capacity_milli) as capacity, coalesce(sum(st.qty), 0) as used
      from bins b left join (select bin_id, sum(qty_milli) as qty from bin_stock group by bin_id) st
        on st.bin_id = b.id
      where b.is_active and b.capacity_milli > 0
      group by b.branch_id
    )
    select br.id::text, br.name,
      coalesce(pk.lists, 0)::int as lists, coalesce(pk.lines, 0)::int as lines,
      coalesce(pk.exact, 0)::int as exact, coalesce(pk.ordered, 0)::text as ordered,
      coalesce(pk.picked, 0)::text as picked, coalesce(pa.done, 0)::int as putaways,
      pa.minutes::text as minutes, coalesce(sp.capacity, 0)::text as capacity,
      coalesce(sp.used, 0)::text as used
    from branches br
      left join picks pk on pk.branch_id = br.id
      left join putaways pa on pa.branch_id = br.id
      left join space sp on sp.branch_id = br.id
    where ${inBranches(sql`br.id`, input.branchIds)}
      and (pk.branch_id is not null or pa.branch_id is not null or sp.branch_id is not null)
    order by br.name`,
  );
}

/** Per staff member who sold or kept a shift: time on shift, sales, items, voids, attendance. */
export async function staffFacts(
  database: DbOrTx,
  input: Period & { readonly userId: string | undefined },
): Promise<SqlRow[]> {
  const period = (column: SQL) => sql`${column} between ${input.from}::date and ${input.to}::date`;
  const user = (column: SQL) => optionalId(column, input.userId);
  return rowsOf(
    database,
    sql`
    with shift_time as (
      select sh.cashier_id as user_id, count(*) as shifts,
        round(sum(extract(epoch from (coalesce(sh.closed_at, now()) - sh.opened_at)) / 60)) as minutes
      from shifts sh
      where ${period(sql`sh.business_date`)} and ${inBranches(sql`sh.branch_id`, input.branchIds)}
        ${user(sql`sh.cashier_id`)}
      group by sh.cashier_id
    ),
    bills as (
      select s.cashier_id as user_id, count(*) filter (where s.status = 'completed') as bills,
        count(*) filter (where s.status = 'voided') as voids,
        coalesce(sum(s.net_paisa) filter (where s.status = 'completed'), 0) as net
      from sales s
      where ${period(sql`s.business_date`)} and ${inBranches(sql`s.branch_id`, input.branchIds)}
        ${user(sql`s.cashier_id`)}
      group by s.cashier_id
    ),
    items as (
      select s.cashier_id as user_id, sum(i.qty_milli) as qty
      from sale_items i join sales s on s.id = i.sale_id and s.sold_at = i.sold_at
      where s.status = 'completed' and ${period(sql`s.business_date`)}
        and ${inBranches(sql`s.branch_id`, input.branchIds)} ${user(sql`s.cashier_id`)}
      group by s.cashier_id
    ),
    refunds as (
      select r.created_by as user_id, sum(r.amount_paisa - r.vat_paisa) as amount
      from sale_returns r
      where ${period(sql`r.business_date`)} and ${inBranches(sql`r.branch_id`, input.branchIds)}
        ${user(sql`r.created_by`)}
      group by r.created_by
    ),
    people as (select user_id from shift_time union select user_id from bills)
    select u.id::text, u.name, e.id::text as employee_id, e.code as employee_code,
      coalesce(st.shifts, 0)::int as shifts, coalesce(st.minutes, 0)::text as minutes,
      coalesce(b.bills, 0)::int as bills, coalesce(b.voids, 0)::int as voids,
      (coalesce(b.net, 0) - coalesce(rf.amount, 0))::text as sales, coalesce(it.qty, 0)::text as items,
      (select count(*) from attendance a where a.employee_id = e.id and a.status = 'present'
        and ${period(sql`a.work_date`)} and ${inBranches(sql`a.branch_id`, input.branchIds)})::int as present,
      (select count(*) from attendance a where a.employee_id = e.id and a.status = 'late'
        and ${period(sql`a.work_date`)} and ${inBranches(sql`a.branch_id`, input.branchIds)})::int as late,
      (select count(*) from attendance a where a.employee_id = e.id and a.status = 'absent'
        and ${period(sql`a.work_date`)} and ${inBranches(sql`a.branch_id`, input.branchIds)})::int as absent,
      (select count(*) from attendance a where a.employee_id = e.id and a.status = 'on_leave'
        and ${period(sql`a.work_date`)} and ${inBranches(sql`a.branch_id`, input.branchIds)})::int as on_leave
    from people p
      join users u on u.id = p.user_id
      left join employees e on e.user_id = u.id
      left join shift_time st on st.user_id = u.id
      left join bills b on b.user_id = u.id
      left join items it on it.user_id = u.id
      left join refunds rf on rf.user_id = u.id`,
  );
}
