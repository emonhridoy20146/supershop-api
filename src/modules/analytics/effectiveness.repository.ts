/**
 * Promotion and campaign effectiveness facts (MKT-09, task 7.14 part 2b, D-179), read from posted
 * sales within the caller's branches. Sums come back as text.
 */
import { PROMOTION_BASELINE_DAYS } from "@supershop/shared";
import { sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { inBranches, rowsOf, type SqlRow } from "../reports/report-kit";

type Branches = readonly string[] | "all";

const dhakaDate = (column: SQL) => sql`(${column} at time zone 'Asia/Dhaka')::date`;
/** A line's kept quantity, net and cost (returns taken out, VAT left out). */
const KEPT_QTY = sql`(i.qty_milli - i.returned_milli)`;
const KEPT_NET = sql`case when i.qty_milli = 0 then 0
  else round(i.net_paisa::numeric * (i.qty_milli - i.returned_milli) / i.qty_milli) end`;
const KEPT_COST = sql`round(i.unit_cost_paisa::numeric * (i.qty_milli - i.returned_milli) / 1000)`;

/** Per promotion used or priced in the period: uses, discount, promoted lines, before and during. */
export async function promotionFacts(
  database: DbOrTx,
  input: {
    readonly from: string;
    readonly to: string;
    readonly today: string;
    readonly branchIds: Branches;
    readonly promotionId: string | undefined;
    /** SUP-12 (D-211): only these promotions (the supplier portal's own). */
    readonly promotionIds?: readonly string[];
  },
): Promise<SqlRow[]> {
  const branches = inBranches(sql`s.branch_id`, input.branchIds);
  const period = sql`s.business_date between ${input.from}::date and ${input.to}::date`;
  const only = input.promotionIds;
  const promotion = (column: SQL) =>
    sql`${input.promotionId ? sql`and ${column} = ${input.promotionId}::uuid` : sql``}
      ${
        only
          ? sql`and ${column} in (${
              only.length === 0
                ? sql`null`
                : sql.join(
                    only.map((id) => sql`${id}::uuid`),
                    sql`, `,
                  )
            })`
          : sql``
      }`;
  return rowsOf(
    database,
    sql`
    with used as (
      select sp.promotion_id, count(*) as bills, count(distinct sp.customer_id) as customers,
        sum(sp.discount_paisa) as discount, sum(sp.funded_paisa) as funded,
        count(sp.coupon_id) as redeemed
      from sale_promotions sp join sales s on s.id = sp.sale_id and s.sold_at = sp.sale_sold_at
      where sp.is_counted and s.status = 'completed' and ${period} and ${branches}
        ${promotion(sql`sp.promotion_id`)}
      group by sp.promotion_id
    ),
    priced as (
      select i.promotion_id, sum(${KEPT_QTY}) as qty, sum(${KEPT_NET}) as net, sum(${KEPT_COST}) as cost
      from sale_items i join sales s on s.id = i.sale_id and s.sold_at = i.sold_at
      where i.promotion_id is not null and s.status = 'completed' and ${period} and ${branches}
        ${promotion(sql`i.promotion_id`)}
      group by i.promotion_id
    ),
    products as (
      select distinct i.promotion_id, i.variant_id
      from sale_items i join sales s on s.id = i.sale_id and s.sold_at = i.sold_at
      where i.promotion_id is not null and s.status = 'completed' and ${period} and ${branches}
        ${promotion(sql`i.promotion_id`)}
    ),
    spans as (
      select p.id, p.name, p.type, ${dhakaDate(sql`p.starts_at`)} as start_day,
        greatest(${input.from}::date, ${dhakaDate(sql`p.starts_at`)}) as w_from,
        least(${input.to}::date, ${input.today}::date,
          coalesce(${dhakaDate(sql`p.ends_at`)}, ${input.to}::date)) as w_to
      from promotions p
      where p.id in (select promotion_id from used union select promotion_id from priced)
    ),
    product_sales as (
      select pr.promotion_id,
        sum(${KEPT_QTY}) filter (where s.business_date between sp.w_from and sp.w_to) as during_qty,
        sum(${KEPT_NET} - ${KEPT_COST}) filter (where s.business_date between sp.w_from and sp.w_to)
          as during_margin,
        sum(${KEPT_QTY}) filter (where s.business_date < sp.start_day) as before_qty,
        sum(${KEPT_NET} - ${KEPT_COST}) filter (where s.business_date < sp.start_day) as before_margin
      from products pr
        join spans sp on sp.id = pr.promotion_id
        join sale_items i on i.variant_id = pr.variant_id
        join sales s on s.id = i.sale_id and s.sold_at = i.sold_at
      where s.status = 'completed' and ${branches}
        and s.business_date between sp.start_day - ${PROMOTION_BASELINE_DAYS}::int and sp.w_to
      group by pr.promotion_id
    )
    select sp.id::text, sp.name, sp.type::text, sp.w_from::text as w_from, sp.w_to::text as w_to,
      greatest(sp.w_to - sp.w_from + 1, 0)::int as days,
      coalesce(u.bills, 0)::int as bills, coalesce(u.customers, 0)::int as customers,
      coalesce(u.discount, 0)::text as discount, coalesce(u.funded, 0)::text as funded,
      coalesce(u.redeemed, 0)::int as redeemed,
      coalesce(pc.qty, 0)::text as qty, coalesce(pc.net, 0)::text as net, coalesce(pc.cost, 0)::text as cost,
      coalesce(ps.during_qty, 0)::text as during_qty, coalesce(ps.during_margin, 0)::text as during_margin,
      coalesce(ps.before_qty, 0)::text as before_qty, coalesce(ps.before_margin, 0)::text as before_margin,
      (select count(*) from coupons c where c.promotion_id = sp.id)::int as issued
    from spans sp
      left join used u on u.promotion_id = sp.id
      left join priced pc on pc.promotion_id = sp.id
      left join product_sales ps on ps.promotion_id = sp.id
    order by coalesce(u.discount, 0) desc, sp.name`,
  );
}

/**
 * Per campaign launched in the period: messages, cost, coupons and their use, and what recipients
 * bought within the window after their message (in the caller's branches).
 */
export async function campaignFacts(
  database: DbOrTx,
  input: {
    readonly from: string;
    readonly to: string;
    readonly windowDays: number;
    readonly branchIds: Branches;
  },
): Promise<SqlRow[]> {
  const window = sql`make_interval(days => ${input.windowDays}::int)`;
  return rowsOf(
    database,
    sql`
    with launched as (
      select c.id, c.name, c.channel, c.launched_at from campaigns c
      where c.launched_at is not null
        and ${dhakaDate(sql`c.launched_at`)} between ${input.from}::date and ${input.to}::date
    ),
    messages as (
      select m.campaign_id, count(*) filter (where m.status = 'sent') as sent,
        count(*) filter (where m.status = 'failed') as failed,
        coalesce(sum(m.cost_paisa), 0) as cost, count(m.coupon_id) as issued
      from campaign_messages m join launched l on l.id = m.campaign_id
      group by m.campaign_id
    ),
    redeemed as (
      select m.campaign_id, count(*) as redeemed, coalesce(sum(sp.discount_paisa), 0) as discount
      from campaign_messages m
        join launched l on l.id = m.campaign_id
        join sale_promotions sp on sp.coupon_id = m.coupon_id and sp.is_counted
        join sales s on s.id = sp.sale_id and s.sold_at = sp.sale_sold_at
      where ${inBranches(sql`s.branch_id`, input.branchIds)}
      group by m.campaign_id
    ),
    responses as (
      select m.campaign_id, count(distinct m.customer_id) as responders,
        coalesce(sum(s.net_paisa + s.vat_paisa - coalesce((select sum(r.amount_paisa)
          from sale_returns r where r.original_sale_id = s.id), 0)), 0) as revenue
      from campaign_messages m
        join launched l on l.id = m.campaign_id
        join sales s on s.customer_id = m.customer_id and s.status = 'completed'
          and s.sold_at >= m.sent_at and s.sold_at < m.sent_at + ${window}
      where m.status = 'sent' and m.sent_at is not null and ${inBranches(sql`s.branch_id`, input.branchIds)}
      group by m.campaign_id
    )
    select l.id::text, l.name, l.channel::text, l.launched_at,
      coalesce(ms.sent, 0)::int as sent, coalesce(ms.failed, 0)::int as failed,
      coalesce(ms.cost, 0)::text as cost, coalesce(ms.issued, 0)::int as issued,
      coalesce(rd.redeemed, 0)::int as redeemed, coalesce(rd.discount, 0)::text as discount,
      coalesce(rs.responders, 0)::int as responders, coalesce(rs.revenue, 0)::text as revenue
    from launched l
      left join messages ms on ms.campaign_id = l.id
      left join redeemed rd on rd.campaign_id = l.id
      left join responses rs on rs.campaign_id = l.id
    order by l.launched_at desc, l.name`,
  );
}
