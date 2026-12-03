/**
 * Supplier bills (SUP-07, SUP-08, SUP-17; D-152). The queries run either as the application
 * role (staff, filtered by branch scope) or inside `asSupplier()` (portal, where RLS narrows them
 * to the signed-in supplier as a second layer); they take the supplier/branch filters explicitly.
 */
import { sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";

function numbers<T extends Record<string, unknown>>(rows: readonly T[]): T[] {
  return rows.map((row) => {
    const copy: Record<string, unknown> = { ...row };
    for (const [key, value] of Object.entries(row)) {
      if ((key.endsWith("_paisa") || key.endsWith("_milli")) && typeof value === "string") {
        copy[key] = Number(value);
      }
    }
    return copy as T;
  });
}

export interface BillFilter {
  readonly supplierId?: string | undefined;
  /** "all", or the branches the caller may see. */
  readonly branchIds: "all" | readonly string[];
  readonly branchId?: string | undefined;
  readonly receiptId?: string | undefined;
  readonly open: boolean;
  /** Due-date window (inclusive), from the ageing bucket. */
  readonly dueFrom?: string | undefined;
  readonly dueTo?: string | undefined;
}

export type BillRow = {
  id: string;
  number: string;
  business_date: string;
  posted_at: Date;
  branch_id: string;
  branch_code: string;
  branch_name: string;
  supplier_id: string;
  supplier_code: string;
  supplier_name: string;
  purchase_order_id: string | null;
  purchase_order_number: string | null;
  total_paisa: number;
  paid_paisa: number;
  returned_paisa: number;
  due_date: string;
  invoice_id: string | null;
  invoice_no: string | null;
  invoice_status: "submitted" | "accepted" | "disputed" | "withdrawn" | null;
  invoice_total_paisa: number | null;
  batch_number: string | null;
  batch_value_date: string | null;
};

function where(filter: BillFilter): SQL {
  const parts: SQL[] = [sql`r.status = 'posted'`];
  if (filter.supplierId) parts.push(sql`r.supplier_id = ${filter.supplierId}`);
  if (filter.branchIds !== "all") {
    if (filter.branchIds.length === 0) parts.push(sql`false`);
    else
      parts.push(
        sql`r.branch_id in (${sql.join(
          filter.branchIds.map((id) => sql`${id}`),
          sql`, `,
        )})`,
      );
  }
  if (filter.branchId) parts.push(sql`r.branch_id = ${filter.branchId}`);
  if (filter.receiptId) parts.push(sql`r.id = ${filter.receiptId}`);
  return sql.join(parts, sql` and `);
}

const billSelect = sql`
  with bills as (
    select r.id, r.number, r.business_date::text, r.posted_at, r.branch_id,
      b.code as branch_code, b.name as branch_name, r.supplier_id, s.code as supplier_code,
      s.name as supplier_name, r.purchase_order_id, po.number as purchase_order_number,
      r.total_paisa,
      coalesce((select sum(a.amount_paisa) from supplier_payment_allocations a
        join supplier_payments sp on sp.id = a.supplier_payment_id
        where a.goods_receipt_id = r.id and sp.voided_at is null), 0)::bigint as paid_paisa,
      coalesce((select sum(pr.total_paisa) from purchase_returns pr
        where pr.goods_receipt_id = r.id and pr.status = 'posted'), 0)::bigint as returned_paisa,
      (r.business_date + s.payment_terms_days)::text as due_date,
      inv.id as invoice_id, inv.invoice_no, inv.status::text as invoice_status,
      inv.total_paisa as invoice_total_paisa,
      sched.number as batch_number, sched.value_date::text as batch_value_date
    from goods_receipts r
    join branches b on b.id = r.branch_id
    join suppliers s on s.id = r.supplier_id
    left join purchase_orders po on po.id = r.purchase_order_id
    left join lateral (
      select i.id, i.invoice_no, i.status, i.total_paisa from supplier_invoices i
      where i.goods_receipt_id = r.id and i.status <> 'withdrawn'
      limit 1
    ) inv on true
    left join lateral (
      select pb.number, pb.value_date from payment_batch_lines l
      join payment_batches pb on pb.id = l.batch_id
      where l.supplier_id = r.supplier_id and l.goods_receipt_ids ? r.id::text
        and l.status in ('pending', 'sent') and pb.status in ('approved', 'exported')
      order by pb.value_date
      limit 1
    ) sched on true`;

export async function bills(
  database: DbOrTx,
  filter: BillFilter,
  order: { field: "dueDate" | "businessDate"; direction: "asc" | "desc" },
  page: { limit: number; offset: number } | null,
): Promise<{ rows: BillRow[]; total: number }> {
  const conditions: SQL[] = [];
  if (filter.open) conditions.push(sql`total_paisa - paid_paisa - returned_paisa > 0`);
  if (filter.dueFrom) conditions.push(sql`due_date::date >= ${filter.dueFrom}::date`);
  if (filter.dueTo) conditions.push(sql`due_date::date <= ${filter.dueTo}::date`);
  const outer = conditions.length > 0 ? sql`where ${sql.join(conditions, sql` and `)}` : sql``;
  const column = order.field === "dueDate" ? sql`due_date` : sql`business_date`;
  const direction = order.direction === "asc" ? sql`asc` : sql`desc`;
  const limit = page ? sql`limit ${page.limit} offset ${page.offset}` : sql``;
  const result = await database.execute<BillRow & { total: number }>(sql`
    ${billSelect}
    where ${where(filter)}
    )
    select *, count(*) over ()::int as total from bills ${outer}
    order by ${column} ${direction}, number ${direction}
    ${limit}`);
  return { rows: numbers(result.rows), total: result.rows[0]?.total ?? 0 };
}

export type MatchLineRow = {
  goods_receipt_id: string;
  ordered_qty_milli: number | null;
  order_cost_paisa: number | null;
  received_to_date_milli: number;
  cost_paisa: number;
};

/** The lines of receipts with what their order lines asked for and what has arrived so far. */
export async function matchLines(
  database: DbOrTx,
  receiptIds: readonly string[],
): Promise<MatchLineRow[]> {
  if (receiptIds.length === 0) return [];
  const result = await database.execute<MatchLineRow>(sql`
    select i.goods_receipt_id, poi.qty_milli as ordered_qty_milli,
      poi.cost_paisa as order_cost_paisa,
      case when poi.id is null then i.qty_milli else (
        select coalesce(sum(i2.qty_milli), 0) from goods_receipt_items i2
        join goods_receipts r2 on r2.id = i2.goods_receipt_id
        where i2.purchase_order_item_id = poi.id and r2.status = 'posted'
          and (r2.posted_at, r2.id) <= (r.posted_at, r.id)
      ) end::bigint as received_to_date_milli,
      i.cost_paisa
    from goods_receipt_items i
    join goods_receipts r on r.id = i.goods_receipt_id
    left join purchase_order_items poi on poi.id = i.purchase_order_item_id
    where i.goods_receipt_id in (${sql.join(
      receiptIds.map((id) => sql`${id}`),
      sql`, `,
    )})`);
  return numbers(result.rows);
}

export type OutcomeHeaderRow = {
  id: string;
  mushak_no: string | null;
  vat_paisa: number;
  supplier_bin_status: "valid" | "missing" | "mismatch" | null;
};

export async function outcomeHeader(
  database: DbOrTx,
  receiptId: string,
  supplierId: string | undefined,
): Promise<OutcomeHeaderRow | undefined> {
  const result = await database.execute<OutcomeHeaderRow>(sql`
    select r.id, r.mushak_no, r.vat_paisa, r.supplier_bin_status::text as supplier_bin_status
    from goods_receipts r
    where r.id = ${receiptId} and r.status = 'posted'
      ${supplierId ? sql`and r.supplier_id = ${supplierId}` : sql``}`);
  return numbers(result.rows)[0];
}

export type OutcomeLineRow = {
  line_no: number;
  sku: string;
  name: string;
  product_name: string;
  unit_code: string | null;
  ordered_qty_milli: number | null;
  announced_qty_milli: number | null;
  received_qty_milli: number;
  free_qty_milli: number;
  received_to_date_milli: number;
  accepted_milli: number;
  quarantined_milli: number;
  rejected_milli: number;
  returned_damaged_milli: number;
  returned_expired_milli: number;
  returned_other_milli: number;
  label_issues: string[] | null;
  quality_reasons: string[] | null;
};

export async function outcomeLines(database: DbOrTx, receiptId: string): Promise<OutcomeLineRow[]> {
  const result = await database.execute<OutcomeLineRow>(sql`
    select i.line_no, v.sku, v.name, p.name as product_name,
      u.code as unit_code,
      poi.qty_milli as ordered_qty_milli,
      (select sum(ai.qty_milli) from asns a join asn_items ai on ai.asn_id = a.id
        where a.goods_receipt_id = r.id
          and (ai.purchase_order_item_id = i.purchase_order_item_id
            or (i.purchase_order_item_id is null and ai.variant_id = i.variant_id)))::bigint
        as announced_qty_milli,
      i.qty_milli as received_qty_milli, i.free_qty_milli,
      case when poi.id is null then i.qty_milli else (
        select coalesce(sum(i2.qty_milli), 0) from goods_receipt_items i2
        join goods_receipts r2 on r2.id = i2.goods_receipt_id
        where i2.purchase_order_item_id = poi.id and r2.status = 'posted'
          and (r2.posted_at, r2.id) <= (r.posted_at, r.id)
      ) end::bigint as received_to_date_milli,
      coalesce((select sum(q.qty_milli) from quality_checks q
        where q.goods_receipt_item_id = i.id and q.result = 'accept'), 0)::bigint as accepted_milli,
      coalesce((select sum(q.qty_milli) from quality_checks q
        where q.goods_receipt_item_id = i.id and q.result = 'quarantine'), 0)::bigint as quarantined_milli,
      coalesce((select sum(q.qty_milli) from quality_checks q
        where q.goods_receipt_item_id = i.id and q.result = 'reject'), 0)::bigint as rejected_milli,
      coalesce((select sum(ri.qty_milli) from purchase_return_items ri
        join purchase_returns pr on pr.id = ri.purchase_return_id
        where ri.goods_receipt_item_id = i.id and pr.status = 'posted' and pr.reason = 'damaged'), 0)::bigint
        as returned_damaged_milli,
      coalesce((select sum(ri.qty_milli) from purchase_return_items ri
        join purchase_returns pr on pr.id = ri.purchase_return_id
        where ri.goods_receipt_item_id = i.id and pr.status = 'posted' and pr.reason = 'expired'), 0)::bigint
        as returned_expired_milli,
      coalesce((select sum(ri.qty_milli) from purchase_return_items ri
        join purchase_returns pr on pr.id = ri.purchase_return_id
        where ri.goods_receipt_item_id = i.id and pr.status = 'posted'
          and pr.reason not in ('damaged', 'expired')), 0)::bigint as returned_other_milli,
      (select array(select jsonb_array_elements_text(lc.issues))
        from goods_receipt_label_checks lc where lc.goods_receipt_item_id = i.id) as label_issues,
      (select array_agg(q.reason order by q.checked_at) from quality_checks q
        where q.goods_receipt_item_id = i.id and q.result <> 'accept' and q.reason is not null)
        as quality_reasons
    from goods_receipt_items i
    join goods_receipts r on r.id = i.goods_receipt_id
    join variants v on v.id = i.variant_id
    join products p on p.id = v.product_id
    left join units u on u.id = p.base_unit_id
    left join purchase_order_items poi on poi.id = i.purchase_order_item_id
    where i.goods_receipt_id = ${receiptId}
    order by i.line_no`);
  return numbers(result.rows);
}
