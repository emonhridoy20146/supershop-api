/**
 * Supplier-portal queries. Every function runs inside `asSupplier()`: RLS limits each table to
 * the signed-in supplier; the explicit `supplier_id` filters are the first layer (docs/06 §3).
 */
import { sql } from "drizzle-orm";
import type { Tx } from "../../db/client";

type Page = { limit: number; offset: number };

/**
 * Money and quantity columns are `bigint`, which the driver returns as strings; amounts stay far
 * below 2^53 (MAX_AMOUNT_PAISA), so they convert to exact integers.
 */
function numeric<T extends Record<string, unknown>>(rows: readonly T[]): T[] {
  return rows.map((row) => {
    const copy: Record<string, unknown> = { ...row };
    for (const [key, value] of Object.entries(row)) {
      if (
        (key.endsWith("_paisa") || key.endsWith("_milli") || key === "pack_factor") &&
        typeof value === "string"
      ) {
        copy[key] = Number(value);
      }
    }
    return copy as T;
  });
}
type Range = { from?: string | undefined; to?: string | undefined };

function dateRange(column: string, range: Range) {
  return sql.join(
    [
      range.from ? sql`and ${sql.raw(column)} >= ${range.from}::date` : sql``,
      range.to ? sql`and ${sql.raw(column)} <= ${range.to}::date` : sql``,
    ],
    sql` `,
  );
}

export async function supplier(tx: Tx, supplierId: string) {
  const result = await tx.execute<{
    id: string;
    code: string;
    name: string;
    payment_terms_days: number;
    portal_show_stock: boolean;
    portal_share_forecast: boolean;
    is_consignment: boolean;
  }>(sql`
    select id, code, name, payment_terms_days, portal_show_stock, portal_share_forecast,
      is_consignment
    from suppliers where id = ${supplierId}`);
  return numeric(result.rows)[0];
}

export async function dashboardFigures(tx: Tx, supplierId: string) {
  const result = await tx.execute<{
    balance: string;
    advance: string;
    open_orders: number;
  }>(sql`
    select
      coalesce((select balance_paisa from supplier_balances where supplier_id = ${supplierId}), 0)::text
        as balance,
      coalesce((select sum(unallocated_paisa) from supplier_payments
        where supplier_id = ${supplierId} and voided_at is null), 0)::text as advance,
      (select count(*) from purchase_orders where supplier_id = ${supplierId}
        and status in ('approved', 'partial'))::int as open_orders`);
  const row = result.rows[0];
  return {
    balancePaisa: Number(row?.balance ?? 0),
    advancePaisa: Number(row?.advance ?? 0),
    openOrders: row?.open_orders ?? 0,
  };
}

export async function lastPayment(tx: Tx, supplierId: string) {
  const result = await tx.execute<{
    id: string;
    number: string;
    business_date: string;
    amount_paisa: number;
    method: "cash" | "bank" | "cheque" | "mfs";
  }>(sql`
    select id, number, business_date::text, amount_paisa, method::text as method
    from supplier_payments
    where supplier_id = ${supplierId} and voided_at is null
    order by business_date desc, created_at desc limit 1`);
  return numeric(result.rows)[0];
}

// ---------------------------------------------------------------------------------------------
// Purchase orders

export type OrderRow = {
  id: string;
  number: string;
  status: "approved" | "partial" | "received" | "closed" | "cancelled";
  branch_id: string;
  branch_code: string;
  branch_name: string;
  order_date: string;
  expected_date: string | null;
  line_count: number;
  total_paisa: number;
  subtotal_paisa: number;
  notes: string | null;
  cancelled_at: Date | null;
  cancel_reason: string | null;
};

const orderColumns = sql`
  o.id, o.number, o.status::text as status, o.branch_id, b.code as branch_code,
  b.name as branch_name, o.order_date::text, o.expected_date::text,
  (select count(*) from purchase_order_items i where i.purchase_order_id = o.id)::int as line_count,
  o.total_paisa, o.subtotal_paisa, o.notes, o.cancelled_at, o.cancel_reason`;

export async function orders(
  tx: Tx,
  supplierId: string,
  filters: Range & { status?: string | undefined },
  page: Page,
): Promise<{ rows: OrderRow[]; total: number }> {
  const result = await tx.execute<OrderRow & { total: number }>(sql`
    select ${orderColumns}, count(*) over ()::int as total
    from purchase_orders o join branches b on b.id = o.branch_id
    where o.supplier_id = ${supplierId} and o.status <> 'draft'
      ${filters.status ? sql`and o.status = ${filters.status}` : sql``}
      ${dateRange("o.order_date", filters)}
    order by o.order_date desc, o.number desc
    limit ${page.limit} offset ${page.offset}`);
  return { rows: numeric(result.rows), total: result.rows[0]?.total ?? 0 };
}

export async function order(tx: Tx, supplierId: string, id: string): Promise<OrderRow | undefined> {
  const result = await tx.execute<OrderRow>(sql`
    select ${orderColumns}
    from purchase_orders o join branches b on b.id = o.branch_id
    where o.id = ${id} and o.supplier_id = ${supplierId} and o.status <> 'draft'`);
  return numeric(result.rows)[0];
}

export type VariantColumns = {
  sku: string;
  name: string;
  product_name: string;
  unit_code: string;
  supplier_sku: string | null;
};

const variantColumns = (supplierId: string) => sql`
  v.sku, v.name, p.name as product_name, u.code as unit_code,
  (select sp.supplier_sku from supplier_products sp
    where sp.supplier_id = ${supplierId} and sp.variant_id = v.id limit 1) as supplier_sku`;

const variantJoins = sql`
  join variants v on v.id = i.variant_id
  join products p on p.id = v.product_id
  join units u on u.id = p.base_unit_id`;

export async function orderLines(tx: Tx, supplierId: string, orderId: string) {
  const result = await tx.execute<
    VariantColumns & {
      line_no: number;
      pack_unit: string | null;
      pack_factor: number | null;
      qty_milli: number;
      received_milli: number;
      cost_paisa: number;
      line_total_paisa: number;
    }
  >(sql`
    select i.line_no, ${variantColumns(supplierId)},
      pu.code as pack_unit, vp.factor_milli as pack_factor,
      i.qty_milli, i.received_milli, i.cost_paisa, i.line_total_paisa
    from purchase_order_items i ${variantJoins}
    left join variant_packs vp on vp.id = i.pack_id
    left join units pu on pu.id = vp.unit_id
    where i.purchase_order_id = ${orderId}
    order by i.line_no`);
  return numeric(result.rows);
}

export async function receiptsOfOrder(tx: Tx, supplierId: string, orderId: string) {
  const result = await tx.execute<{ id: string; number: string; business_date: string }>(sql`
    select id, number, business_date::text from goods_receipts
    where purchase_order_id = ${orderId} and supplier_id = ${supplierId} and status = 'posted'
    order by business_date, number`);
  return numeric(result.rows);
}

// ---------------------------------------------------------------------------------------------
// Goods receipts (bills)

export type ReceiptRow = {
  id: string;
  number: string;
  branch_id: string;
  branch_code: string;
  branch_name: string;
  purchase_order_id: string | null;
  purchase_order_number: string | null;
  supplier_invoice_no: string | null;
  supplier_invoice_date: string | null;
  mushak_no: string | null;
  business_date: string;
  line_count: number;
  subtotal_paisa: number;
  discount_paisa: number;
  charges_paisa: number;
  vat_paisa: number;
  total_paisa: number;
  paid_paisa: string;
  returned_paisa: string;
  due_date: string;
};

const receiptColumns = sql`
  r.id, r.number, r.branch_id, b.code as branch_code, b.name as branch_name,
  r.purchase_order_id, po.number as purchase_order_number, r.supplier_invoice_no,
  r.supplier_invoice_date::text, r.mushak_no, r.business_date::text,
  (select count(*) from goods_receipt_items i where i.goods_receipt_id = r.id)::int as line_count,
  r.subtotal_paisa, r.discount_paisa, r.charges_paisa, r.vat_paisa, r.total_paisa,
  coalesce((select sum(a.amount_paisa) from supplier_payment_allocations a
    join supplier_payments sp on sp.id = a.supplier_payment_id
    where a.goods_receipt_id = r.id and sp.voided_at is null), 0)::text as paid_paisa,
  coalesce((select sum(pr.total_paisa) from purchase_returns pr
    where pr.goods_receipt_id = r.id and pr.status = 'posted'), 0)::text as returned_paisa,
  (r.business_date + s.payment_terms_days)::text as due_date`;

const receiptFrom = sql`
  from goods_receipts r
  join branches b on b.id = r.branch_id
  join suppliers s on s.id = r.supplier_id
  left join purchase_orders po on po.id = r.purchase_order_id`;

export async function receipts(
  tx: Tx,
  supplierId: string,
  range: Range,
  page: Page,
): Promise<{ rows: ReceiptRow[]; total: number }> {
  const result = await tx.execute<ReceiptRow & { total: number }>(sql`
    select ${receiptColumns}, count(*) over ()::int as total
    ${receiptFrom}
    where r.supplier_id = ${supplierId} and r.status = 'posted' ${dateRange("r.business_date", range)}
    order by r.business_date desc, r.number desc
    limit ${page.limit} offset ${page.offset}`);
  return { rows: numeric(result.rows), total: result.rows[0]?.total ?? 0 };
}

export async function receipt(
  tx: Tx,
  supplierId: string,
  id: string,
): Promise<ReceiptRow | undefined> {
  const result = await tx.execute<ReceiptRow>(sql`
    select ${receiptColumns} ${receiptFrom}
    where r.id = ${id} and r.supplier_id = ${supplierId} and r.status = 'posted'`);
  return numeric(result.rows)[0];
}

export async function receiptLines(tx: Tx, supplierId: string, receiptId: string) {
  const result = await tx.execute<
    VariantColumns & {
      line_no: number;
      qty_milli: number;
      free_qty_milli: number;
      returned_milli: number;
      cost_paisa: number;
      vat_paisa: number;
      line_total_paisa: number;
      batch_no: string | null;
      expiry_date: string | null;
    }
  >(sql`
    select i.line_no, ${variantColumns(supplierId)}, i.qty_milli, i.free_qty_milli,
      i.returned_milli, i.cost_paisa, i.vat_paisa, i.line_total_paisa, i.batch_no,
      i.expiry_date::text
    from goods_receipt_items i ${variantJoins}
    where i.goods_receipt_id = ${receiptId}
    order by i.line_no`);
  return numeric(result.rows);
}

/** Open bills past their due date (bill date + payment terms). */
export async function overdue(tx: Tx, supplierId: string, today: string) {
  const result = await tx.execute<{ open_bills: number; overdue_bills: number; overdue: string }>(
    sql`
    with bills as (
      select ${receiptColumns} ${receiptFrom}
      where r.supplier_id = ${supplierId} and r.status = 'posted'
    ), open as (
      select due_date, total_paisa - paid_paisa::bigint - returned_paisa::bigint as open_paisa
      from bills
    )
    select count(*) filter (where open_paisa > 0)::int as open_bills,
      count(*) filter (where open_paisa > 0 and due_date::date < ${today}::date)::int as overdue_bills,
      coalesce(sum(open_paisa) filter (where open_paisa > 0 and due_date::date < ${today}::date), 0)::text
        as overdue
    from open`,
  );
  const row = result.rows[0];
  return {
    openBills: row?.open_bills ?? 0,
    overdueBills: row?.overdue_bills ?? 0,
    overduePaisa: Number(row?.overdue ?? 0),
  };
}

// ---------------------------------------------------------------------------------------------
// Purchase returns

export type ReturnRow = {
  id: string;
  number: string;
  branch_id: string;
  branch_code: string;
  branch_name: string;
  goods_receipt_id: string | null;
  goods_receipt_number: string | null;
  reason: "damaged" | "expired" | "wrong_item" | "excess" | "quality" | "other";
  business_date: string;
  line_count: number;
  total_paisa: number;
  vat_paisa: number;
};

const returnColumns = sql`
  pr.id, pr.number, pr.branch_id, b.code as branch_code, b.name as branch_name,
  pr.goods_receipt_id, gr.number as goods_receipt_number, pr.reason::text as reason,
  pr.business_date::text,
  (select count(*) from purchase_return_items i where i.purchase_return_id = pr.id)::int as line_count,
  pr.total_paisa, pr.vat_paisa`;

const returnFrom = sql`
  from purchase_returns pr
  join branches b on b.id = pr.branch_id
  left join goods_receipts gr on gr.id = pr.goods_receipt_id`;

export async function returns(
  tx: Tx,
  supplierId: string,
  range: Range,
  page: Page,
): Promise<{ rows: ReturnRow[]; total: number }> {
  const result = await tx.execute<ReturnRow & { total: number }>(sql`
    select ${returnColumns}, count(*) over ()::int as total ${returnFrom}
    where pr.supplier_id = ${supplierId} and pr.status = 'posted'
      ${dateRange("pr.business_date", range)}
    order by pr.business_date desc, pr.number desc
    limit ${page.limit} offset ${page.offset}`);
  return { rows: numeric(result.rows), total: result.rows[0]?.total ?? 0 };
}

export async function returnDoc(
  tx: Tx,
  supplierId: string,
  id: string,
): Promise<ReturnRow | undefined> {
  const result = await tx.execute<ReturnRow>(sql`
    select ${returnColumns} ${returnFrom}
    where pr.id = ${id} and pr.supplier_id = ${supplierId} and pr.status = 'posted'`);
  return numeric(result.rows)[0];
}

export async function returnLines(tx: Tx, supplierId: string, returnId: string) {
  const result = await tx.execute<
    VariantColumns & {
      line_no: number;
      batch_no: string | null;
      expiry_date: string | null;
      qty_milli: number;
      cost_paisa: number;
      line_total_paisa: number;
    }
  >(sql`
    select i.line_no, ${variantColumns(supplierId)}, sb.batch_no, sb.expiry_date::text,
      i.qty_milli, i.cost_paisa, i.line_total_paisa
    from purchase_return_items i ${variantJoins}
    left join stock_batches sb on sb.id = i.batch_id
    where i.purchase_return_id = ${returnId}
    order by i.line_no`);
  return numeric(result.rows);
}

// ---------------------------------------------------------------------------------------------
// Payments

export type PaymentRow = {
  id: string;
  number: string;
  branch_id: string;
  branch_code: string;
  branch_name: string;
  business_date: string;
  method: "cash" | "bank" | "cheque" | "mfs";
  amount_paisa: number;
  unallocated_paisa: number;
  reference: string | null;
  cheque_number: string | null;
  cheque_status: string | null;
  voided: boolean;
};

export async function payments(
  tx: Tx,
  supplierId: string,
  range: Range,
  page: Page,
): Promise<{ rows: PaymentRow[]; total: number }> {
  const result = await tx.execute<PaymentRow & { total: number }>(sql`
    select p.id, p.number, p.branch_id, b.code as branch_code, b.name as branch_name,
      p.business_date::text, p.method::text as method, p.amount_paisa, p.unallocated_paisa,
      p.reference, c.number as cheque_number, c.status::text as cheque_status,
      (p.voided_at is not null) as voided, count(*) over ()::int as total
    from supplier_payments p
    join branches b on b.id = p.branch_id
    left join cheques c on c.id = p.cheque_id
    where p.supplier_id = ${supplierId} ${dateRange("p.business_date", range)}
    order by p.business_date desc, p.number desc
    limit ${page.limit} offset ${page.offset}`);
  return { rows: numeric(result.rows), total: result.rows[0]?.total ?? 0 };
}

export async function allocations(tx: Tx, paymentIds: readonly string[]) {
  if (paymentIds.length === 0) return [];
  const result = await tx.execute<{
    supplier_payment_id: string;
    goods_receipt_id: string;
    number: string | null;
    supplier_invoice_no: string | null;
    amount_paisa: number;
  }>(sql`
    select a.supplier_payment_id, a.goods_receipt_id, r.number, r.supplier_invoice_no, a.amount_paisa
    from supplier_payment_allocations a
    left join goods_receipts r on r.id = a.goods_receipt_id
    where a.supplier_payment_id in (${sql.join(
      paymentIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})
    order by r.business_date, r.number`);
  return numeric(result.rows);
}

// ---------------------------------------------------------------------------------------------
// SUP-06: the supplier's products with stock and 30-day sales (all branches)

export async function products(tx: Tx, supplierId: string, soldSince: Date) {
  const result = await tx.execute<{
    variant_id: string;
    sku: string;
    name: string;
    product_name: string;
    unit_code: string;
    supplier_sku: string | null;
    stock: string;
    sold: string;
  }>(sql`
    select v.id as variant_id, v.sku, v.name, p.name as product_name, u.code as unit_code,
      sp.supplier_sku,
      coalesce((select sum(l.qty_milli) from stock_levels l where l.variant_id = v.id), 0)::text
        as stock,
      coalesce((select sum(si.qty_milli - si.returned_milli) from sale_items si
        where si.variant_id = v.id and si.sold_at >= ${soldSince.toISOString()}::timestamptz), 0)::text
        as sold
    from supplier_products sp
    join variants v on v.id = sp.variant_id
    join products p on p.id = v.product_id
    join units u on u.id = p.base_unit_id
    where sp.supplier_id = ${supplierId} and sp.is_active
    order by p.name, v.name, v.sku`);
  return numeric(result.rows);
}
