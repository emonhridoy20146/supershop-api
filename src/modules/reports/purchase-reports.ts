/** RPT-05 purchase reports: posted receipts and returns; the cost history of a product. */
import { paisa, subtractPaisa, type ReportRowDto } from "@supershop/shared";
import { sql, type SQL } from "drizzle-orm";
import { between, column, inBranches, num, rowsOf, shareBp, type ReportRunner } from "./report-kit";

export const purchases: ReportRunner = async (database, scope) => {
  const groupBy = scope.groupBy ?? "supplier";
  const supplier = scope.supplierId ? sql`and g.supplier_id = ${scope.supplierId}::uuid` : sql``;
  const returnSupplier = scope.supplierId
    ? sql`and r.supplier_id = ${scope.supplierId}::uuid`
    : sql``;
  let receipts: Record<string, unknown>[];
  let returns: Record<string, unknown>[];
  let linkType: string | null;
  if (groupBy === "product") {
    const label: SQL = sql`p.name || case when v.name = 'Standard' then '' else ' — ' || v.name end || ' (' || v.sku || ')'`;
    receipts = await rowsOf(
      database,
      sql`
      select v.id::text as key, ${label} as label, count(distinct g.id)::int as bills,
        sum(i.qty_milli + i.free_qty_milli)::text as qty, sum(i.line_total_paisa)::text as total,
        sum(i.vat_paisa)::text as vat
      from goods_receipt_items i join goods_receipts g on g.id = i.goods_receipt_id
      join variants v on v.id = i.variant_id join products p on p.id = v.product_id
      where g.status = 'posted' and ${between(sql`g.business_date`, scope)}
        and ${inBranches(sql`g.branch_id`, scope.branchIds)} ${supplier}
      group by 1, 2`,
    );
    returns = await rowsOf(
      database,
      sql`
      select v.id::text as key, sum(ri.qty_milli)::text as qty, sum(ri.line_total_paisa)::text as total
      from purchase_return_items ri join purchase_returns r on r.id = ri.purchase_return_id
      join variants v on v.id = ri.variant_id
      where r.status = 'posted' and ${between(sql`r.business_date`, scope)}
        and ${inBranches(sql`r.branch_id`, scope.branchIds)} ${returnSupplier}
      group by 1`,
    );
    linkType = "variant";
  } else {
    const key = groupBy === "month" ? sql`to_char(g.business_date, 'YYYY-MM')` : sql`sp.id::text`;
    const label =
      groupBy === "month"
        ? sql`to_char(g.business_date, 'YYYY-MM')`
        : sql`sp.name || ' (' || sp.code || ')'`;
    const returnKey =
      groupBy === "month" ? sql`to_char(r.business_date, 'YYYY-MM')` : sql`r.supplier_id::text`;
    receipts = await rowsOf(
      database,
      sql`
      select ${key} as key, ${label} as label, count(*)::int as bills, null as qty,
        sum(g.total_paisa)::text as total, sum(g.vat_paisa)::text as vat
      from goods_receipts g join suppliers sp on sp.id = g.supplier_id
      where g.status = 'posted' and ${between(sql`g.business_date`, scope)}
        and ${inBranches(sql`g.branch_id`, scope.branchIds)} ${supplier}
      group by 1, 2`,
    );
    returns = await rowsOf(
      database,
      sql`
      select ${returnKey} as key, null as qty, sum(r.total_paisa)::text as total
      from purchase_returns r
      where r.status = 'posted' and ${between(sql`r.business_date`, scope)}
        and ${inBranches(sql`r.branch_id`, scope.branchIds)} ${returnSupplier}
      group by 1`,
    );
    linkType = groupBy === "month" ? null : "supplier";
  }
  const back = new Map(returns.map((row) => [String(row.key), row]));
  const rows: ReportRowDto[] = receipts
    .map((row) => {
      const returned = back.get(String(row.key));
      const total = num(row.total);
      const returnedTotal = num(returned?.total);
      return {
        cells: {
          label: String(row.label),
          bills: num(row.bills),
          ...(groupBy === "product" ? { qty: num(row.qty), returnedQty: num(returned?.qty) } : {}),
          total,
          vat: num(row.vat),
          returned: returnedTotal,
          net: subtractPaisa(paisa(total), paisa(returnedTotal)),
        },
        link: linkType ? { type: linkType, id: String(row.key) } : null,
      };
    })
    .sort((a, b) =>
      groupBy === "month"
        ? String(a.cells.label).localeCompare(String(b.cells.label))
        : num(b.cells.net) - num(a.cells.net),
    );
  return {
    columns: [
      column(
        "label",
        groupBy === "month" ? "Month" : groupBy === "product" ? "Product" : "Supplier",
        "text",
      ),
      column("bills", "Bills", "int", true),
      ...(groupBy === "product"
        ? [
            column("qty", "Quantity received", "qty", true),
            column("returnedQty", "Quantity returned", "qty", true),
          ]
        : []),
      column("total", "Purchases", "money", true),
      column("vat", "VAT on bills", "money", true),
      column("returned", "Returns", "money", true),
      column("net", "Net purchases", "money", true),
    ],
    rows,
    filters: { groupBy },
  };
};

/** Received cost per base unit: what the line added to stock ÷ the quantity received with free goods. */
export const costHistory: ReportRunner = async (database, scope) => {
  const variant = scope.variantId ? sql`and i.variant_id = ${scope.variantId}::uuid` : sql``;
  const supplier = scope.supplierId ? sql`and g.supplier_id = ${scope.supplierId}::uuid` : sql``;
  const rows = await rowsOf(
    database,
    sql`
    select g.id as receipt_id, g.number, g.business_date::text as date, sp.name as supplier, b.code as branch,
      v.id as variant_id, v.sku, p.name || case when v.name = 'Standard' then '' else ' — ' || v.name end as name,
      (i.qty_milli + i.free_qty_milli)::text as qty, i.cost_paisa::text as cost,
      round(coalesce(i.net_value_paisa, i.line_total_paisa)::numeric * 1000 / nullif(i.qty_milli + i.free_qty_milli, 0))::text as unit_cost,
      lag(round(coalesce(i.net_value_paisa, i.line_total_paisa)::numeric * 1000 / nullif(i.qty_milli + i.free_qty_milli, 0)))
        over (partition by i.variant_id order by g.business_date, g.posted_at, i.line_no)::text as previous
    from goods_receipt_items i
    join goods_receipts g on g.id = i.goods_receipt_id
    join suppliers sp on sp.id = g.supplier_id
    join branches b on b.id = g.branch_id
    join variants v on v.id = i.variant_id
    join products p on p.id = v.product_id
    where g.status = 'posted' and g.business_date <= ${scope.to}::date
      and ${inBranches(sql`g.branch_id`, scope.branchIds)} ${variant} ${supplier}
    order by name, g.business_date, g.posted_at, i.line_no`,
  );
  const inPeriod = rows.filter((row) => String(row.date) >= scope.from);
  return {
    columns: [
      column("date", "Received", "date"),
      column("number", "Receipt", "text"),
      column("sku", "SKU", "text"),
      column("name", "Product", "text"),
      column("supplier", "Supplier", "text"),
      column("branch", "Branch", "text"),
      column("qty", "Quantity", "qty"),
      column("unitCost", "Unit cost", "money"),
      column("previous", "Previous cost", "money"),
      column("changeBp", "Change", "percent_bp"),
    ],
    rows: inPeriod.map((row) => {
      const unit = num(row.unit_cost);
      const previous = row.previous === null ? null : num(row.previous);
      return {
        cells: {
          date: String(row.date),
          number: row.number === null ? null : String(row.number),
          sku: String(row.sku),
          name: String(row.name),
          supplier: String(row.supplier),
          branch: String(row.branch),
          qty: num(row.qty),
          unitCost: unit,
          previous,
          changeBp:
            previous === null
              ? null
              : shareBp(subtractPaisa(paisa(unit), paisa(previous)), previous),
        },
        link: { type: "goods_receipt", id: String(row.receipt_id) },
      };
    }),
    noColumnTotals: true,
  };
};
