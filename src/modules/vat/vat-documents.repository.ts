import { sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { openAddressLine } from "../customers/sealed";

function branchFilter(column: SQL, branchIds: readonly string[] | "all"): SQL {
  if (branchIds === "all") return sql`true`;
  if (branchIds.length === 0) return sql`false`;
  return sql`${column} in (${sql.join(
    branchIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )})`;
}

export type Mushak610SourceRow = {
  document_id: string;
  document_number: string | null;
  invoice_no: string | null;
  invoice_date: string;
  branch_id: string;
  branch_code: string;
  branch_name: string;
  party_name: string | null;
  party_address: string | null;
  party_bin: string | null;
  value: string;
  vat: string;
};

/** VAT-11: posted purchases of the period whose bill is above the threshold. */
export async function largePurchases(
  database: DbOrTx,
  scope: { branchIds: readonly string[] | "all"; from: string; to: string; above: number },
): Promise<Mushak610SourceRow[]> {
  const result = await database.execute<Mushak610SourceRow>(sql`
    select g.id as document_id, g.number as document_number,
      coalesce(g.mushak_no, g.supplier_invoice_no) as invoice_no,
      coalesce(g.mushak_date, g.supplier_invoice_date, g.business_date)::text as invoice_date,
      g.branch_id, b.code as branch_code, b.name as branch_name,
      s.name as party_name, s.address as party_address,
      coalesce(g.mushak_bin, g.supplier_bin, s.bin) as party_bin,
      g.total_paisa::text as value, g.vat_paisa::text as vat
    from goods_receipts g
    join suppliers s on s.id = g.supplier_id
    join branches b on b.id = g.branch_id
    where g.status = 'posted' and g.business_date between ${scope.from}::date and ${scope.to}::date
      and g.total_paisa > ${scope.above} and ${branchFilter(sql`g.branch_id`, scope.branchIds)}
    order by g.business_date, g.number`);
  return result.rows;
}

/** VAT-11: completed sales of the period whose invoice is above the threshold. */
export async function largeSales(
  database: DbOrTx,
  scope: { branchIds: readonly string[] | "all"; from: string; to: string; above: number },
): Promise<Mushak610SourceRow[]> {
  const result = await database.execute<
    Omit<Mushak610SourceRow, "party_address"> & {
      buyer_address: string | null;
      address_enc: string | null;
    }
  >(sql`
    select s.id as document_id, s.invoice_no as document_number, s.invoice_no,
      s.business_date::text as invoice_date, s.branch_id, b.code as branch_code,
      b.name as branch_name, coalesce(s.buyer_name, c.name) as party_name,
      s.buyer_address, (select a.line_enc from customer_addresses a
        where a.customer_id = c.id order by a.is_default desc, a.created_at limit 1) as address_enc,
      s.buyer_bin as party_bin, s.net_paisa::text as value, s.vat_paisa::text as vat
    from sales s
    join branches b on b.id = s.branch_id
    left join customers c on c.id = s.customer_id
    where s.status = 'completed' and s.business_date between ${scope.from}::date and ${scope.to}::date
      and s.net_paisa > ${scope.above} and ${branchFilter(sql`s.branch_id`, scope.branchIds)}
    order by s.business_date, s.invoice_no`);
  // The customer's address is sealed (CUS-12); the bill's own buyer address comes first.
  return result.rows.map(({ buyer_address: buyerAddress, address_enc: sealed, ...row }) => ({
    ...row,
    party_address: buyerAddress ?? openAddressLine(sealed, null),
  }));
}

export async function businessIdentity(database: DbOrTx) {
  const result = await database.execute<{
    name: string;
    legal_name: string | null;
    bin: string | null;
    address: string | null;
    vat_registered: boolean;
  }>(sql`select name, legal_name, bin, address, vat_registered from business limit 1`);
  return result.rows[0];
}

// ---------------------------------------------------------------------------------------------
// VAT-09: Mushak-6.2.1

const COST = (qty: SQL, cost: SQL) => sql`round((${cost})::numeric * (${qty}) / 1000)`;

/** Products with stock before the period or movements in it, by name; one page of them. */
export async function register621Variants(
  database: DbOrTx,
  scope: { branchId: string; from: string; to: string; variantId?: string | undefined },
  page: { limit: number; offset: number },
): Promise<{ ids: string[]; total: number }> {
  const variantFilter = scope.variantId ? sql`and m.variant_id = ${scope.variantId}` : sql``;
  const result = await database.execute<{ variant_id: string; total: number }>(sql`
    with touched as (
      select m.variant_id from stock_movements m
      where m.branch_id = ${scope.branchId} and m.business_date <= ${scope.to}::date ${variantFilter}
      group by m.variant_id
      having bool_or(m.business_date >= ${scope.from}::date)
        or coalesce(sum(m.qty_milli) filter (where m.business_date < ${scope.from}::date), 0) <> 0
    )
    select t.variant_id, count(*) over ()::int as total
    from touched t join variants v on v.id = t.variant_id join products p on p.id = v.product_id
    order by p.name, v.name, v.sku
    limit ${page.limit} offset ${page.offset}`);
  return {
    ids: result.rows.map((row) => row.variant_id),
    total: result.rows[0]?.total ?? 0,
  };
}

export async function register621Opening(
  database: DbOrTx,
  scope: { branchId: string; from: string; variantIds: readonly string[] },
): Promise<Map<string, { qty: number; value: number }>> {
  if (scope.variantIds.length === 0) return new Map();
  const result = await database.execute<{ variant_id: string; qty: string; value: string }>(sql`
    select m.variant_id, sum(m.qty_milli)::text as qty,
      sum(${COST(sql`m.qty_milli`, sql`m.unit_cost_paisa`)})::text as value
    from stock_movements m
    where m.branch_id = ${scope.branchId} and m.business_date < ${scope.from}::date
      and m.variant_id in (${sql.join(
        scope.variantIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
    group by m.variant_id`);
  return new Map(
    result.rows.map((row) => [row.variant_id, { qty: Number(row.qty), value: Number(row.value) }]),
  );
}

export type Register621Row = {
  variant_id: string;
  business_date: string;
  type: string;
  ref_type: string;
  ref_id: string;
  qty: string;
  cost_value: string;
  document_number: string | null;
  document_date: string | null;
  party_name: string | null;
  party_address: string | null;
  party_bin: string | null;
  taxable: string | null;
  vat: string | null;
};

/** The period's movements by product, document and type, with the document's VAT figures. */
export async function register621Entries(
  database: DbOrTx,
  scope: { branchId: string; from: string; to: string; variantIds: readonly string[] },
): Promise<Register621Row[]> {
  if (scope.variantIds.length === 0) return [];
  const result = await database.execute<Register621Row>(sql`
    with mv as (
      select m.variant_id, m.business_date, m.type::text as type, m.ref_type, m.ref_id,
        sum(m.qty_milli) as qty,
        sum(${COST(sql`m.qty_milli`, sql`m.unit_cost_paisa`)}) as cost_value,
        min(m.created_at) as first_at
      from stock_movements m
      where m.branch_id = ${scope.branchId}
        and m.business_date between ${scope.from}::date and ${scope.to}::date
        and m.variant_id in (${sql.join(
          scope.variantIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})
      group by m.variant_id, m.business_date, m.type, m.ref_type, m.ref_id
    )
    select mv.variant_id, mv.business_date::text, mv.type, mv.ref_type, mv.ref_id,
      mv.qty::text, mv.cost_value::text,
      coalesce(g.number, s.invoice_no, r.number, p.number, t.number, a.number) as document_number,
      coalesce(g.mushak_date, g.supplier_invoice_date, s.business_date, r.business_date,
        p.business_date, t.dispatch_date)::text as document_date,
      coalesce(gs.name, s.buyer_name, sc.name, rc.name, ps.name, tb.name) as party_name,
      coalesce(gs.address, s.buyer_address, ps.address, tb.address) as party_address,
      coalesce(g.mushak_bin, g.supplier_bin, gs.bin, s.buyer_bin, ps.bin, tb.bin) as party_bin,
      case mv.ref_type
        when 'goods_receipt' then (select sum(i.line_total_paisa - i.vat_paisa) from goods_receipt_items i
          where i.goods_receipt_id = mv.ref_id and i.variant_id = mv.variant_id)
        when 'sale' then (select sum(i.net_paisa - i.vat_paisa) from sale_items i
          where i.sale_id = mv.ref_id and i.variant_id = mv.variant_id)
        when 'sale_void' then (select -sum(i.net_paisa - i.vat_paisa) from sale_items i
          where i.sale_id = mv.ref_id and i.variant_id = mv.variant_id)
        when 'sale_return' then (select -sum(i.amount_paisa - i.vat_paisa) from sale_return_items i
          where i.sale_return_id = mv.ref_id and i.variant_id = mv.variant_id)
        when 'purchase_return' then (select -sum(i.line_total_paisa - i.vat_paisa) from purchase_return_items i
          where i.purchase_return_id = mv.ref_id and i.variant_id = mv.variant_id)
      end::text as taxable,
      case mv.ref_type
        when 'goods_receipt' then (select sum(i.vat_paisa) from goods_receipt_items i
          where i.goods_receipt_id = mv.ref_id and i.variant_id = mv.variant_id)
        when 'sale' then (select sum(i.vat_paisa) from sale_items i
          where i.sale_id = mv.ref_id and i.variant_id = mv.variant_id)
        when 'sale_void' then (select -sum(i.vat_paisa) from sale_items i
          where i.sale_id = mv.ref_id and i.variant_id = mv.variant_id)
        when 'sale_return' then (select -sum(i.vat_paisa) from sale_return_items i
          where i.sale_return_id = mv.ref_id and i.variant_id = mv.variant_id)
        when 'purchase_return' then (select -sum(i.vat_paisa) from purchase_return_items i
          where i.purchase_return_id = mv.ref_id and i.variant_id = mv.variant_id)
      end::text as vat
    from mv
    left join goods_receipts g on mv.ref_type = 'goods_receipt' and g.id = mv.ref_id
    left join suppliers gs on gs.id = g.supplier_id
    left join lateral (select * from sales s0 where mv.ref_type in ('sale', 'sale_void')
      and s0.id = mv.ref_id limit 1) s on true
    left join customers sc on sc.id = s.customer_id
    left join sale_returns r on mv.ref_type = 'sale_return' and r.id = mv.ref_id
    left join customers rc on rc.id = r.customer_id
    left join purchase_returns p on mv.ref_type = 'purchase_return' and p.id = mv.ref_id
    left join suppliers ps on ps.id = p.supplier_id
    left join transfers t on mv.ref_type = 'transfer' and t.id = mv.ref_id
    left join branches tb on tb.id = case when t.from_branch_id = ${scope.branchId}::uuid
      then t.to_branch_id else t.from_branch_id end
    left join adjustments a on mv.ref_type = 'adjustment' and a.id = mv.ref_id
    order by mv.variant_id, mv.business_date, mv.first_at`);
  return result.rows;
}
