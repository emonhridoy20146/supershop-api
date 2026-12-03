/** RPT-04 stock reports, INV-08 valuation as of a date, INV-09 dead/slow stock and ageing. */
import {
  divRoundHalfUp,
  STOCK_MOVEMENT_TYPE_LABELS,
  type ReportRowDto,
  type StockMovementType,
} from "@supershop/shared";
import { sql, type SQL } from "drizzle-orm";
import {
  between,
  column,
  costTimesQty,
  inBranches,
  num,
  rowsOf,
  type ReportRunner,
} from "./report-kit";

const VARIANT_LABEL = sql`p.name || case when v.name = 'Standard' then '' else ' — ' || v.name end`;

function categoryFilter(categoryId: string | null): SQL {
  return categoryId ? sql`and p.category_id = ${categoryId}::uuid` : sql``;
}

export const stockOnHand: ReportRunner = async (database, scope) => {
  const rows = await rowsOf(
    database,
    sql`
    select v.id as variant_id, v.sku, ${VARIANT_LABEL} as name, cat.name as category, b.code as branch,
      vc.on_hand_milli::text as qty, vc.avg_cost_paisa::text as avg_cost,
      round(${costTimesQty(sql`vc.avg_cost_paisa`, sql`vc.on_hand_milli`)})::text as value
    from variant_costs vc
    join variants v on v.id = vc.variant_id
    join products p on p.id = v.product_id
    join categories cat on cat.id = p.category_id
    join branches b on b.id = vc.branch_id
    where vc.on_hand_milli <> 0 and ${inBranches(sql`vc.branch_id`, scope.branchIds)}
      ${categoryFilter(scope.categoryId)}
    order by cat.name, name, b.code`,
  );
  return {
    columns: [
      column("sku", "SKU", "text"),
      column("name", "Product", "text"),
      column("category", "Category", "text"),
      column("branch", "Branch", "text"),
      column("qty", "On hand", "qty", true),
      column("avgCost", "Average cost", "money"),
      column("value", "Value", "money", true),
    ],
    rows: rows.map((row) => ({
      cells: {
        sku: String(row.sku),
        name: String(row.name),
        category: String(row.category),
        branch: String(row.branch),
        qty: num(row.qty),
        avgCost: num(row.avg_cost),
        value: num(row.value),
      },
      link: { type: "variant", id: String(row.variant_id) },
    })),
  };
};

/**
 * INV-08: every movement carries the unit cost it moved at (receipts at their cost, issues at
 * the average then), so Σ qty × cost up to a date is the weighted-average value on that date.
 * A landed cost billed after the receipt (FIN-01, D-138) raises the average without moving stock:
 * its capitalised part is added on the bill's date, as it was debited to the inventory account.
 */
export const stockValuation: ReportRunner = async (database, scope) => {
  const rows = await rowsOf(
    database,
    sql`
    select v.id as variant_id, v.sku, ${VARIANT_LABEL} as name, cat.name as category,
      sum(m.qty_milli)::text as qty,
      round(sum(m.value))::text as value
    from (
      select sm.variant_id, sm.qty_milli,
        ${costTimesQty(sql`sm.unit_cost_paisa`, sql`sm.qty_milli`)} as value
      from stock_movements sm
      where sm.business_date <= ${scope.asOf}::date and ${inBranches(sql`sm.branch_id`, scope.branchIds)}
      union all
      select gri.variant_id, 0, lcl.capitalised_paisa
      from landed_cost_lines lcl
      join landed_costs lc on lc.id = lcl.landed_cost_id
      join goods_receipt_items gri on gri.id = lcl.goods_receipt_item_id
      join goods_receipts gr on gr.id = gri.goods_receipt_id
      where lcl.capitalised_paisa <> 0 and lc.business_date <= ${scope.asOf}::date
        and ${inBranches(sql`gr.branch_id`, scope.branchIds)}
    ) m
    join variants v on v.id = m.variant_id
    join products p on p.id = v.product_id
    join categories cat on cat.id = p.category_id
    where true ${categoryFilter(scope.categoryId)}
    group by v.id, v.sku, p.name, v.name, cat.name
    having sum(m.qty_milli) <> 0
    order by cat.name, name`,
  );
  return {
    columns: [
      column("sku", "SKU", "text"),
      column("name", "Product", "text"),
      column("category", "Category", "text"),
      column("qty", "Quantity", "qty", true),
      column("value", "Value at average cost", "money", true),
    ],
    rows: rows.map((row) => ({
      cells: {
        sku: String(row.sku),
        name: String(row.name),
        category: String(row.category),
        qty: num(row.qty),
        value: num(row.value),
      },
      link: { type: "variant", id: String(row.variant_id) },
    })),
    filters: { asOf: scope.asOf },
  };
};

const MOVEMENT_COLUMNS: { key: string; label: string; types: readonly StockMovementType[] }[] = [
  { key: "purchases", label: "Purchases", types: ["purchase", "purchase_return"] },
  { key: "sales", label: "Sales", types: ["sale", "sale_return"] },
  { key: "transfers", label: "Transfers", types: ["transfer_in", "transfer_out"] },
  {
    key: "adjustments",
    label: "Adjustments and counts",
    types: ["adjustment", "count", "destruction"],
  },
  {
    key: "other",
    label: "Repacks, production and other",
    types: ["opening", "repack_in", "repack_out", "production_in", "production_out", "relocation"],
  },
];

export const stockMovement: ReportRunner = async (database, scope) => {
  const variant = scope.variantId ? sql`and v.id = ${scope.variantId}::uuid` : sql``;
  const rows = await rowsOf(
    database,
    sql`
    select v.id as variant_id, v.sku, ${VARIANT_LABEL} as name,
      coalesce(sum(m.qty_milli) filter (where m.business_date < ${scope.from}::date), 0)::text as opening,
      ${sql.join(
        MOVEMENT_COLUMNS.map(
          (group) =>
            sql`coalesce(sum(m.qty_milli) filter (where ${between(sql`m.business_date`, scope)} and m.type::text in (${sql.join(
              group.types.map((type) => sql`${type}`),
              sql`, `,
            )})), 0)::text as ${sql.raw(group.key)}`,
        ),
        sql`, `,
      )},
      coalesce(sum(m.qty_milli) filter (where m.business_date <= ${scope.to}::date), 0)::text as closing
    from stock_movements m
    join variants v on v.id = m.variant_id
    join products p on p.id = v.product_id
    where m.business_date <= ${scope.to}::date and ${inBranches(sql`m.branch_id`, scope.branchIds)}
      ${categoryFilter(scope.categoryId)} ${variant}
    group by v.id, v.sku, p.name, v.name
    having count(*) filter (where ${between(sql`m.business_date`, scope)}) > 0
      or coalesce(sum(m.qty_milli), 0) <> 0
    order by name`,
  );
  return {
    columns: [
      column("sku", "SKU", "text"),
      column("name", "Product", "text"),
      column("opening", "Opening", "qty", true),
      ...MOVEMENT_COLUMNS.map((group) => column(group.key, group.label, "qty", true)),
      column("closing", "Closing", "qty", true),
    ],
    rows: rows.map((row) => ({
      cells: {
        sku: String(row.sku),
        name: String(row.name),
        opening: num(row.opening),
        ...Object.fromEntries(MOVEMENT_COLUMNS.map((group) => [group.key, num(row[group.key])])),
        closing: num(row.closing),
      },
      link: { type: "variant", id: String(row.variant_id) },
    })),
  };
};

export const stockExpiry: ReportRunner = async (database, scope) => {
  const days = scope.days ?? 30;
  const rows = await rowsOf(
    database,
    sql`
    select sb.id as batch_id, v.id as variant_id, v.sku, ${VARIANT_LABEL} as name, sb.batch_no,
      sb.expiry_date::text as expiry, b.code as branch, sum(sl.qty_milli)::text as qty,
      (sb.expiry_date - ${scope.asOf}::date)::int as days_left,
      round(sum(${costTimesQty(sql`coalesce(vc.avg_cost_paisa, sb.cost_paisa)`, sql`sl.qty_milli`)}))::text as value
    from stock_batches sb
    join stock_levels sl on sl.batch_id = sb.id
    join variants v on v.id = sb.variant_id
    join products p on p.id = v.product_id
    join branches b on b.id = sb.branch_id
    left join variant_costs vc on vc.variant_id = sb.variant_id and vc.branch_id = sb.branch_id
    where sb.expiry_date is not null and sb.expiry_date <= ${scope.asOf}::date + ${days}::int
      and ${inBranches(sql`sb.branch_id`, scope.branchIds)}
    group by sb.id, v.id, v.sku, p.name, v.name, sb.batch_no, sb.expiry_date, b.code
    having sum(sl.qty_milli) > 0
    order by sb.expiry_date, name`,
  );
  return {
    columns: [
      column("expiry", "Expires", "date"),
      column("daysLeft", "Days left", "int"),
      column("sku", "SKU", "text"),
      column("name", "Product", "text"),
      column("batch", "Batch", "text"),
      column("branch", "Branch", "text"),
      column("qty", "Quantity", "qty", true),
      column("value", "Value", "money", true),
    ],
    rows: rows.map((row) => ({
      cells: {
        expiry: String(row.expiry),
        daysLeft: num(row.days_left),
        sku: String(row.sku),
        name: String(row.name),
        batch: row.batch_no === null ? null : String(row.batch_no),
        branch: String(row.branch),
        qty: num(row.qty),
        value: num(row.value),
      },
      link: { type: "variant", id: String(row.variant_id) },
    })),
    filters: { days, asOf: scope.asOf },
  };
};

export const deadStock: ReportRunner = async (database, scope) => {
  const days = scope.days ?? 90;
  const rows = await rowsOf(
    database,
    sql`
    select v.id as variant_id, v.sku, ${VARIANT_LABEL} as name, b.code as branch,
      vc.on_hand_milli::text as qty,
      round(${costTimesQty(sql`vc.avg_cost_paisa`, sql`vc.on_hand_milli`)})::text as value,
      ls.last_sold::text as last_sold, lr.last_received::text as last_received,
      (${scope.asOf}::date - coalesce(ls.last_sold, lr.last_received))::int as idle_days,
      (${scope.asOf}::date - lr.last_received)::int as age_days,
      coalesce(sold.qty, 0)::text as sold_qty
    from variant_costs vc
    join variants v on v.id = vc.variant_id
    join products p on p.id = v.product_id
    join branches b on b.id = vc.branch_id
    left join lateral (select max(m.business_date) as last_sold from stock_movements m
      where m.variant_id = vc.variant_id and m.branch_id = vc.branch_id and m.type = 'sale') ls on true
    left join lateral (select max(m.business_date) as last_received from stock_movements m
      where m.variant_id = vc.variant_id and m.branch_id = vc.branch_id
        and m.type in ('purchase', 'opening', 'transfer_in')) lr on true
    left join lateral (select -sum(m.qty_milli) as qty from stock_movements m
      where m.variant_id = vc.variant_id and m.branch_id = vc.branch_id and m.type = 'sale'
        and m.business_date > ${scope.asOf}::date - ${days}::int) sold on true
    where vc.on_hand_milli > 0 and ${inBranches(sql`vc.branch_id`, scope.branchIds)}
      ${categoryFilter(scope.categoryId)}
      and (ls.last_sold is null or ls.last_sold <= ${scope.asOf}::date - ${days}::int)
    order by idle_days desc nulls first, name`,
  );
  return {
    columns: [
      column("sku", "SKU", "text"),
      column("name", "Product", "text"),
      column("branch", "Branch", "text"),
      column("qty", "On hand", "qty", true),
      column("value", "Value", "money", true),
      column("lastSold", "Last sold", "date"),
      column("lastReceived", "Last received", "date"),
      column("idleDays", "Days without a sale", "int"),
      column("ageDays", "Days since received", "int"),
    ],
    rows: rows.map((row) => ({
      cells: {
        sku: String(row.sku),
        name: String(row.name),
        branch: String(row.branch),
        qty: num(row.qty),
        value: num(row.value),
        lastSold: row.last_sold === null ? null : String(row.last_sold),
        lastReceived: row.last_received === null ? null : String(row.last_received),
        idleDays: row.idle_days === null ? null : num(row.idle_days),
        ageDays: row.age_days === null ? null : num(row.age_days),
      },
      link: { type: "variant", id: String(row.variant_id) },
    })),
    filters: { days, asOf: scope.asOf },
  };
};

export const shrinkage: ReportRunner = async (database, scope) => {
  const rows = await rowsOf(
    database,
    sql`
    select m.type::text as type, coalesce(a.reason::text, d.reason::text) as reason,
      v.id as variant_id, v.sku, ${VARIANT_LABEL} as name,
      sum(m.qty_milli)::text as qty,
      round(sum(${costTimesQty(sql`m.unit_cost_paisa`, sql`m.qty_milli`)}))::text as value
    from stock_movements m
    join variants v on v.id = m.variant_id
    join products p on p.id = v.product_id
    left join adjustments a on m.ref_type = 'adjustment' and a.id = m.ref_id
    left join destructions d on m.ref_type = 'destruction' and d.id = m.ref_id
    where m.type in ('adjustment', 'count', 'destruction') and ${between(sql`m.business_date`, scope)}
      and ${inBranches(sql`m.branch_id`, scope.branchIds)}
    group by 1, 2, v.id, v.sku, p.name, v.name
    order by value, name`,
  );
  const result: ReportRowDto[] = rows.map((row) => ({
    cells: {
      type: STOCK_MOVEMENT_TYPE_LABELS[String(row.type) as StockMovementType] ?? String(row.type),
      reason: row.reason === null ? null : String(row.reason).replaceAll("_", " "),
      sku: String(row.sku),
      name: String(row.name),
      qty: num(row.qty),
      value: num(row.value),
    },
    link: { type: "variant", id: String(row.variant_id) },
  }));
  return {
    columns: [
      column("type", "Movement", "text"),
      column("reason", "Reason", "text"),
      column("sku", "SKU", "text"),
      column("name", "Product", "text"),
      column("qty", "Quantity (− lost, + found)", "qty", true),
      column("value", "Value at cost", "money", true),
    ],
    rows: result,
  };
};

/**
 * INV-11: days of cover — how long each product's stock lasts at its sales rate over the last
 * `days` days — against the branch's legal maximum holding. Over the limit first, then those at
 * 90 % or more of it, then the rest by fewest days of cover.
 */
export const stockCover: ReportRunner = async (database, scope) => {
  const days = scope.days ?? 30;
  const rows = await rowsOf(
    database,
    sql`
    select v.id as variant_id, v.sku, ${VARIANT_LABEL} as name, b.code as branch,
      vc.on_hand_milli::text as qty, vb.legal_max_qty_milli::text as legal_max,
      coalesce(sold.qty, 0)::text as sold
    from variant_costs vc
    join variants v on v.id = vc.variant_id
    join products p on p.id = v.product_id
    join branches b on b.id = vc.branch_id
    left join variant_branch vb on vb.variant_id = vc.variant_id and vb.branch_id = vc.branch_id
    left join lateral (select -sum(m.qty_milli) as qty from stock_movements m
      where m.variant_id = vc.variant_id and m.branch_id = vc.branch_id and m.type in ('sale', 'sale_return')
        and m.business_date > ${scope.asOf}::date - ${days}::int and m.business_date <= ${scope.asOf}::date) sold on true
    where (vc.on_hand_milli > 0 or vb.legal_max_qty_milli is not null)
      and ${inBranches(sql`vc.branch_id`, scope.branchIds)} ${categoryFilter(scope.categoryId)}`,
  );
  const result = rows.map((row) => {
    const qty = BigInt(num(row.qty));
    const sold = BigInt(Math.max(num(row.sold), 0));
    const daily = sold === 0n ? 0n : divRoundHalfUp(sold, BigInt(days));
    const legalMax = row.legal_max === null ? null : BigInt(num(row.legal_max));
    const coverDays = daily === 0n ? null : Number(qty / daily);
    const usedBp =
      legalMax === null || legalMax === 0n ? null : Number(divRoundHalfUp(qty * 10_000n, legalMax));
    const status =
      legalMax === null
        ? "no limit"
        : qty > legalMax
          ? "over limit"
          : (usedBp ?? 0) >= 9000
            ? "near limit"
            : "within limit";
    return {
      order: status === "over limit" ? 0 : status === "near limit" ? 1 : 2,
      row: {
        cells: {
          sku: String(row.sku),
          name: String(row.name),
          branch: String(row.branch),
          qty: Number(qty),
          dailySales: Number(daily),
          coverDays,
          legalMax: legalMax === null ? null : Number(legalMax),
          usedBp,
          status,
          overLimit: status === "over limit" ? 1 : 0,
        },
        link: { type: "variant", id: String(row.variant_id) },
      },
    };
  });
  result.sort(
    (a, b) =>
      a.order - b.order ||
      (a.row.cells.coverDays ?? Number.MAX_SAFE_INTEGER) -
        (b.row.cells.coverDays ?? Number.MAX_SAFE_INTEGER) ||
      a.row.cells.name.localeCompare(b.row.cells.name),
  );
  return {
    columns: [
      column("sku", "SKU", "text"),
      column("name", "Product", "text"),
      column("branch", "Branch", "text"),
      column("qty", "On hand", "qty", true),
      column("dailySales", "Sold per day", "qty"),
      column("coverDays", "Days of cover", "int"),
      column("legalMax", "Legal maximum", "qty"),
      column("usedBp", "Of the limit", "percent_bp"),
      column("status", "Holding", "text"),
      column("overLimit", "Over the limit", "int", true),
    ],
    rows: result.map((entry) => entry.row),
    filters: { days, asOf: scope.asOf },
  };
};
