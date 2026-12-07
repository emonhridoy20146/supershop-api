import { sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";

/** Baskets bigger than this (bulk or trade sales) say little about what goes together. */
const MAX_BASKET_PRODUCTS = 60;
/** A pair seen in fewer sales is chance. */
const MIN_PAIR_SALES = 2;
/** Related products kept per product. */
const KEEP_PER_PRODUCT = 20;
/** Lift is stored in basis points, capped so a rare pair cannot overflow the column. */
const MAX_LIFT_BP = 100_000_000;
const BP = 10_000;

/**
 * Rebuilds the product affinities from completed sales since `since` (all channels and branches):
 * for each product, the products most often in the same basket, with confidence and lift.
 */
export async function rebuildAffinities(tx: Tx, since: Date, now: Date): Promise<number> {
  await tx.execute(sql`delete from product_affinities`);
  const result = await tx.execute(sql`
    with baskets as (
      select distinct i.sale_id, v.product_id
      from sales s
      join sale_items i on i.sale_id = s.id and i.sold_at = s.sold_at
      join variants v on v.id = i.variant_id
      where s.sold_at >= ${since} and s.status = 'completed'
    ),
    total as (select count(distinct sale_id)::bigint as n from baskets),
    counts as (select product_id, count(*)::bigint as c from baskets group by product_id),
    kept as (
      select b.* from baskets b
      join (select sale_id from baskets group by sale_id
            having count(*) between 2 and ${MAX_BASKET_PRODUCTS}) k using (sale_id)
    ),
    pairs as (
      select a.product_id, r.product_id as related, count(*)::bigint as pc
      from kept a join kept r on r.sale_id = a.sale_id and r.product_id <> a.product_id
      group by 1, 2 having count(*) >= ${MIN_PAIR_SALES}
    ),
    ranked as (
      select p.product_id, p.related, p.pc,
        (p.pc * ${BP} / ca.c)::int as confidence_bp,
        least(p.pc * ${BP} * t.n / (ca.c * cr.c), ${MAX_LIFT_BP})::int as lift_bp,
        row_number() over (
          partition by p.product_id
          order by p.pc * ${BP} / ca.c desc, p.pc * ${BP} * t.n / (ca.c * cr.c) desc, p.related
        ) as rn
      from pairs p
      join counts ca on ca.product_id = p.product_id
      join counts cr on cr.product_id = p.related
      cross join total t
    )
    insert into product_affinities
      (product_id, related_product_id, pair_count, confidence_bp, lift_bp, computed_at)
    select product_id, related, pc::int, confidence_bp, lift_bp, ${now}
    from ranked where rn <= ${KEEP_PER_PRODUCT}`);
  return result.rowCount ?? 0;
}

/** "Frequently bought together": the related products, strongest first. */
export async function relatedTo(database: DbOrTx, productIds: readonly string[], limit: number) {
  if (productIds.length === 0) return [];
  const ids = sql.join(
    productIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const result = await database.execute<{ product_id: string }>(sql`
    select related_product_id as product_id
    from product_affinities
    where product_id in (${ids}) and related_product_id not in (${ids})
    group by related_product_id
    order by sum(confidence_bp) desc, max(lift_bp) desc, related_product_id
    limit ${limit}`);
  return result.rows.map((row) => row.product_id);
}

/** The branch's best sellers (number of sales) since `since`. */
export async function popularAt(database: DbOrTx, branchId: string, since: Date, limit: number) {
  const result = await database.execute<{ product_id: string }>(sql`
    select v.product_id
    from sales s
    join sale_items i on i.sale_id = s.id and i.sold_at = s.sold_at
    join variants v on v.id = i.variant_id
    where s.branch_id = ${branchId} and s.sold_at >= ${since} and s.status = 'completed'
    group by v.product_id
    order by count(distinct s.id) desc, v.product_id
    limit ${limit}`);
  return result.rows.map((row) => row.product_id);
}

/** What the customer buys most often (any branch, any channel) since `since`. */
export async function boughtBy(database: DbOrTx, customerId: string, since: Date, limit: number) {
  const result = await database.execute<{ product_id: string }>(sql`
    select v.product_id
    from sales s
    join sale_items i on i.sale_id = s.id and i.sold_at = s.sold_at
    join variants v on v.id = i.variant_id
    where s.customer_id = ${customerId} and s.sold_at >= ${since} and s.status = 'completed'
    group by v.product_id
    order by count(distinct s.id) desc, max(s.sold_at) desc, v.product_id
    limit ${limit}`);
  return result.rows.map((row) => row.product_id);
}
