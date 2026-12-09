/**
 * BIZ-02: the pivot engine over the reporting store (D-174). Builds one grouped query from the
 * dataset, measures, dimensions and filters the service has already checked; every identifier
 * comes from the fixed maps below, every value is a bound parameter.
 */
import {
  ANALYTICS_CHANNEL_LABELS,
  type AnalyticsDataset,
  type AnalyticsDimension,
  type AnalyticsQuery,
} from "@supershop/shared";
import { sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { DbOrTx } from "../../db/client";
import { inBranches, rowsOf, type SqlRow } from "../reports/report-kit";

interface DimensionSql {
  readonly id: SQL;
  readonly label: SQL;
  /** What the dimension sorts by by default (dates by date, the rest by name). */
  readonly order: SQL;
}

const DAY = sql`f.business_date`;
/** Saturday on or before the day: the Bangladesh working week. */
const WEEK_START = sql`(f.business_date - ((extract(dow from f.business_date)::int + 1) % 7))`;
const MONTH_START = sql`date_trunc('month', f.business_date)::date`;
const WEEK_END = sql`(${WEEK_START} + 6)`;
const MONTH_END = sql`((date_trunc('month', f.business_date) + interval '1 month')::date - 1)`;
const VARIANT_LABEL = sql`p.name || case when v.name = 'Standard' then '' else ' — ' || v.name end`;

const CHANNEL_LABEL = sql`case f.channel::text ${sql.join(
  Object.entries(ANALYTICS_CHANNEL_LABELS).map(([key, label]) => sql`when ${key} then ${label}`),
  sql` `,
)} end`;

const DIMENSIONS: Readonly<Record<AnalyticsDimension, DimensionSql>> = {
  day: { id: sql`${DAY}::text`, label: sql`to_char(${DAY}, 'DD Mon YYYY')`, order: DAY },
  week: {
    id: sql`${WEEK_START}::text`,
    label: sql`'Week from ' || to_char(${WEEK_START}, 'DD Mon YYYY')`,
    order: WEEK_START,
  },
  month: {
    id: sql`${MONTH_START}::text`,
    label: sql`to_char(${MONTH_START}, 'FMMonth YYYY')`,
    order: MONTH_START,
  },
  branch: { id: sql`b.id::text`, label: sql`b.name`, order: sql`b.name` },
  region: {
    id: sql`b.region_id::text`,
    label: sql`coalesce(r.name, 'No region')`,
    order: sql`coalesce(r.name, 'No region')`,
  },
  department: {
    id: sql`coalesce(c3.id, c2.id, c.id)::text`,
    label: sql`coalesce(c3.name, c2.name, c.name)`,
    order: sql`coalesce(c3.name, c2.name, c.name)`,
  },
  category: { id: sql`c.id::text`, label: sql`c.name`, order: sql`c.name` },
  brand: {
    id: sql`p.brand_id::text`,
    label: sql`coalesce(br.name, 'No brand')`,
    order: sql`coalesce(br.name, 'No brand')`,
  },
  product: { id: sql`v.id::text`, label: VARIANT_LABEL, order: VARIANT_LABEL },
  channel: { id: sql`f.channel::text`, label: CHANNEL_LABEL, order: sql`f.channel::text` },
};

const SALES_EX_VAT = sql`((sum(f.net_paisa) - sum(f.vat_paisa)) - (sum(f.returns_paisa) - sum(f.returns_vat_paisa)))`;
const NET_COST = sql`(sum(f.cost_paisa) - sum(f.returns_cost_paisa))`;
const BASIS_POINTS = 10_000;

/** Each measure as an aggregate over the dataset's rows (`f`). */
const MEASURES: Readonly<Record<AnalyticsDataset, Readonly<Record<string, SQL>>>> = {
  sales: {
    qtyMilli: sql`sum(f.qty_milli)`,
    grossPaisa: sql`sum(f.gross_paisa)`,
    discountPaisa: sql`sum(f.discount_paisa)`,
    netPaisa: sql`sum(f.net_paisa)`,
    returnsQtyMilli: sql`sum(f.returns_qty_milli)`,
    returnsPaisa: sql`sum(f.returns_paisa)`,
    netOfReturnsPaisa: sql`(sum(f.net_paisa) - sum(f.returns_paisa))`,
    vatPaisa: sql`(sum(f.vat_paisa) - sum(f.returns_vat_paisa))`,
    salesExVatPaisa: SALES_EX_VAT,
    costPaisa: NET_COST,
    marginPaisa: sql`(${SALES_EX_VAT} - ${NET_COST})`,
    marginBp: sql`round((${SALES_EX_VAT} - ${NET_COST})::numeric * ${BASIS_POINTS} / nullif(${SALES_EX_VAT}, 0))`,
    lines: sql`sum(f.lines)`,
  },
  baskets: {
    bills: sql`sum(f.bills)`,
    itemsMilli: sql`sum(f.items_milli)`,
    netPaisa: sql`sum(f.net_paisa)`,
    avgBasketPaisa: sql`round(sum(f.net_paisa)::numeric / nullif(sum(f.bills), 0))`,
    avgItemsMilli: sql`round(sum(f.items_milli)::numeric / nullif(sum(f.bills), 0))`,
  },
  stock: {
    onHandMilli: sql`sum(f.qty_milli)`,
    valuePaisa: sql`sum(f.value_paisa)`,
    skus: sql`count(distinct f.variant_id) filter (where f.qty_milli > 0)`,
  },
};

const PRODUCT_JOINS = sql`
  join variants v on v.id = f.variant_id
  join products p on p.id = v.product_id
  join categories c on c.id = p.category_id
  left join categories c2 on c2.id = c.parent_id
  left join categories c3 on c3.id = c2.parent_id
  left join brands br on br.id = p.brand_id`;

const BRANCH_JOINS = sql`
  join branches b on b.id = f.branch_id
  left join regions r on r.id = b.region_id`;

const SOURCES: Readonly<Record<AnalyticsDataset, SQL>> = {
  sales: sql`fact_sales_daily f ${PRODUCT_JOINS} ${BRANCH_JOINS}`,
  baskets: sql`fact_basket_daily f ${BRANCH_JOINS}`,
  stock: sql`fact_stock_daily f ${PRODUCT_JOINS} ${BRANCH_JOINS}`,
};

function uuidList(ids: readonly string[]): SQL {
  return sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
}

function filterSql(query: AnalyticsQuery, branchIds: readonly string[] | "all"): SQL[] {
  const filters = query.filters;
  const parts: SQL[] = [inBranches(sql`f.branch_id`, branchIds)];
  if (filters.regionIds) parts.push(sql`b.region_id in (${uuidList(filters.regionIds)})`);
  if (filters.channels) {
    parts.push(
      sql`f.channel::text in (${sql.join(
        filters.channels.map((channel) => sql`${channel}`),
        sql`, `,
      )})`,
    );
  }
  if (query.dataset === "baskets") return parts;
  if (filters.categoryIds) {
    const ids = uuidList(filters.categoryIds);
    // A category takes in every category below it (up to three levels).
    parts.push(sql`(c.id in (${ids}) or c2.id in (${ids}) or c3.id in (${ids}))`);
  }
  if (filters.brandIds) parts.push(sql`p.brand_id in (${uuidList(filters.brandIds)})`);
  if (filters.variantIds) parts.push(sql`f.variant_id in (${uuidList(filters.variantIds)})`);
  return parts;
}

/**
 * Stock is a position, not a flow: each time bucket shows its closing day (the last day of the
 * week or month, or the period's end), never a sum of days.
 */
function stockDays(query: AnalyticsQuery, to: string): SQL {
  if (query.dimensions.includes("day")) return sql`true`;
  const ends: SQL[] = [sql`${to}::date`];
  if (query.dimensions.includes("week")) ends.push(WEEK_END);
  if (query.dimensions.includes("month")) ends.push(MONTH_END);
  return sql`f.business_date = least(${sql.join(ends, sql`, `)})`;
}

export interface AnalyticsQueryRows {
  readonly rows: readonly SqlRow[];
  readonly totals: SqlRow | null;
}

const dimensionAlias = (index: number, part: "id" | "label") => sql.raw(`d${index}_${part}`);
const measureAlias = (index: number) => sql.raw(`m${index}`);

interface BuiltQuery {
  readonly rows: SQL;
  readonly totals: SQL;
}

type QueryScope = { readonly branchIds: readonly string[] | "all"; readonly to: string };

function buildQuery(query: AnalyticsQuery, scope: QueryScope): BuiltQuery {
  const dimensions = query.dimensions.map((key) => DIMENSIONS[key]);
  const measureTable = MEASURES[query.dataset];
  const measures = query.measures.map((key) => measureTable[key] ?? sql`null`);
  const where = [
    sql`f.business_date between ${query.from}::date and ${scope.to}::date`,
    ...filterSql(query, scope.branchIds),
    ...(query.dataset === "stock" ? [stockDays(query, scope.to)] : []),
  ];
  const measureColumns = measures.map(
    (measure, index) => sql`(${measure})::text as ${measureAlias(index)}`,
  );
  const dimensionColumns = dimensions.flatMap((dimension, index) => [
    sql`${dimension.id} as ${dimensionAlias(index, "id")}`,
    sql`${dimension.label} as ${dimensionAlias(index, "label")}`,
  ]);
  const groupBy = dimensions.flatMap((dimension) => [
    dimension.id,
    dimension.label,
    dimension.order,
  ]);
  const order: SQL[] = [];
  if (query.sort) {
    const direction = query.sort.direction === "asc" ? sql`asc` : sql`desc`;
    const measureIndex = query.measures.indexOf(query.sort.key);
    const dimensionIndex = query.dimensions.findIndex((key) => key === query.sort?.key);
    const target = dimensions[dimensionIndex];
    if (measureIndex >= 0) {
      order.push(sql`(${measures[measureIndex]}) ${direction} nulls last`);
    } else if (target) {
      order.push(sql`${target.order} ${direction}`);
    }
  }
  order.push(...dimensions.map((dimension) => sql`${dimension.order} asc`));
  order.push(...dimensions.map((dimension) => sql`${dimension.id} asc nulls last`));

  const rows = sql`
    select ${sql.join([...dimensionColumns, ...measureColumns], sql`, `)},
      count(*) over () as total_rows
    from ${SOURCES[query.dataset]}
    where ${sql.join(where, sql` and `)}
    ${groupBy.length > 0 ? sql`group by ${sql.join(groupBy, sql`, `)}` : sql``}
    ${order.length > 0 ? sql`order by ${sql.join(order, sql`, `)}` : sql``}
    limit ${query.limit}`;

  // Totals over every matching row; stock totals are the position on the period's last day.
  const totalWhere =
    query.dataset === "stock" ? [...where, sql`f.business_date = ${scope.to}::date`] : where;
  const totals = sql`
    select ${sql.join(measureColumns, sql`, `)}
    from ${SOURCES[query.dataset]}
    where ${sql.join(totalWhere, sql` and `)}`;
  return { rows, totals };
}

export async function runQuery(
  database: DbOrTx,
  query: AnalyticsQuery,
  scope: QueryScope,
): Promise<AnalyticsQueryRows> {
  const built = buildQuery(query, scope);
  const rows = await rowsOf(database, built.rows);
  const [totals] = await rowsOf(database, built.totals);
  return { rows, totals: totals ?? null };
}

const dialect = new PgDialect();

/**
 * AIA-02 (D-226): the statement `runQuery` sends for its rows, as text with numbered parameters,
 * so an answer can show exactly what ran.
 */
export function querySqlText(
  query: AnalyticsQuery,
  scope: QueryScope,
): { readonly sql: string; readonly params: string[] } {
  const compiled = dialect.sqlToQuery(buildQuery(query, scope).rows);
  const text = compiled.sql
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
  return { sql: text, params: compiled.params.map((value) => String(value)) };
}
