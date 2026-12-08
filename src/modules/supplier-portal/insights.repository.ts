/**
 * Supplier-portal insights (7.E13, D-211). `ownVariants` runs inside `asSupplier()` (RLS decides
 * which products are the supplier's); the sums then run as the application over exactly those
 * variants or promotions, since sales, returns and promotions carry other suppliers' data and
 * are never opened to the portal role. Only quantities and the supplier's own funding come back.
 */
import { sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { rowsOf, type SqlRow } from "../reports/report-kit";

/** `array[…]::uuid[]` of the ids (an empty list matches nothing). */
function uuidArray(ids: readonly string[]): SQL {
  if (ids.length === 0) return sql`array[]::uuid[]`;
  return sql`array[${sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )}]::uuid[]`;
}

const optionalId = (column: SQL, id: string | undefined) =>
  id ? sql`and ${column} = ${id}::uuid` : sql``;

/** Under RLS: every variant the supplier is linked to (active or not: past sales still count). */
export function ownVariants(tx: Tx, supplierId: string): Promise<SqlRow[]> {
  return rowsOf(
    tx,
    sql`
    select distinct on (v.id) v.id::text, v.sku, v.name, p.name as product_name,
      u.code as unit_code, sp.supplier_sku
    from supplier_products sp
      join variants v on v.id = sp.variant_id
      join products p on p.id = v.product_id
      join units u on u.id = p.base_unit_id
    where sp.supplier_id = ${supplierId}
    order by v.id, sp.is_active desc`,
  );
}

export function branchRefs(database: DbOrTx, ids: readonly string[]): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`select id::text, code, name from branches where id = any(${uuidArray(ids)})`,
  );
}

interface SellThroughInput {
  readonly variantIds: readonly string[];
  readonly from: string;
  readonly to: string;
  readonly branchId: string | undefined;
}

/** SUP-11: per day and branch, what completed sales sold and what customers returned. */
export function sellThroughDays(database: DbOrTx, input: SellThroughInput): Promise<SqlRow[]> {
  const variants = uuidArray(input.variantIds);
  const period = (column: SQL) => sql`${column} between ${input.from}::date and ${input.to}::date`;
  return rowsOf(
    database,
    sql`
    with sold as (
      select s.business_date as day, s.branch_id, i.variant_id, sum(i.qty_milli) as qty
      from sale_items i join sales s on s.id = i.sale_id and s.sold_at = i.sold_at
      where i.variant_id = any(${variants}) and s.status = 'completed' and ${period(sql`s.business_date`)}
        ${optionalId(sql`s.branch_id`, input.branchId)}
      group by 1, 2, 3
    ),
    returned as (
      select r.business_date as day, r.branch_id, ri.variant_id, sum(ri.qty_milli) as qty
      from sale_return_items ri join sale_returns r on r.id = ri.sale_return_id
      where ri.variant_id = any(${variants}) and ${period(sql`r.business_date`)}
        ${optionalId(sql`r.branch_id`, input.branchId)}
      group by 1, 2, 3
    )
    select coalesce(s.day, r.day)::text as day, coalesce(s.branch_id, r.branch_id)::text as branch_id,
      coalesce(s.variant_id, r.variant_id)::text as variant_id,
      coalesce(s.qty, 0)::text as sold, coalesce(r.qty, 0)::text as returned
    from sold s
      full join returned r on r.day = s.day and r.branch_id = s.branch_id and r.variant_id = s.variant_id`,
  );
}

/** Stock on hand now per branch and variant (all locations and batches). */
export function stockNow(
  database: DbOrTx,
  variantIds: readonly string[],
  branchId: string | undefined,
): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`
    select l.branch_id::text, l.variant_id::text, sum(l.qty_milli)::text as qty
    from stock_levels l
    where l.variant_id = any(${uuidArray(variantIds)}) ${optionalId(sql`l.branch_id`, branchId)}
    group by 1, 2`,
  );
}

/** SUP-11: batches on hand that expire on or before `through` (already expired included). */
export function nearExpiry(
  database: DbOrTx,
  input: {
    readonly variantIds: readonly string[];
    readonly through: string;
    readonly branchId: string | undefined;
  },
): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`
    select l.branch_id::text, l.variant_id::text, b.batch_no, b.expiry_date::text as expiry_date,
      sum(l.qty_milli)::text as qty
    from stock_levels l join stock_batches b on b.id = l.batch_id
    where l.variant_id = any(${uuidArray(input.variantIds)}) and b.expiry_date is not null
      and b.expiry_date <= ${input.through}::date ${optionalId(sql`l.branch_id`, input.branchId)}
    group by l.branch_id, l.variant_id, b.id, b.batch_no, b.expiry_date
    having sum(l.qty_milli) > 0
    order by b.expiry_date, l.branch_id, l.variant_id`,
  );
}

/**
 * SUP-12: promotions the supplier funds, and those whose funding was billed to it (a brand's
 * promotion billed to its distributor), running at some point in the period.
 */
export function fundedPromotions(
  database: DbOrTx,
  input: { readonly supplierId: string; readonly from: string; readonly to: string },
): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`
    select p.id::text, p.name, p.type::text, p.funding_source::text as funding_source,
      p.funder_share_bp, p.starts_at, p.ends_at, p.is_active,
      p.funder_campaign_cap_paisa::text as campaign_cap, p.funder_per_customer_cap_paisa::text as customer_cap,
      (p.starts_at at time zone 'Asia/Dhaka')::date::text as start_day,
      (p.ends_at at time zone 'Asia/Dhaka')::date::text as end_day
    from promotions p
    where ((p.funding_source = 'supplier' and p.funder_id = ${input.supplierId}::uuid)
        or p.id in (select l.promotion_id from funder_claim_lines l
          join funder_claims c on c.id = l.claim_id where c.supplier_id = ${input.supplierId}::uuid))
      and (p.starts_at at time zone 'Asia/Dhaka')::date <= ${input.to}::date
      and (p.ends_at is null or (p.ends_at at time zone 'Asia/Dhaka')::date >= ${input.from}::date)
    order by p.starts_at desc, p.name`,
  );
}

/** SUP-12: per promotion, funding given back on returns in the period and since it began. */
export function fundingToDate(
  database: DbOrTx,
  input: {
    readonly supplierId: string;
    readonly promotionIds: readonly string[];
    readonly from: string;
    readonly to: string;
  },
): Promise<SqlRow[]> {
  const ids = uuidArray(input.promotionIds);
  return rowsOf(
    database,
    sql`
    with funded as (
      select sp.promotion_id, sum(sp.funded_paisa) as funded
      from sale_promotions sp join sales s on s.id = sp.sale_id and s.sold_at = sp.sale_sold_at
      where sp.promotion_id = any(${ids}) and sp.is_counted and s.status = 'completed'
      group by 1
    ),
    given_back as (
      select rp.promotion_id, sum(rp.funded_paisa) as total,
        sum(rp.funded_paisa) filter (where r.business_date between ${input.from}::date and ${input.to}::date)
          as in_period
      from sale_return_promotions rp join sale_returns r on r.id = rp.sale_return_id
      where rp.promotion_id = any(${ids})
      group by 1
    ),
    claimed as (
      select l.promotion_id, sum(l.amount_paisa) as claimed
      from funder_claim_lines l join funder_claims c on c.id = l.claim_id
      where l.promotion_id = any(${ids}) and c.supplier_id = ${input.supplierId}::uuid
      group by 1
    )
    select p.id::text, coalesce(f.funded, 0)::text as funded,
      coalesce(g.total, 0)::text as given_back, coalesce(g.in_period, 0)::text as given_back_period,
      coalesce(c.claimed, 0)::text as claimed
    from unnest(${ids}) as p(id)
      left join funded f on f.promotion_id = p.id
      left join given_back g on g.promotion_id = p.id
      left join claimed c on c.promotion_id = p.id`,
  );
}

const claimColumns = sql`
  c.id::text, c.number, c.source::text, c.period_from::text, c.period_to::text,
  c.claimed_paisa::text, c.received_paisa::text, c.written_off_paisa::text, c.status::text,
  c.supplier_claim_id::text, c.created_at, b.id::text as branch_id, b.code as branch_code,
  b.name as branch_name,
  (select count(*) from funder_claim_lines l where l.claim_id = c.id)::int as line_count`;

/** SUP-12: funder claims billed to the supplier (bill-back), newest first. */
export async function funderClaims(
  database: DbOrTx,
  input: {
    readonly supplierId: string;
    readonly from: string | undefined;
    readonly to: string | undefined;
    readonly limit: number;
    readonly offset: number;
  },
): Promise<{ rows: SqlRow[]; total: number }> {
  const where = sql`c.supplier_id = ${input.supplierId}::uuid
    ${input.from ? sql`and c.period_to >= ${input.from}::date` : sql``}
    ${input.to ? sql`and c.period_from <= ${input.to}::date` : sql``}`;
  const rows = await rowsOf(
    database,
    sql`select ${claimColumns} from funder_claims c join branches b on b.id = c.branch_id
      where ${where} order by c.created_at desc, c.number desc
      limit ${input.limit} offset ${input.offset}`,
  );
  const [count] = await rowsOf(
    database,
    sql`select count(*)::int as total from funder_claims c where ${where}`,
  );
  return { rows, total: Number(count?.total ?? 0) };
}

export async function funderClaim(
  database: DbOrTx,
  supplierId: string,
  id: string,
): Promise<SqlRow | undefined> {
  const [row] = await rowsOf(
    database,
    sql`select ${claimColumns} from funder_claims c join branches b on b.id = c.branch_id
      where c.id = ${id}::uuid and c.supplier_id = ${supplierId}::uuid`,
  );
  return row;
}

export function funderClaimLines(database: DbOrTx, claimId: string): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`
    select l.line_no, l.business_date::text as business_date, l.document_number,
      l.amount_paisa::text as amount, p.id::text as promotion_id, p.name as promotion_name
    from funder_claim_lines l left join promotions p on p.id = l.promotion_id
    where l.claim_id = ${claimId}::uuid
    order by l.line_no`,
  );
}

/** SUP-18: the demand forecast of the variants from `from` to `to`. */
export function forecastRows(
  database: DbOrTx,
  input: {
    readonly variantIds: readonly string[];
    readonly from: string;
    readonly to: string;
    readonly branchId: string | undefined;
  },
): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`
    select f.variant_id::text, f.branch_id::text, f.forecast_date::text as day,
      f.qty_milli::text as qty
    from forecasts f
    where f.variant_id = any(${uuidArray(input.variantIds)})
      and f.forecast_date between ${input.from}::date and ${input.to}::date
      ${optionalId(sql`f.branch_id`, input.branchId)}
    order by f.variant_id, f.branch_id, f.forecast_date`,
  );
}

/**
 * SUP-18: lines of open order proposals that would be ordered from this supplier (the line's
 * supplier, or the proposal's when the line names none), rejected lines left out.
 */
export function orderPlanLines(database: DbOrTx, supplierId: string): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`
    select op.id::text as proposal_id, op.branch_id::text, op.created_at, l.line_no,
      l.variant_id::text, v.sku, v.name, p.name as product_name, u.code as unit_code,
      (select sp.supplier_sku from supplier_products sp
        where sp.supplier_id = ${supplierId}::uuid and sp.variant_id = l.variant_id limit 1) as supplier_sku,
      l.decision::text,
      coalesce(l.final_qty_milli, l.proposed_qty_milli)::text as qty, l.lead_time_days,
      l.pack_factor_milli::text as pack_factor
    from order_proposal_lines l join order_proposals op on op.id = l.proposal_id
      join variants v on v.id = l.variant_id
      join products p on p.id = v.product_id
      join units u on u.id = p.base_unit_id
    where op.status = 'open' and l.decision <> 'rejected'
      and coalesce(l.supplier_id, op.supplier_id) = ${supplierId}::uuid
    order by op.created_at desc, op.id, l.line_no`,
  );
}
