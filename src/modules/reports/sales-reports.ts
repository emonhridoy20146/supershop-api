/** RPT-02 sales and RPT-03 profit reports, from completed sales and their returns. */
import { divRoundHalfUp, paisa, subtractPaisa, type ReportRowDto } from "@supershop/shared";
import { sql, type SQL } from "drizzle-orm";
import {
  between,
  column,
  costTimesQty,
  inBranches,
  num,
  rowsOf,
  shareBp,
  soldIn,
  sumOf,
  type ReportRunner,
} from "./report-kit";

const HEADER_DIMENSIONS: Record<
  string,
  { key: SQL; label: SQL; join: SQL; linkType: string | null }
> = {
  day: {
    key: sql`s.business_date::text`,
    label: sql`s.business_date::text`,
    join: sql``,
    linkType: null,
  },
  hour: {
    key: sql`extract(hour from s.sold_at at time zone 'Asia/Dhaka')::int::text`,
    label: sql`lpad(extract(hour from s.sold_at at time zone 'Asia/Dhaka')::int::text, 2, '0') || ':00'`,
    join: sql``,
    linkType: null,
  },
  branch: {
    key: sql`b.id::text`,
    label: sql`b.name || ' (' || b.code || ')'`,
    join: sql`join branches b on b.id = s.branch_id`,
    linkType: "branch",
  },
  terminal: {
    key: sql`t.id::text`,
    label: sql`t.name || ' (' || t.code || ')'`,
    join: sql`join terminals t on t.id = s.terminal_id`,
    linkType: "terminal",
  },
  cashier: {
    key: sql`u.id::text`,
    label: sql`u.name`,
    join: sql`join users u on u.id = s.cashier_id`,
    linkType: "user",
  },
  customer: {
    key: sql`coalesce(c.id::text, 'walk-in')`,
    label: sql`coalesce(c.name || ' (' || c.code || ')', 'Walk-in customers')`,
    join: sql`left join customers c on c.id = s.customer_id`,
    linkType: "customer",
  },
};

export const salesSummary: ReportRunner = async (database, scope) => {
  const dimension = HEADER_DIMENSIONS[scope.groupBy ?? "day"] ?? HEADER_DIMENSIONS.day;
  if (!dimension) throw new Error("no dimension");
  const sales = await rowsOf(
    database,
    sql`
    select ${dimension.key} as key, ${dimension.label} as label, count(*)::int as bills,
      sum(s.subtotal_paisa)::text as gross, sum(s.discount_paisa)::text as discount,
      sum(s.net_paisa)::text as net, sum(s.vat_paisa)::text as vat, sum(s.total_paisa)::text as total
    from sales s ${dimension.join}
    where s.status = 'completed' and ${between(sql`s.business_date`, scope)}
      and ${soldIn(scope, sql`s.sold_at`)}
      and ${inBranches(sql`s.branch_id`, scope.branchIds)}
    group by 1, 2 order by 1`,
  );
  const returns = await rowsOf(
    database,
    sql`
    select ${dimension.key} as key, sum(r.amount_paisa)::text as returned
    from sale_returns r
    join sales s on s.id = r.original_sale_id and s.sold_at = r.original_sold_at ${dimension.join}
    where ${between(sql`r.business_date`, scope)} and ${inBranches(sql`r.branch_id`, scope.branchIds)}
    group by 1`,
  );
  const returned = new Map(returns.map((row) => [String(row.key), num(row.returned)]));
  const rows: ReportRowDto[] = sales.map((row) => {
    const bills = num(row.bills);
    const net = num(row.net);
    const back = returned.get(String(row.key)) ?? 0;
    return {
      cells: {
        label: String(row.label),
        bills,
        gross: num(row.gross),
        discount: num(row.discount),
        net,
        vat: num(row.vat),
        averageBill: bills > 0 ? Number(divRoundHalfUp(BigInt(net), BigInt(bills))) : 0,
        returns: back,
        netOfReturns: subtractPaisa(paisa(net), paisa(back)),
      },
      link:
        dimension.linkType && row.key !== "walk-in"
          ? { type: dimension.linkType, id: String(row.key) }
          : null,
    };
  });
  const bills = sumOf(rows, "bills");
  const net = sumOf(rows, "net");
  return {
    columns: [
      column(
        "label",
        (scope.groupBy ?? "day").replace(/^\w/, (c) => c.toUpperCase()),
        "text",
      ),
      column("bills", "Bills", "int", true),
      column("gross", "Gross", "money", true),
      column("discount", "Discounts", "money", true),
      column("net", "Net sales", "money", true),
      column("vat", "VAT", "money", true),
      column("averageBill", "Average bill", "money"),
      column("returns", "Returns", "money", true),
      column("netOfReturns", "Net of returns", "money", true),
    ],
    rows,
    totals: { averageBill: bills > 0 ? Number(divRoundHalfUp(BigInt(net), BigInt(bills))) : 0 },
    filters: { groupBy: scope.groupBy ?? "day" },
  };
};

const ITEM_DIMENSIONS: Record<string, { key: SQL; label: SQL; linkType: string }> = {
  product: {
    key: sql`v.id::text`,
    label: sql`p.name || case when v.name = 'Standard' then '' else ' — ' || v.name end || ' (' || v.sku || ')'`,
    linkType: "variant",
  },
  category: { key: sql`cat.id::text`, label: sql`cat.name`, linkType: "category" },
  brand: {
    key: sql`coalesce(br.id::text, 'none')`,
    label: sql`coalesce(br.name, 'No brand')`,
    linkType: "brand",
  },
  branch: { key: sql`b.id::text`, label: sql`b.name || ' (' || b.code || ')'`, linkType: "branch" },
};

function itemJoins(): SQL {
  return sql`join variants v on v.id = i.variant_id
    join products p on p.id = v.product_id
    join categories cat on cat.id = p.category_id
    left join brands br on br.id = p.brand_id
    join branches b on b.id = s.branch_id`;
}

/** Item lines sold and returned in the period, by a dimension: qty, net, VAT, cost. */
async function itemFigures(
  database: Parameters<ReportRunner>[0],
  scope: Parameters<ReportRunner>[1],
  fallback: string,
) {
  const dimension = ITEM_DIMENSIONS[scope.groupBy ?? fallback] ?? ITEM_DIMENSIONS[fallback];
  if (!dimension) throw new Error("no dimension");
  const category = scope.categoryId ? sql`and p.category_id = ${scope.categoryId}::uuid` : sql``;
  const sold = await rowsOf(
    database,
    sql`
    select ${dimension.key} as key, ${dimension.label} as label, sum(i.qty_milli)::text as qty,
      sum(i.net_paisa)::text as net, sum(i.vat_paisa)::text as vat,
      sum(round(${costTimesQty(sql`i.unit_cost_paisa`, sql`i.qty_milli`)}))::text as cost
    from sale_items i
    join sales s on s.id = i.sale_id and s.sold_at = i.sold_at
    ${itemJoins()}
    where s.status = 'completed' and ${between(sql`s.business_date`, scope)}
      and ${soldIn(scope, sql`s.sold_at`, sql`i.sold_at`)}
      and ${inBranches(sql`s.branch_id`, scope.branchIds)} ${category}
    group by 1, 2`,
  );
  const back = await rowsOf(
    database,
    sql`
    select ${dimension.key} as key, ${dimension.label} as label, sum(ri.qty_milli)::text as qty,
      sum(ri.amount_paisa)::text as net, sum(ri.vat_paisa)::text as vat,
      sum(round(${costTimesQty(sql`ri.unit_cost_paisa`, sql`ri.qty_milli`)}))::text as cost
    from sale_return_items ri
    join sale_returns r on r.id = ri.sale_return_id
    join sale_items i on i.id = ri.sale_item_id and i.sold_at = ri.sale_item_sold_at
    join sales s on s.id = i.sale_id and s.sold_at = i.sold_at
    ${itemJoins()}
    where ${between(sql`r.business_date`, scope)} and ${inBranches(sql`r.branch_id`, scope.branchIds)} ${category}
    group by 1, 2`,
  );
  const keys = new Map<
    string,
    { label: string; sold?: Record<string, unknown>; back?: Record<string, unknown> }
  >();
  for (const row of sold) keys.set(String(row.key), { label: String(row.label), sold: row });
  for (const row of back) {
    const entry = keys.get(String(row.key)) ?? { label: String(row.label) };
    keys.set(String(row.key), { ...entry, back: row });
  }
  return { dimension, keys };
}

export const salesByItem: ReportRunner = async (database, scope) => {
  const { dimension, keys } = await itemFigures(database, scope, "product");
  const rows: ReportRowDto[] = [...keys.entries()]
    .map(([key, entry]) => {
      const net = num(entry.sold?.net);
      const returned = num(entry.back?.net);
      return {
        cells: {
          label: entry.label,
          qty: num(entry.sold?.qty),
          net,
          vat: num(entry.sold?.vat),
          returnedQty: num(entry.back?.qty),
          returned,
          netOfReturns: subtractPaisa(paisa(net), paisa(returned)),
        },
        link: key === "none" ? null : { type: dimension.linkType, id: key },
      };
    })
    .sort((a, b) => num(b.cells.netOfReturns) - num(a.cells.netOfReturns));
  return {
    columns: [
      column(
        "label",
        (scope.groupBy ?? "product").replace(/^\w/, (c) => c.toUpperCase()),
        "text",
      ),
      column("qty", "Quantity sold", "qty", true),
      column("net", "Net sales", "money", true),
      column("vat", "VAT", "money", true),
      column("returnedQty", "Quantity returned", "qty", true),
      column("returned", "Returns", "money", true),
      column("netOfReturns", "Net of returns", "money", true),
    ],
    rows,
    filters: { groupBy: scope.groupBy ?? "product" },
  };
};

export const grossMargin: ReportRunner = async (database, scope) => {
  const { dimension, keys } = await itemFigures(database, scope, "product");
  const rows: ReportRowDto[] = [...keys.entries()]
    .map(([key, entry]) => {
      const sales = subtractPaisa(
        subtractPaisa(paisa(num(entry.sold?.net)), paisa(num(entry.sold?.vat))),
        subtractPaisa(paisa(num(entry.back?.net)), paisa(num(entry.back?.vat))),
      );
      const cost = subtractPaisa(paisa(num(entry.sold?.cost)), paisa(num(entry.back?.cost)));
      const margin = subtractPaisa(sales, cost);
      return {
        cells: {
          label: entry.label,
          qty: num(entry.sold?.qty) - num(entry.back?.qty),
          sales,
          cost,
          margin,
          marginBp: shareBp(margin, sales),
        },
        link: key === "none" ? null : { type: dimension.linkType, id: key },
      };
    })
    .sort((a, b) => num(b.cells.margin) - num(a.cells.margin));
  const sales = sumOf(rows, "sales");
  const margin = sumOf(rows, "margin");
  return {
    columns: [
      column(
        "label",
        (scope.groupBy ?? "product").replace(/^\w/, (c) => c.toUpperCase()),
        "text",
      ),
      column("qty", "Net quantity", "qty", true),
      column("sales", "Sales without VAT", "money", true),
      column("cost", "Cost of goods", "money", true),
      column("margin", "Gross margin", "money", true),
      column("marginBp", "Margin %", "percent_bp"),
    ],
    rows,
    totals: { marginBp: shareBp(margin, sales) },
    filters: { groupBy: scope.groupBy ?? "product" },
  };
};

export const salesByPayment: ReportRunner = async (database, scope) => {
  const taken = await rowsOf(
    database,
    sql`
    select pm.method::text as method, count(distinct pm.sale_id)::int as bills, sum(pm.amount_paisa)::text as amount
    from sale_payments pm
    join sales s on s.id = pm.sale_id and s.sold_at = pm.sold_at
    where s.status = 'completed' and ${between(sql`s.business_date`, scope)}
      and ${soldIn(scope, sql`s.sold_at`, sql`pm.sold_at`)}
      and ${inBranches(sql`s.branch_id`, scope.branchIds)}
    group by 1`,
  );
  const change = await rowsOf(
    database,
    sql`
    select coalesce(sum(s.change_paisa), 0)::text as change from sales s
    where s.status = 'completed' and ${between(sql`s.business_date`, scope)}
      and ${soldIn(scope, sql`s.sold_at`)}
      and ${inBranches(sql`s.branch_id`, scope.branchIds)}`,
  );
  const refunds = await rowsOf(
    database,
    sql`
    select f.method::text as method, sum(f.amount_paisa)::text as amount
    from sale_return_refunds f join sale_returns r on r.id = f.sale_return_id
    where ${between(sql`r.business_date`, scope)} and ${inBranches(sql`r.branch_id`, scope.branchIds)}
    group by 1`,
  );
  const refunded = new Map(refunds.map((row) => [String(row.method), num(row.amount)]));
  const methods = new Set([...taken.map((row) => String(row.method)), ...refunded.keys()]);
  const changeGiven = num(change[0]?.change);
  const rows: ReportRowDto[] = [...methods].sort().map((method) => {
    const row = taken.find((candidate) => String(candidate.method) === method);
    // Cash tendered includes the change handed back.
    const amount = subtractPaisa(
      paisa(num(row?.amount)),
      paisa(method === "cash" ? changeGiven : 0),
    );
    const back = refunded.get(method) ?? 0;
    return {
      cells: {
        method,
        bills: num(row?.bills),
        amount,
        refunded: back,
        net: subtractPaisa(amount, paisa(back)),
      },
    };
  });
  return {
    columns: [
      column("method", "Payment method", "text"),
      column("bills", "Bills", "int"),
      column("amount", "Taken", "money", true),
      column("refunded", "Refunded", "money", true),
      column("net", "Net", "money", true),
    ],
    rows,
  };
};

export const discounts: ReportRunner = async (database, scope) => {
  const lines = await rowsOf(
    database,
    sql`
    select coalesce(pr.name, case i.discount_kind::text when 'manual' then 'Manual line discount'
      else initcap(replace(coalesce(i.discount_kind::text, 'other'), '_', ' ')) end) as label,
      coalesce(pr.id::text, i.discount_kind::text) as key, pr.id as promotion_id,
      count(distinct i.sale_id)::int as bills, sum(i.discount_paisa)::text as amount
    from sale_items i
    join sales s on s.id = i.sale_id and s.sold_at = i.sold_at
    left join promotions pr on pr.id = i.promotion_id
    where s.status = 'completed' and i.discount_paisa > 0 and ${between(sql`s.business_date`, scope)}
      and ${soldIn(scope, sql`s.sold_at`, sql`i.sold_at`)}
      and ${inBranches(sql`s.branch_id`, scope.branchIds)}
    group by 1, 2, 3`,
  );
  const header = await rowsOf(
    database,
    sql`
    select count(*) filter (where s.bill_discount_paisa > 0)::int as bill_bills,
      coalesce(sum(s.bill_discount_paisa), 0)::text as bill_amount,
      count(*) filter (where s.points_redeemed_value_paisa > 0)::int as point_bills,
      coalesce(sum(s.points_redeemed_value_paisa), 0)::text as point_amount,
      coalesce(sum(s.net_paisa), 0)::text as net
    from sales s
    where s.status = 'completed' and ${between(sql`s.business_date`, scope)}
      and ${soldIn(scope, sql`s.sold_at`)}
      and ${inBranches(sql`s.branch_id`, scope.branchIds)}`,
  );
  const head = header[0] ?? {};
  const net = num(head.net);
  const rows: ReportRowDto[] = [
    ...lines.map((row) => ({
      cells: { source: String(row.label), bills: num(row.bills), amount: num(row.amount) },
      link: row.promotion_id ? { type: "promotion", id: String(row.promotion_id) } : null,
    })),
    {
      cells: {
        source: "Bill discounts",
        bills: num(head.bill_bills),
        amount: num(head.bill_amount),
      },
    },
    {
      cells: {
        source: "Loyalty points redeemed",
        bills: num(head.point_bills),
        amount: num(head.point_amount),
      },
    },
  ]
    .filter((row) => num(row.cells.amount) > 0)
    .map((row) => ({
      ...row,
      cells: { ...row.cells, shareBp: shareBp(num(row.cells.amount), net) },
    }));
  const total = sumOf(rows, "amount");
  return {
    columns: [
      column("source", "Discount or promotion", "text"),
      column("bills", "Bills", "int"),
      column("amount", "Cost", "money", true),
      column("shareBp", "Of net sales", "percent_bp"),
    ],
    rows,
    totals: { shareBp: shareBp(total, net) },
  };
};
