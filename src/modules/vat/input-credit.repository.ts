import type { VatAdjustmentKind, VatAdjustmentReason } from "@supershop/shared";
import { and, desc, eq, gte, lte, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { branches, goodsReceipts, suppliers, users, vatAdjustments } from "../../db/schema";

function branchFilter(column: SQL, branchIds: readonly string[] | "all"): SQL {
  if (branchIds === "all") return sql`true`;
  if (branchIds.length === 0) return sql`false`;
  return sql`${column} in (${sql.join(
    branchIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )})`;
}

export type InputCreditSourceRow = {
  id: string;
  number: string | null;
  business_date: string;
  branch_id: string;
  branch_code: string;
  branch_name: string;
  supplier_id: string;
  supplier_code: string;
  supplier_name: string;
  supplier_invoice_no: string | null;
  supplier_invoice_date: string | null;
  mushak_no: string | null;
  mushak_date: string | null;
  supplier_bin: string | null;
  supplier_bin_status: string;
  vat_claimable: boolean;
  total: string;
  vat: string;
  returned_total: string;
  returned_vat: string;
  payments: { method: string; date: string; amount: number }[];
  adjustments: {
    id: string;
    number: string;
    kind: VatAdjustmentKind;
    reason: VatAdjustmentReason;
    vatPaisa: number;
    businessDate: string;
  }[];
};

/** Posted purchases that carry VAT, with their returns, payments and VAT adjustments. */
export async function inputCreditSources(
  database: DbOrTx,
  scope: {
    branchIds: readonly string[] | "all";
    from: string;
    to: string;
    receiptId?: string | undefined;
  },
): Promise<InputCreditSourceRow[]> {
  const result = await database.execute<InputCreditSourceRow>(sql`
    select g.id, g.number, g.business_date::text, g.branch_id, b.code as branch_code,
      b.name as branch_name, s.id as supplier_id, s.code as supplier_code, s.name as supplier_name,
      g.supplier_invoice_no, g.supplier_invoice_date::text, g.mushak_no, g.mushak_date::text,
      g.supplier_bin, g.supplier_bin_status::text, g.vat_claimable,
      g.total_paisa::text as total, g.vat_paisa::text as vat,
      coalesce((select sum(r.total_paisa) from purchase_returns r
        where r.goods_receipt_id = g.id and r.status = 'posted'), 0)::text as returned_total,
      coalesce((select sum(r.vat_paisa) from purchase_returns r
        where r.goods_receipt_id = g.id and r.status = 'posted'), 0)::text as returned_vat,
      coalesce((select json_agg(json_build_object('method', p.method, 'date', p.business_date,
          'amount', a.amount_paisa) order by p.business_date)
        from supplier_payment_allocations a join supplier_payments p on p.id = a.supplier_payment_id
        where a.goods_receipt_id = g.id and p.voided_at is null), '[]'::json) as payments,
      coalesce((select json_agg(json_build_object('id', v.id, 'number', v.number, 'kind', v.kind,
          'reason', v.reason, 'vatPaisa', v.vat_paisa, 'businessDate', v.business_date)
          order by v.created_at)
        from vat_adjustments v where v.goods_receipt_id = g.id), '[]'::json) as adjustments
    from goods_receipts g
    join branches b on b.id = g.branch_id
    join suppliers s on s.id = g.supplier_id
    where g.status = 'posted' and g.vat_paisa > 0
      and g.business_date between ${scope.from}::date and ${scope.to}::date
      and ${branchFilter(sql`g.branch_id`, scope.branchIds)}
      ${scope.receiptId ? sql`and g.id = ${scope.receiptId}` : sql``}
    order by g.business_date desc, g.number desc`);
  return result.rows;
}

export async function lockReceipt(database: DbOrTx, receiptId: string): Promise<void> {
  await database.execute(sql`select 1 from goods_receipts where id = ${receiptId} for update`);
}

export async function insertAdjustment(
  database: DbOrTx,
  values: typeof vatAdjustments.$inferInsert,
): Promise<void> {
  await database.insert(vatAdjustments).values(values);
}

const adjustmentSelect = (database: DbOrTx) =>
  database
    .select({
      adjustment: vatAdjustments,
      branch: { id: branches.id, code: branches.code, name: branches.name },
      receiptNumber: goodsReceipts.number,
      supplier: { id: suppliers.id, name: suppliers.name },
      creatorName: users.name,
    })
    .from(vatAdjustments)
    .innerJoin(branches, eq(branches.id, vatAdjustments.branchId))
    .innerJoin(goodsReceipts, eq(goodsReceipts.id, vatAdjustments.goodsReceiptId))
    .innerJoin(suppliers, eq(suppliers.id, goodsReceipts.supplierId))
    .leftJoin(users, eq(users.id, vatAdjustments.createdBy));

export type VatAdjustmentView = Awaited<ReturnType<typeof adjustmentSelect>>[number];

export async function findAdjustment(
  database: DbOrTx,
  id: string,
): Promise<VatAdjustmentView | undefined> {
  const [row] = await adjustmentSelect(database).where(eq(vatAdjustments.id, id));
  return row;
}

export async function listAdjustments(
  database: DbOrTx,
  filters: {
    branchIds: readonly string[] | "all";
    from?: string | undefined;
    to?: string | undefined;
    kind?: VatAdjustmentKind | undefined;
  },
  page: { limit: number; offset: number; descending: boolean },
) {
  const where = and(
    branchFilter(sql`${vatAdjustments.branchId}`, filters.branchIds),
    filters.from ? gte(vatAdjustments.businessDate, filters.from) : undefined,
    filters.to ? lte(vatAdjustments.businessDate, filters.to) : undefined,
    filters.kind ? eq(vatAdjustments.kind, filters.kind) : undefined,
  );
  const order = page.descending
    ? [desc(vatAdjustments.businessDate), desc(vatAdjustments.createdAt)]
    : [vatAdjustments.businessDate, vatAdjustments.createdAt];
  const rows = await adjustmentSelect(database)
    .where(where)
    .orderBy(...order)
    .limit(page.limit)
    .offset(page.offset);
  const total = await database.$count(vatAdjustments, where);
  return { rows, total };
}

/** Adjustment totals by kind for a period (the monthly summary and the 9.1 return). */
export async function adjustmentTotals(
  database: DbOrTx,
  scope: { branchIds: readonly string[] | "all"; from: string; to: string },
) {
  const result = await database.execute<{ kind: VatAdjustmentKind; reason: string; vat: string }>(
    sql`
    select kind, reason::text, coalesce(sum(vat_paisa), 0)::text as vat from vat_adjustments
    where business_date between ${scope.from}::date and ${scope.to}::date
      and ${branchFilter(sql`branch_id`, scope.branchIds)}
    group by kind, reason`,
  );
  return result.rows;
}
