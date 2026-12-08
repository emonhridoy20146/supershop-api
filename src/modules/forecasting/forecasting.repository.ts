/** Queries of the demand forecast, forecast events, assortment classes and affinity (D-175). */
import { and, asc, eq, gte, inArray, lte, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import {
  forecastEventDates,
  forecastEvents,
  forecasts,
  promotionForecastLifts,
  promotions,
  variantClasses,
} from "../../db/schema";
import { costTimesQty, num, rowsOf } from "../reports/report-kit";

const VARIANT_LABEL = sql`p.name || case when v.name = 'Standard' then '' else ' — ' || v.name end`;
const INSERT_CHUNK = 1000;

/** Writes rows a thousand at a time, one batch after the other. */
async function inChunks<T>(
  rows: readonly T[],
  write: (chunk: readonly T[]) => PromiseLike<unknown>,
): Promise<void> {
  const chunks = Array.from({ length: Math.ceil(rows.length / INSERT_CHUNK) }, (_, index) =>
    rows.slice(index * INSERT_CHUNK, (index + 1) * INSERT_CHUNK),
  );
  await chunks.reduce<Promise<void>>(async (previous, chunk) => {
    await previous;
    await write(chunk);
  }, Promise.resolve());
}

/** Completed sales per product and day at a branch, and whether a promotion priced the day. */
export async function salesHistory(
  database: DbOrTx,
  input: { branchId: string; from: string; to: string },
) {
  const rows = await rowsOf(
    database,
    sql`
    select si.variant_id::text as variant_id, s.business_date::text as day,
      sum(si.qty_milli)::text as qty, bool_or(si.promotion_id is not null) as promo
    from sales s
    join sale_items si on si.sale_id = s.id and si.sold_at = s.sold_at
    where s.branch_id = ${input.branchId}::uuid and s.status = 'completed'
      and s.business_date between ${input.from}::date and ${input.to}::date
    group by si.variant_id, s.business_date`,
  );
  return rows.map((row) => ({
    variantId: String(row.variant_id),
    day: String(row.day),
    qtyMilli: num(row.qty),
    promo: row.promo === true,
  }));
}

/** The category chain (own, parent, grandparent) of each product sold at the branch. */
export async function categoryChains(
  database: DbOrTx,
  input: { branchId: string; from: string; to: string },
): Promise<Map<string, string[]>> {
  const rows = await rowsOf(
    database,
    sql`
    select v.id::text as variant_id, c.id::text as c1, c2.id::text as c2, c3.id::text as c3
    from variants v
    join products p on p.id = v.product_id
    join categories c on c.id = p.category_id
    left join categories c2 on c2.id = c.parent_id
    left join categories c3 on c3.id = c2.parent_id
    where v.id in (
      select si.variant_id from sales s
      join sale_items si on si.sale_id = s.id and si.sold_at = s.sold_at
      where s.branch_id = ${input.branchId}::uuid and s.status = 'completed'
        and s.business_date between ${input.from}::date and ${input.to}::date)`,
  );
  return new Map(
    rows.map((row) => [
      String(row.variant_id),
      [row.c1, row.c2, row.c3].filter((id) => id !== null).map(String),
    ]),
  );
}

export type ForecastEventRow = typeof forecastEvents.$inferSelect;

/** Events (active ones unless asked) overlapping the dates; recurring events always (their dates are worked out). */
export function eventsBetween(
  database: DbOrTx,
  from: string,
  to: string,
  activeOnly = true,
): Promise<ForecastEventRow[]> {
  return database
    .select()
    .from(forecastEvents)
    .where(
      and(
        activeOnly ? eq(forecastEvents.isActive, true) : undefined,
        or(
          sql`${forecastEvents.recurrence} <> 'once'`,
          and(lte(forecastEvents.startsOn, to), gte(forecastEvents.endsOn, from)),
        ),
      ),
    );
}

/**
 * Days a promotion is set to run on each product sold at the branch (PRC-03 scope: branches,
 * targets by variant, product, category up to two levels above, or brand; exclusions win).
 * Coupon-only promotions reach few shoppers and are left out.
 */
export interface PromotionDay {
  /** The highest lift set on a promotion running that day (BIZ-12), if any. */
  readonly setBp: number | null;
  /** A promotion without a set lift runs too: the product's learnt lift applies. */
  readonly learnt: boolean;
}

export async function promotionDays(
  database: DbOrTx,
  input: { branchId: string; historyFrom: string; historyTo: string; from: string; to: string },
): Promise<Map<string, PromotionDay>> {
  const matches = (exclusion: boolean) => sql`exists (
    select 1 from promotion_targets t
    where t.promotion_id = pr.id and t.is_exclusion = ${exclusion}
      and ((t.target_type = 'variant' and t.target_id = v.id)
        or (t.target_type = 'product' and t.target_id = p.id)
        or (t.target_type = 'category' and t.target_id in (c.id, c.parent_id, c2.parent_id))
        or (t.target_type = 'brand' and t.target_id = p.brand_id)))`;
  const rows = await rowsOf(
    database,
    sql`
    select v.id::text as variant_id, d.day::date::text as day,
      max(pfl.uplift_bp) as set_bp, bool_or(pfl.promotion_id is null) as learnt
    from generate_series(${input.from}::date, ${input.to}::date, interval '1 day') d(day)
    join promotions pr on pr.is_active and not pr.coupon_only
      and pr.starts_at < ((d.day::date + 1)::timestamp at time zone 'Asia/Dhaka')
      and (pr.ends_at is null or pr.ends_at > (d.day::date::timestamp at time zone 'Asia/Dhaka'))
      and (not exists (select 1 from promotion_branches pb where pb.promotion_id = pr.id)
        or exists (select 1 from promotion_branches pb
          where pb.promotion_id = pr.id and pb.branch_id = ${input.branchId}::uuid))
    join variants v on v.id in (
      select si.variant_id from sales s
      join sale_items si on si.sale_id = s.id and si.sold_at = s.sold_at
      where s.branch_id = ${input.branchId}::uuid and s.status = 'completed'
        and s.business_date between ${input.historyFrom}::date and ${input.historyTo}::date)
    join products p on p.id = v.product_id
    join categories c on c.id = p.category_id
    left join categories c2 on c2.id = c.parent_id
    left join promotion_forecast_lifts pfl on pfl.promotion_id = pr.id
    where (pr.applies_to_all or ${matches(false)}) and not ${matches(true)}
    group by v.id, d.day`,
  );
  return new Map(
    rows.map((row) => [
      `${String(row.variant_id)}|${String(row.day)}`,
      { setBp: row.set_bp === null ? null : num(row.set_bp), learnt: row.learnt === true },
    ]),
  );
}

export type ForecastInsert = typeof forecasts.$inferInsert;

/** Replaces the branch's forecasts from `from` on; older rows stay for accuracy. */
export async function replaceForecasts(
  tx: DbOrTx,
  input: { branchId: string; from: string; keepFrom: string; rows: readonly ForecastInsert[] },
): Promise<void> {
  await tx
    .delete(forecasts)
    .where(and(eq(forecasts.branchId, input.branchId), gte(forecasts.forecastDate, input.from)));
  await tx
    .delete(forecasts)
    .where(
      and(eq(forecasts.branchId, input.branchId), lte(forecasts.forecastDate, input.keepFrom)),
    );
  await inChunks(input.rows, (chunk) => tx.insert(forecasts).values([...chunk]));
}

export async function activeBranchIds(database: DbOrTx): Promise<string[]> {
  const rows = await rowsOf(database, sql`select id::text as id from branches where is_active`);
  return rows.map((row) => String(row.id));
}

/** Forecast per product per day offset from `from`, for the reorder suggestions. */
export async function forecastSeries(
  database: DbOrTx,
  input: { branchId: string; from: string; days: number },
): Promise<Map<string, number[]>> {
  const rows = await rowsOf(
    database,
    sql`
    select variant_id::text as variant_id,
      (forecast_date - ${input.from}::date) as offset_days, qty_milli::text as qty
    from forecasts
    where branch_id = ${input.branchId}::uuid
      and forecast_date between ${input.from}::date and ${input.from}::date + ${input.days - 1}::int`,
  );
  return rows.reduce((series, row) => {
    const key = String(row.variant_id);
    const days = series.get(key) ?? Array.from({ length: input.days }, () => 0);
    days[num(row.offset_days)] = num(row.qty);
    series.set(key, days);
    return series;
  }, new Map<string, number[]>());
}

/** Forecast rows of a branch: totals over the next days, stock cover and recent accuracy. */
export async function forecastList(
  database: DbOrTx,
  input: {
    branchId: string;
    today: string;
    days: number;
    accuracyFrom: string;
    categoryId: string | undefined;
    q: string | undefined;
    order: SQL;
    limit: number;
    offset: number;
  },
) {
  const category = input.categoryId
    ? sql`and (c.id = ${input.categoryId}::uuid or c.parent_id = ${input.categoryId}::uuid
        or c2.parent_id = ${input.categoryId}::uuid)`
    : sql``;
  const search = input.q ? sql`and (v.sku ilike ${input.q} or p.name ilike ${input.q})` : sql``;
  const yesterday = sql`${input.today}::date - 1`;
  return rowsOf(
    database,
    sql`
    with ahead as (
      select variant_id, sum(qty_milli) as qty, max(base_daily_milli) as base, max(generated_at) as at
      from forecasts
      where branch_id = ${input.branchId}::uuid
        and forecast_date between ${input.today}::date and ${input.today}::date + ${input.days - 1}::int
      group by variant_id
    ),
    actual as (
      select si.variant_id, s.business_date, sum(si.qty_milli) as qty
      from sales s join sale_items si on si.sale_id = s.id and si.sold_at = s.sold_at
      where s.branch_id = ${input.branchId}::uuid and s.status = 'completed'
        and s.business_date between ${input.accuracyFrom}::date and ${yesterday}
      group by si.variant_id, s.business_date
    ),
    accuracy as (
      select f.variant_id, count(*)::int as days,
        sum(abs(f.qty_milli - coalesce(a.qty, 0))) as abs_error,
        sum(f.qty_milli - coalesce(a.qty, 0)) as error,
        sum(coalesce(a.qty, 0)) as actual
      from forecasts f
      left join actual a on a.variant_id = f.variant_id and a.business_date = f.forecast_date
      where f.branch_id = ${input.branchId}::uuid
        and f.forecast_date between ${input.accuracyFrom}::date and ${yesterday}
      group by f.variant_id
    )
    select v.id::text as variant_id, v.sku, ${VARIANT_LABEL} as name,
      c.id::text as category_id, c.name as category_name,
      ah.qty::text as forecast, ah.base::text as base, ah.at as generated_at,
      coalesce(vc.on_hand_milli, 0)::text as on_hand,
      coalesce(acc.days, 0) as accuracy_days, acc.abs_error::text as abs_error,
      acc.error::text as error, acc.actual::text as actual,
      case when coalesce(acc.actual, 0) > 0 then round(acc.abs_error * 10000.0 / acc.actual) end as wape,
      count(*) over () as total_rows
    from ahead ah
    join variants v on v.id = ah.variant_id
    join products p on p.id = v.product_id
    join categories c on c.id = p.category_id
    left join categories c2 on c2.id = c.parent_id
    left join variant_costs vc on vc.variant_id = v.id and vc.branch_id = ${input.branchId}::uuid
    left join accuracy acc on acc.variant_id = v.id
    where true ${category} ${search}
    order by ${input.order}, v.id
    limit ${input.limit} offset ${input.offset}`,
  );
}

export const FORECAST_SORT: Readonly<Record<"name" | "forecast" | "accuracy", SQL>> = {
  name: sql`name`,
  forecast: sql`ah.qty`,
  accuracy: sql`wape`,
};

/** One product at one branch: its forecast days and recent history. */
export async function forecastDays(
  database: DbOrTx,
  input: { branchId: string; variantId: string; from: string; to: string },
) {
  return database
    .select()
    .from(forecasts)
    .where(
      and(
        eq(forecasts.branchId, input.branchId),
        eq(forecasts.variantId, input.variantId),
        gte(forecasts.forecastDate, input.from),
        lte(forecasts.forecastDate, input.to),
      ),
    )
    .orderBy(asc(forecasts.forecastDate));
}

export async function actualDays(
  database: DbOrTx,
  input: { branchId: string; variantId: string; from: string; to: string },
): Promise<Map<string, number>> {
  const rows = await rowsOf(
    database,
    sql`
    select s.business_date::text as day, sum(si.qty_milli)::text as qty
    from sales s join sale_items si on si.sale_id = s.id and si.sold_at = s.sold_at
    where s.branch_id = ${input.branchId}::uuid and s.status = 'completed'
      and si.variant_id = ${input.variantId}::uuid
      and s.business_date between ${input.from}::date and ${input.to}::date
    group by s.business_date`,
  );
  return new Map(rows.map((row) => [String(row.day), num(row.qty)]));
}

export async function variantRef(database: DbOrTx, variantId: string) {
  const [row] = await rowsOf(
    database,
    sql`select v.id::text as id, v.sku, ${VARIANT_LABEL} as name
      from variants v join products p on p.id = v.product_id where v.id = ${variantId}::uuid`,
  );
  return row ? { id: String(row.id), sku: String(row.sku), name: String(row.name) } : null;
}

// Events -----------------------------------------------------------------------------------------

export async function listEvents(
  database: DbOrTx,
  filter: {
    kind: string | undefined;
    from: string | undefined;
    to: string | undefined;
    active: boolean | undefined;
    q: string | undefined;
    order: SQL;
    limit: number;
    offset: number;
  },
) {
  const where = and(
    filter.kind ? sql`${forecastEvents.kind} = ${filter.kind}` : undefined,
    filter.from
      ? or(sql`${forecastEvents.endsOn} is null`, gte(forecastEvents.endsOn, filter.from))
      : undefined,
    filter.to
      ? or(sql`${forecastEvents.startsOn} is null`, lte(forecastEvents.startsOn, filter.to))
      : undefined,
    filter.active === undefined ? undefined : eq(forecastEvents.isActive, filter.active),
    filter.q ? sql`${forecastEvents.name} ilike ${filter.q}` : undefined,
  );
  const rows = await database
    .select()
    .from(forecastEvents)
    .where(where)
    .orderBy(filter.order, asc(forecastEvents.id))
    .limit(filter.limit)
    .offset(filter.offset);
  return { rows, total: await database.$count(forecastEvents, where) };
}

export const EVENT_SORT: Readonly<Record<"startsOn" | "name", SQL>> = {
  startsOn: sql`${forecastEvents.startsOn}`,
  name: sql`lower(${forecastEvents.name})`,
};

export async function findEvent(database: DbOrTx, id: string) {
  const [row] = await database.select().from(forecastEvents).where(eq(forecastEvents.id, id));
  return row ?? null;
}

export async function insertEvent(database: DbOrTx, row: typeof forecastEvents.$inferInsert) {
  await database.insert(forecastEvents).values(row);
}

export async function updateEvent(
  database: DbOrTx,
  id: string,
  values: Partial<typeof forecastEvents.$inferInsert>,
) {
  await database
    .update(forecastEvents)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(forecastEvents.id, id));
}

export async function standardKeysTaken(database: DbOrTx): Promise<Set<string>> {
  const rows = await database
    .select({ key: forecastEvents.standardKey })
    .from(forecastEvents)
    .where(sql`${forecastEvents.standardKey} is not null`);
  return new Set(rows.map((row) => String(row.key)));
}

export type ForecastEventDatesRow = typeof forecastEventDates.$inferSelect;

/** Confirmed dates of the events, by event, oldest cycle first. */
export async function datesOf(
  database: DbOrTx,
  eventIds: readonly string[],
): Promise<Map<string, ForecastEventDatesRow[]>> {
  if (eventIds.length === 0) return new Map();
  const rows = await database
    .select()
    .from(forecastEventDates)
    .where(inArray(forecastEventDates.eventId, [...eventIds]))
    .orderBy(asc(forecastEventDates.eventId), asc(forecastEventDates.startsOn));
  return rows.reduce((byEvent, row) => {
    byEvent.set(row.eventId, [...(byEvent.get(row.eventId) ?? []), row]);
    return byEvent;
  }, new Map<string, ForecastEventDatesRow[]>());
}

export async function upsertDates(
  database: DbOrTx,
  row: typeof forecastEventDates.$inferInsert,
): Promise<void> {
  await database
    .insert(forecastEventDates)
    .values(row)
    .onConflictDoUpdate({
      target: [forecastEventDates.eventId, forecastEventDates.cycle],
      set: {
        startsOn: row.startsOn,
        endsOn: row.endsOn,
        note: row.note,
        updatedBy: row.updatedBy,
        updatedAt: new Date(),
      },
    });
}

export async function deleteDates(database: DbOrTx, eventId: string, cycle: string) {
  await database
    .delete(forecastEventDates)
    .where(and(eq(forecastEventDates.eventId, eventId), eq(forecastEventDates.cycle, cycle)));
}

// Promotions as forecast input (BIZ-12) ---------------------------------------------------------

export async function findPromotion(database: DbOrTx, id: string) {
  const [row] = await database
    .select({
      id: promotions.id,
      name: promotions.name,
      upliftBp: promotionForecastLifts.upliftBp,
    })
    .from(promotions)
    .leftJoin(promotionForecastLifts, eq(promotionForecastLifts.promotionId, promotions.id))
    .where(eq(promotions.id, id));
  return row ?? null;
}

export async function setLift(
  database: DbOrTx,
  input: { promotionId: string; upliftBp: number | null; updatedBy: string },
): Promise<void> {
  if (input.upliftBp === null) {
    await database
      .delete(promotionForecastLifts)
      .where(eq(promotionForecastLifts.promotionId, input.promotionId));
    return;
  }
  const values = { upliftBp: input.upliftBp, updatedBy: input.updatedBy, updatedAt: new Date() };
  await database
    .insert(promotionForecastLifts)
    .values({ promotionId: input.promotionId, ...values })
    .onConflictDoUpdate({ target: promotionForecastLifts.promotionId, set: values });
}

/** Active, not coupon-only promotions running in the window at the branch (all when null). */
export async function promotionsBetween(
  database: DbOrTx,
  input: { from: string; to: string; branchId: string | null },
) {
  const rows = await rowsOf(
    database,
    sql`
    select pr.id::text as id, pr.name,
      (pr.starts_at at time zone 'Asia/Dhaka')::date::text as starts_on,
      (pr.ends_at at time zone 'Asia/Dhaka')::date::text as ends_on,
      pfl.uplift_bp
    from promotions pr
    left join promotion_forecast_lifts pfl on pfl.promotion_id = pr.id
    where pr.is_active and not pr.coupon_only
      and pr.starts_at < ((${input.to}::date + 1)::timestamp at time zone 'Asia/Dhaka')
      and (pr.ends_at is null or pr.ends_at > (${input.from}::date::timestamp at time zone 'Asia/Dhaka'))
      and (${input.branchId}::uuid is null
        or not exists (select 1 from promotion_branches pb where pb.promotion_id = pr.id)
        or exists (select 1 from promotion_branches pb
          where pb.promotion_id = pr.id and pb.branch_id = ${input.branchId}::uuid))
    order by pr.starts_at, pr.id`,
  );
  return rows.map((row) => ({
    id: String(row.id),
    name: String(row.name),
    startsOn: String(row.starts_on),
    endsOn: row.ends_on === null ? null : String(row.ends_on),
    forecastUpliftBp: row.uplift_bp === null ? null : num(row.uplift_bp),
  }));
}

/** Names of branches and categories an event points at. */
export async function namesOf(database: DbOrTx, table: "branches" | "categories", ids: string[]) {
  if (ids.length === 0) return new Map<string, string>();
  const rows = await rowsOf(
    database,
    sql`select id::text as id, name from ${sql.raw(table)} where id in (${sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})`,
  );
  return new Map(rows.map((row) => [String(row.id), String(row.name)]));
}

// Assortment classes -----------------------------------------------------------------------------

/**
 * Facts for the ABC / XYZ classes of every product a branch lists, holds or sold in the window:
 * sales value, quantity, cost, weekly quantities, last sale, stock now, and days without stock
 * among the days the reporting store covers.
 */
export async function assortmentFacts(
  database: DbOrTx,
  input: { branchId: string; from: string; to: string; weeks: number },
) {
  return rowsOf(
    database,
    sql`
    with sold as (
      select si.variant_id, s.business_date, si.qty_milli, si.net_paisa, si.vat_paisa,
        ${costTimesQty(sql`si.unit_cost_paisa`, sql`si.qty_milli`)} as cost
      from sales s join sale_items si on si.sale_id = s.id and si.sold_at = s.sold_at
      where s.branch_id = ${input.branchId}::uuid and s.status = 'completed'
        and s.business_date between ${input.from}::date and ${input.to}::date
    ),
    skus as (
      select variant_id from variant_branch where branch_id = ${input.branchId}::uuid and is_listed
      union
      select variant_id from variant_costs where branch_id = ${input.branchId}::uuid and on_hand_milli > 0
      union
      select variant_id from sold
    ),
    totals as (
      select variant_id, sum(net_paisa) as sales, sum(net_paisa - vat_paisa) as ex_vat,
        sum(qty_milli) as qty, round(sum(cost)) as cost,
        max(business_date) as last_sold
      from sold group by variant_id
    ),
    weekly as (
      select variant_id,
        array_agg(qty order by week) as weeks
      from (
        select k.variant_id, w.week, coalesce(sum(sd.qty_milli), 0) as qty
        from skus k
        cross join generate_series(0, ${input.weeks - 1}) w(week)
        left join sold sd on sd.variant_id = k.variant_id
          and (sd.business_date - ${input.from}::date) / 7 = w.week
        group by k.variant_id, w.week
      ) x group by variant_id
    ),
    covered as (
      select d.day::date as day
      from generate_series(${input.from}::date, ${input.to}::date, interval '1 day') d(day)
      where exists (select 1 from fact_refreshes r where d.day::date between r.from_date and r.to_date)
    ),
    stocked as (
      select fs.variant_id, count(*) as days
      from fact_stock_daily fs join covered cv on cv.day = fs.business_date
      where fs.branch_id = ${input.branchId}::uuid and fs.qty_milli > 0
      group by fs.variant_id
    )
    select k.variant_id::text as variant_id,
      coalesce(t.sales, 0)::text as sales, coalesce(t.qty, 0)::text as qty,
      coalesce(t.cost, 0)::text as cost, coalesce(t.ex_vat, 0)::text as ex_vat, t.last_sold::text as last_sold,
      w.weeks::text[] as weeks,
      coalesce(vc.on_hand_milli, 0)::text as on_hand,
      ((select count(*) from covered) - coalesce(st.days, 0))::int as stockout_days,
      (v.created_at at time zone 'Asia/Dhaka')::date::text as created_on
    from skus k
    join variants v on v.id = k.variant_id
    left join totals t on t.variant_id = k.variant_id
    left join weekly w on w.variant_id = k.variant_id
    left join stocked st on st.variant_id = k.variant_id
    left join variant_costs vc on vc.variant_id = k.variant_id and vc.branch_id = ${input.branchId}::uuid`,
  );
}

export type VariantClassInsert = typeof variantClasses.$inferInsert;

export async function replaceClasses(
  tx: DbOrTx,
  branchId: string,
  rows: readonly VariantClassInsert[],
): Promise<void> {
  await tx.delete(variantClasses).where(eq(variantClasses.branchId, branchId));
  await inChunks(rows, (chunk) => tx.insert(variantClasses).values([...chunk]));
}

export async function classList(
  database: DbOrTx,
  input: {
    branchId: string;
    abc: string | undefined;
    xyz: string | undefined;
    action: string | undefined;
    categoryId: string | undefined;
    q: string | undefined;
    order: SQL;
    limit: number;
    offset: number;
  },
) {
  const filters = [
    sql`vcl.branch_id = ${input.branchId}::uuid`,
    ...(input.abc ? [sql`vcl.abc::text = ${input.abc}`] : []),
    ...(input.xyz ? [sql`vcl.xyz::text = ${input.xyz}`] : []),
    ...(input.action ? [sql`vcl.action::text = ${input.action}`] : []),
    ...(input.categoryId
      ? [
          sql`(c.id = ${input.categoryId}::uuid or c.parent_id = ${input.categoryId}::uuid
            or c2.parent_id = ${input.categoryId}::uuid)`,
        ]
      : []),
    ...(input.q ? [sql`(v.sku ilike ${input.q} or p.name ilike ${input.q})`] : []),
  ];
  return rowsOf(
    database,
    sql`
    select vcl.*, v.sku, ${VARIANT_LABEL} as name, c.id::text as category_id,
      c.name as category_name, count(*) over () as total_rows,
      case when vcl.sales_paisa > 0 then round(vcl.margin_paisa * 10000.0 / vcl.sales_paisa) end as margin_bp
    from variant_classes vcl
    join variants v on v.id = vcl.variant_id
    join products p on p.id = v.product_id
    join categories c on c.id = p.category_id
    left join categories c2 on c2.id = c.parent_id
    where ${sql.join(filters, sql` and `)}
    order by ${input.order}, vcl.variant_id
    limit ${input.limit} offset ${input.offset}`,
  );
}

export const CLASS_SORT: Readonly<Record<"sales" | "name" | "cv" | "margin", SQL>> = {
  sales: sql`vcl.sales_paisa`,
  name: sql`name`,
  cv: sql`vcl.cv_bp`,
  margin: sql`margin_bp`,
};

// Basket affinity (BIZ-05, learnt by the `product-affinity` job) ----------------------------------

export async function affinityList(
  database: DbOrTx,
  input: {
    productId: string | undefined;
    minLiftBp: number | undefined;
    minPairs: number | undefined;
    order: SQL;
    limit: number;
    offset: number;
  },
) {
  const filters = [
    sql`true`,
    ...(input.productId ? [sql`pa.product_id = ${input.productId}::uuid`] : []),
    ...(input.minLiftBp === undefined ? [] : [sql`pa.lift_bp >= ${input.minLiftBp}`]),
    ...(input.minPairs === undefined ? [] : [sql`pa.pair_count >= ${input.minPairs}`]),
  ];
  return rowsOf(
    database,
    sql`
    select pa.product_id::text as product_id, p1.name as product_name,
      pa.related_product_id::text as related_id, p2.name as related_name,
      pa.pair_count, pa.confidence_bp, pa.lift_bp, pa.computed_at,
      count(*) over () as total_rows
    from product_affinities pa
    join products p1 on p1.id = pa.product_id
    join products p2 on p2.id = pa.related_product_id
    where ${sql.join(filters, sql` and `)}
    order by ${input.order}, pa.product_id, pa.related_product_id
    limit ${input.limit} offset ${input.offset}`,
  );
}

export const AFFINITY_SORT: Readonly<Record<"lift" | "pairs" | "confidence", SQL>> = {
  lift: sql`pa.lift_bp`,
  pairs: sql`pa.pair_count`,
  confidence: sql`pa.confidence_bp`,
};
