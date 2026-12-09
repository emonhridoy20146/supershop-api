/**
 * Queries behind the business insights (BIZ-06, 07, 09; MKT-11; D-176). They read the posted
 * documents directly, so they never wait for the reporting store. Every query is limited to the
 * caller's branches. Money and quantities stay integers: sums come back as text.
 */
import type { LossSubject } from "@supershop/shared";
import { sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { inBranches, num, rowsOf, soldWithin, type SqlRow } from "../reports/report-kit";
import { phoneCondition } from "../customers/customers.repository";
import { openPhoneIn } from "../customers/sealed";

type Branches = readonly string[] | "all";

const VARIANT_LABEL = sql`p.name || case when v.name = 'Standard' then '' else ' — ' || v.name end`;
const DHAKA_DATE = (column: SQL) => sql`(${column} at time zone 'Asia/Dhaka')::date`;

// Loss prevention (BIZ-06) -----------------------------------------------------------------------

/** The column that names the subject in each source, by what the scores are worked out for. */
const LOSS_SUBJECT_COLUMNS: Readonly<
  Record<LossSubject, Readonly<Record<"sale" | "ret" | "ovr" | "evt" | "shift", SQL>>>
> = {
  cashier: {
    sale: sql`s.cashier_id`,
    ret: sql`r.created_by`,
    ovr: sql`o.requested_by`,
    evt: sql`e.cashier_id`,
    shift: sql`sh.cashier_id`,
  },
  terminal: {
    sale: sql`s.terminal_id`,
    ret: sql`r.terminal_id`,
    ovr: sql`o.terminal_id`,
    evt: sql`e.terminal_id`,
    shift: sql`sh.terminal_id`,
  },
  branch: {
    sale: sql`s.branch_id`,
    ret: sql`r.branch_id`,
    ovr: sql`o.branch_id`,
    evt: sql`e.branch_id`,
    shift: sql`sh.branch_id`,
  },
};

const LOSS_SUBJECT_NAMES: Readonly<Record<LossSubject, SQL>> = {
  cashier: sql`select id, name from users`,
  terminal: sql`select t.id, b.name || ' · ' || t.name as name from terminals t join branches b on b.id = t.branch_id`,
  branch: sql`select id, name from branches`,
};

/** Per subject and key (`bills`, `sales` or an indicator): the summed value, as text. */
export async function lossFacts(
  database: DbOrTx,
  input: {
    readonly by: LossSubject;
    readonly from: string;
    readonly to: string;
    readonly branchIds: Branches;
  },
): Promise<SqlRow[]> {
  const col = LOSS_SUBJECT_COLUMNS[input.by];
  const period = (column: SQL) => sql`${column} between ${input.from}::date and ${input.to}::date`;
  const saleWhere = sql`${period(sql`s.business_date`)} and ${inBranches(sql`s.branch_id`, input.branchIds)}`;
  return rowsOf(
    database,
    sql`
    with facts as (
      select ${col.sale} as subject, 'bills' as key, count(*)::numeric as value
        from sales s where s.status in ('completed', 'voided') and ${saleWhere} group by 1
      union all
      select ${col.sale}, 'sales', coalesce(sum(s.net_paisa), 0)
        from sales s where s.status = 'completed' and ${saleWhere} group by 1
      union all
      select ${col.sale}, 'voids', count(*) from sales s where s.status = 'voided' and ${saleWhere} group by 1
      union all
      select ${col.sale}, case when i.went_negative then 'negativeStock' else 'manualDiscounts' end,
          case when i.went_negative then count(*) else coalesce(sum(i.discount_paisa), 0) end
        from sale_items i join sales s on s.id = i.sale_id and s.sold_at = i.sold_at
        where s.status = 'completed' and ${saleWhere}
          and (i.went_negative or i.discount_kind = 'manual')
        group by 1, i.went_negative
      union all
      select ${col.ret}, 'returns', coalesce(sum(r.amount_paisa), 0)
        from sale_returns r
        where ${period(sql`r.business_date`)} and ${inBranches(sql`r.branch_id`, input.branchIds)}
        group by 1
      union all
      select ${col.ovr}, 'priceOverrides', count(*)
        from overrides o
        where o.type = 'price' and o.used_at is not null and ${period(DHAKA_DATE(sql`o.used_at`))}
          and ${inBranches(sql`o.branch_id`, input.branchIds)}
        group by 1
      union all
      select ${col.evt}, case e.type when 'drawer_opened' then 'noSales'
          when 'bill_cancelled' then 'cancelledBills' else 'removedLines' end, count(*)
        from pos_events e
        where ${period(sql`e.business_date`)} and ${inBranches(sql`e.branch_id`, input.branchIds)}
        group by 1, 2
      union all
      select ${col.shift}, 'cashShort', coalesce(sum(-sh.variance_paisa), 0)
        from shifts sh
        where sh.status = 'closed' and sh.variance_paisa < 0 and ${period(sql`sh.business_date`)}
          and ${inBranches(sql`sh.branch_id`, input.branchIds)}
        group by 1
    )
    select f.subject::text as subject, n.name, f.key, sum(f.value)::text as value
    from facts f left join (${LOSS_SUBJECT_NAMES[input.by]}) n on n.id = f.subject
    where f.subject is not null
    group by f.subject, n.name, f.key`,
  );
}

// Like-for-like and contribution (BIZ-07) --------------------------------------------------------

/** Per branch: net sales less returns and bills in a period, and its first and last trading day. */
export async function branchSales(
  database: DbOrTx,
  input: { readonly from: string; readonly to: string; readonly branchIds: Branches },
): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`
    select b.id, b.name,
      coalesce((select sum(s.net_paisa + s.vat_paisa) from sales s where s.branch_id = b.id
        and s.status = 'completed' and s.business_date between ${input.from}::date and ${input.to}::date), 0)
      - coalesce((select sum(r.amount_paisa) from sale_returns r where r.branch_id = b.id
        and r.business_date between ${input.from}::date and ${input.to}::date), 0) as sales,
      (select count(*) from sales s where s.branch_id = b.id and s.status = 'completed'
        and s.business_date between ${input.from}::date and ${input.to}::date)::int as bills,
      (select min(s.business_date) from sales s where s.branch_id = b.id and s.status = 'completed')::text
        as first_day
    from branches b
    where ${inBranches(sql`b.id`, input.branchIds)}
    order by b.name`,
  );
}

/** Sales and margin per department (top-level category) or per category. */
export async function categorySales(
  database: DbOrTx,
  input: {
    readonly from: string;
    readonly to: string;
    readonly branchIds: Branches;
    readonly level: "department" | "category";
  },
): Promise<SqlRow[]> {
  const group = input.level === "department" ? sql`r.root_id` : sql`l.category_id`;
  return rowsOf(
    database,
    sql`
    with recursive chain as (
      select id as start_id, id, parent_id from categories
      union all
      select chain.start_id, c.id, c.parent_id from chain join categories c on c.id = chain.parent_id
    ),
    roots as (select start_id, id as root_id from chain where parent_id is null),
    lines as (
      select p.category_id,
        sum(i.qty_milli - i.returned_milli) as qty,
        sum(case when i.qty_milli = 0 then 0
          else round(i.net_paisa::numeric * (i.qty_milli - i.returned_milli) / i.qty_milli) end) as sales,
        sum(round(i.unit_cost_paisa::numeric * (i.qty_milli - i.returned_milli) / 1000)) as cost
      from sale_items i
      join sales s on s.id = i.sale_id and s.sold_at = i.sold_at
      join variants v on v.id = i.variant_id join products p on p.id = v.product_id
      where s.status = 'completed' and s.business_date between ${input.from}::date and ${input.to}::date
        and ${soldWithin(sql`s.sold_at`, input.from, input.to)}
        and ${soldWithin(sql`i.sold_at`, input.from, input.to)}
        and ${inBranches(sql`s.branch_id`, input.branchIds)}
      group by p.category_id
    ),
    grouped as (
      select ${group} as category_id, sum(l.sales) as sales, sum(l.qty) as qty,
        sum(l.sales - l.cost) as margin
      from lines l left join roots r on r.start_id = l.category_id
      group by 1
    )
    select g.category_id::text as id, coalesce(c.name, 'Uncategorised') as name,
      g.sales::text as sales, g.qty::text as qty, g.margin::text as margin
    from grouped g left join categories c on c.id = g.category_id
    order by g.sales desc`,
  );
}

/** Applied price changes in a window, with daily quantities before and after (BIZ-07). */
export async function priceChangeEffects(
  database: DbOrTx,
  input: {
    readonly since: string;
    readonly today: string;
    readonly window: number;
    readonly branchIds: Branches;
  },
): Promise<SqlRow[]> {
  const branchFilter = inBranches(sql`s.branch_id`, input.branchIds);
  return rowsOf(
    database,
    sql`
    with changes as (
      select distinct on (pc.variant_id) pc.variant_id, pc.branch_id, pc.old_price_paisa,
        pc.new_price_paisa, ${DHAKA_DATE(sql`pc.applied_at`)} as changed_on
      from price_changes pc
      where pc.status = 'applied' and pc.old_price_paisa <> pc.new_price_paisa
        and ${DHAKA_DATE(sql`pc.applied_at`)} between ${input.since}::date and ${input.today}::date
        and (pc.branch_id is null or ${inBranches(sql`pc.branch_id`, input.branchIds)})
      order by pc.variant_id, pc.applied_at desc
    ),
    spans as (
      select c.*, least(${input.window}, (${input.today}::date - c.changed_on))::int as days from changes c
    )
    select sp.variant_id::text as variant_id, v.sku, ${VARIANT_LABEL} as name, sp.changed_on::text,
      sp.old_price_paisa::text as old_price, sp.new_price_paisa::text as new_price, sp.days,
      coalesce((select sum(i.qty_milli) from sale_items i join sales s on s.id = i.sale_id and s.sold_at = i.sold_at
        where i.variant_id = sp.variant_id and s.status = 'completed' and ${branchFilter}
          and (sp.branch_id is null or s.branch_id = sp.branch_id)
          and s.business_date >= sp.changed_on - sp.days and s.business_date < sp.changed_on), 0)::text
        as qty_before,
      coalesce((select sum(i.qty_milli) from sale_items i join sales s on s.id = i.sale_id and s.sold_at = i.sold_at
        where i.variant_id = sp.variant_id and s.status = 'completed' and ${branchFilter}
          and (sp.branch_id is null or s.branch_id = sp.branch_id)
          and s.business_date >= sp.changed_on and s.business_date < sp.changed_on + sp.days), 0)::text
        as qty_after
    from spans sp join variants v on v.id = sp.variant_id join products p on p.id = v.product_id
    order by sp.changed_on desc, v.sku`,
  );
}

// Customers (BIZ-09, MKT-11) ---------------------------------------------------------------------

/** Completed sales of known customers, net of what they returned, one row per sale. */
function customerSales(branchIds: Branches): SQL {
  return sql`
    select s.customer_id, s.business_date, s.branch_id, s.channel,
      s.net_paisa + s.vat_paisa - coalesce((select sum(r.amount_paisa) from sale_returns r
        where r.original_sale_id = s.id), 0) as value
    from sales s
    where s.status = 'completed' and s.customer_id is not null and ${inBranches(sql`s.branch_id`, branchIds)}`;
}

/** Customers by first-purchase month, with how many bought and what they spent each month since. */
export async function cohortActivity(
  database: DbOrTx,
  input: { readonly since: string; readonly branchIds: Branches },
): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`
    with bought as (${customerSales(input.branchIds)}),
    firsts as (
      select customer_id, date_trunc('month', min(business_date))::date as cohort
      from bought group by customer_id
    )
    select to_char(f.cohort, 'YYYY-MM') as cohort,
      ((extract(year from b.business_date) - extract(year from f.cohort)) * 12
        + extract(month from b.business_date) - extract(month from f.cohort))::int as month_offset,
      count(distinct b.customer_id)::int as active, sum(b.value)::text as sales,
      (select count(*) from firsts f2 where f2.cohort = f.cohort)::int as customers
    from firsts f join bought b on b.customer_id = f.customer_id
    where f.cohort >= ${input.since}::date
    group by f.cohort, month_offset
    order by f.cohort, month_offset`,
  );
}

/** BIZ-09 churn rule (D-176): gaps in tenths of the customer's usual gap between purchases. */
const CHURN = {
  lostDays: 365,
  highTenths: 30,
  mediumTenths: 15,
  /** A usual gap is never taken as shorter than a week (daily shoppers miss a day or two). */
  minGapDays: 7,
  /** One purchase only: measured against a month. */
  defaultGapDays: 30,
  yearDays: 365,
} as const;

const CHURN_SORT: Readonly<Record<string, SQL>> = {
  risk: sql`risk_rank`,
  value: sql`lifetime`,
  lastPurchase: sql`last_day`,
};

/**
 * Every customer who bought within the caller's branches, with the purchase pattern the risk is
 * read from. The risk itself (gap over usual gap) is worked out in SQL so it can be filtered.
 */
export async function churnRows(
  database: DbOrTx,
  input: {
    readonly today: string;
    readonly branchIds: Branches;
    readonly risk: string | undefined;
    readonly q: string | undefined;
    /** The text typed, for the customer's sealed number (CUS-12). */
    readonly qText?: string | undefined;
    readonly customerId: string | undefined;
    readonly sort: string;
    readonly desc: boolean;
    readonly limit: number;
    readonly offset: number;
  },
): Promise<{ rows: SqlRow[]; total: number }> {
  const order = CHURN_SORT[input.sort] ?? sql`lifetime`;
  const byPhone = input.qText
    ? await phoneCondition(database, input.qText, { hash: sql`c.phone_hash`, id: sql`c.id` })
    : null;
  const filters = [
    ...(input.risk ? [sql`risk = ${input.risk}`] : []),
    ...(input.q
      ? [
          sql`(c.name ilike ${input.q}${byPhone ? sql` or ${byPhone}` : sql``} or c.code ilike ${input.q})`,
        ]
      : []),
    ...(input.customerId ? [sql`c.id = ${input.customerId}::uuid`] : []),
  ];
  const where = filters.length > 0 ? sql`where ${sql.join(filters, sql` and `)}` : sql``;
  const rows = await rowsOf(
    database,
    sql`
    with bought as (${customerSales(input.branchIds)}),
    pattern as (
      select customer_id, count(distinct business_date)::int as purchases,
        min(business_date) as first_day, max(business_date) as last_day,
        sum(value) as lifetime,
        coalesce(sum(value) filter (where business_date > ${input.today}::date - ${CHURN.yearDays}::int), 0)
          as last_year
      from bought group by customer_id
    ),
    scored as (
      select p.*, (${input.today}::date - p.last_day)::int as since_last,
        case when p.purchases > 1 then round((p.last_day - p.first_day)::numeric / (p.purchases - 1))::int end
          as usual_gap
      from pattern p
    ),
    risked as (
      select sc.*,
        case
          when sc.since_last >= ${CHURN.lostDays}::int then 'lost'
          when sc.since_last * 10 > ${CHURN.highTenths}::int * gap then 'high'
          when sc.since_last * 10 > ${CHURN.mediumTenths}::int * gap then 'medium'
          else 'low' end as risk
      from (select *, coalesce(greatest(usual_gap, ${CHURN.minGapDays}::int), ${CHURN.defaultGapDays}::int) as gap
            from scored) sc
    )
    select c.id::text, c.name, c.phone_enc, r.purchases, r.first_day::text, r.last_day::text, r.since_last,
      r.usual_gap, r.lifetime::text, r.last_year::text, r.risk,
      case r.risk when 'lost' then 3 when 'high' then 2 when 'medium' then 1 else 0 end as risk_rank,
      count(*) over ()::int as total
    from risked r join customers c on c.id = r.customer_id
    ${where}
    order by ${order} ${input.desc ? sql`desc` : sql`asc`}, c.name, c.id
    limit ${input.limit} offset ${input.offset}`,
  );
  return {
    rows: rows.map((row) => openPhoneIn(row, "phone_enc", "phone")),
    total: num(rows[0]?.total),
  };
}

export async function customerExists(database: DbOrTx, customerId: string): Promise<boolean> {
  const rows = await rowsOf(database, sql`select 1 from customers where id = ${customerId}::uuid`);
  return rows.length > 0;
}

/** MKT-11: one customer's visits, basket, channels and preferred branch. */
export async function customerPattern(
  database: DbOrTx,
  input: { readonly customerId: string; readonly today: string; readonly branchIds: Branches },
): Promise<SqlRow | undefined> {
  const rows = await rowsOf(
    database,
    sql`
    with bought as (
      select s.id, s.business_date, s.branch_id, s.channel, s.net_paisa + s.vat_paisa as value,
        (select coalesce(sum(i.qty_milli), 0) from sale_items i
          where i.sale_id = s.id and i.sold_at = s.sold_at) as qty
      from sales s
      where s.status = 'completed' and s.customer_id = ${input.customerId}::uuid
        and ${inBranches(sql`s.branch_id`, input.branchIds)}
    )
    select
      count(distinct business_date) filter (where business_date > ${input.today}::date - 30)::int as d30,
      count(distinct business_date) filter (where business_date > ${input.today}::date - 90)::int as d90,
      count(distinct business_date) filter (where business_date > ${input.today}::date - 365)::int as d365,
      max(business_date)::text as last_day,
      count(*)::int as bills,
      coalesce(sum(value), 0)::text as total_value, coalesce(sum(qty), 0)::text as total_qty,
      (select json_agg(json_build_object('channel', ch.channel, 'bills', ch.bills, 'sales', ch.sales::text)
         order by ch.sales desc)
       from (select channel, count(*)::int as bills, sum(value) as sales from bought group by channel) ch)
        as channels,
      (select json_build_object('id', b.id, 'name', b.name)
       from (select branch_id, count(*) as n, max(business_date) as last from bought
             group by branch_id order by n desc, last desc limit 1) pb join branches b on b.id = pb.branch_id)
        as preferred_branch
    from bought`,
  );
  return rows[0];
}

/** MKT-11: a customer's top categories and products over a window (returns netted). */
export async function customerTopItems(
  database: DbOrTx,
  input: {
    readonly customerId: string;
    readonly since: string;
    readonly branchIds: Branches;
    readonly limit: number;
  },
): Promise<{ categories: SqlRow[]; products: SqlRow[] }> {
  const lines = sql`
    select i.variant_id, p.category_id,
      i.qty_milli - i.returned_milli as qty,
      i.net_paisa + i.vat_paisa
        - case when i.qty_milli = 0 then 0
          else round((i.net_paisa + i.vat_paisa)::numeric * i.returned_milli / i.qty_milli) end as value
    from sale_items i
    join sales s on s.id = i.sale_id and s.sold_at = i.sold_at
    join variants v on v.id = i.variant_id join products p on p.id = v.product_id
    where s.status = 'completed' and s.customer_id = ${input.customerId}::uuid
      and s.business_date >= ${input.since}::date and ${inBranches(sql`s.branch_id`, input.branchIds)}`;
  const categories = await rowsOf(
    database,
    sql`
    select l.category_id::text as id, c.name, sum(l.value)::text as sales
    from (${lines}) l join categories c on c.id = l.category_id
    group by l.category_id, c.name having sum(l.value) > 0
    order by sum(l.value) desc, c.name limit ${input.limit}`,
  );
  const products = await rowsOf(
    database,
    sql`
    select l.variant_id::text as id, v.sku, ${VARIANT_LABEL} as name,
      sum(l.qty)::text as qty, sum(l.value)::text as sales
    from (${lines}) l join variants v on v.id = l.variant_id join products p on p.id = v.product_id
    group by l.variant_id, v.sku, p.name, v.name having sum(l.qty) > 0
    order by sum(l.value) desc, v.sku limit ${input.limit}`,
  );
  return { categories, products };
}
