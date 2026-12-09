import type { SalesRegisterDocumentType } from "@supershop/shared";
import { and, asc, desc, eq, gte, inArray, lte, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { branches, business, users, vatNotes } from "../../db/schema";
import { openAddressLine } from "../customers/sealed";

export interface VatScope {
  readonly branchIds: readonly string[] | "all";
  readonly from: string;
  readonly to: string;
}

function branchFilter(column: SQL, branchIds: readonly string[] | "all"): SQL {
  if (branchIds === "all") return sql`true`;
  if (branchIds.length === 0) return sql`false`;
  return sql`${column} in (${sql.join(
    branchIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )})`;
}

/**
 * A legal entity's name and BIN as printed on documents: the main entity's are the business
 * profile's (alias `bz` must be the business row).
 */
function entityName(alias: SQL): SQL {
  return sql`case when ${alias}.is_default then coalesce(bz.name, ${alias}.name) else ${alias}.name end`;
}

function entityBin(alias: SQL): SQL {
  return sql`case when ${alias}.is_default then bz.bin else ${alias}.bin end`;
}

/** One row per document and VAT rate: sales (+ charges) positive, returns negative. */
function salesRegisterSql(scope: VatScope): SQL {
  const saleBranch = branchFilter(sql`s.branch_id`, scope.branchIds);
  const returnBranch = branchFilter(sql`r.branch_id`, scope.branchIds);
  const transferBranch = branchFilter(sql`t.from_branch_id`, scope.branchIds);
  const adBillBranch = branchFilter(sql`ab.branch_id`, scope.branchIds);
  return sql`
    select 'sale' as kind, 'sale' as document_type, s.id as document_id, s.invoice_no as document_number,
      null::text as original_invoice_no, s.business_date::text as business_date, s.branch_id,
      s.buyer_name, s.buyer_bin, x.rate as vat_rate_bp, x.exempt,
      sum(x.amount - x.vat)::bigint as taxable, sum(x.vat)::bigint as vat, sum(x.amount)::bigint as total
    from sales s
    join (
      select i.sale_id, i.sold_at, i.vat_rate_bp as rate, i.vat_exempt as exempt,
        i.net_paisa as amount, i.vat_paisa as vat
      from sale_items i
      union all
      select c.sale_id, c.sale_sold_at, c.vat_rate_bp, false, c.amount_paisa, c.vat_paisa
      from sale_charges c
    ) x on x.sale_id = s.id and x.sold_at = s.sold_at
    where s.status = 'completed' and s.business_date between ${scope.from}::date and ${scope.to}::date
      and ${saleBranch}
    group by s.id, s.invoice_no, s.business_date, s.branch_id, s.buyer_name, s.buyer_bin, x.rate, x.exempt
    union all
    select 'return', 'sale_return', r.id, r.number, s.invoice_no, r.business_date::text, r.branch_id,
      s.buyer_name, s.buyer_bin, i.vat_rate_bp, i.vat_exempt,
      -sum(ri.amount_paisa - ri.vat_paisa)::bigint, -sum(ri.vat_paisa)::bigint, -sum(ri.amount_paisa)::bigint
    from sale_returns r
    join sale_return_items ri on ri.sale_return_id = r.id
    join sale_items i on i.id = ri.sale_item_id and i.sold_at = ri.sale_item_sold_at
    join sales s on s.id = r.original_sale_id and s.sold_at = r.original_sold_at
    where r.business_date between ${scope.from}::date and ${scope.to}::date and ${returnBranch}
    group by r.id, r.number, s.invoice_no, r.business_date, r.branch_id, s.buyer_name, s.buyer_bin,
      i.vat_rate_bp, i.vat_exempt
    union all
    -- D-159 (Q-ORG13): sales to the owner's other legal entities, on the seller's Mushak-6.3.
    select 'sale', 'transfer', t.id, t.invoice_no, null::text, t.dispatch_date::text, t.from_branch_id,
      ${entityName(sql`be`)}, ${entityBin(sql`be`)}, ti.vat_rate_bp, false,
      sum(ti.net_paisa)::bigint, sum(ti.vat_paisa)::bigint, sum(ti.net_paisa + ti.vat_paisa)::bigint
    from transfers t
    join transfer_items ti on ti.transfer_id = t.id and ti.dispatched_milli > 0
    join legal_entities be on be.id = t.buyer_entity_id
    cross join (select name, bin from business limit 1) bz
    where t.invoice_no is not null
      and t.dispatch_date between ${scope.from}::date and ${scope.to}::date and ${transferBranch}
    group by t.id, t.invoice_no, t.dispatch_date, t.from_branch_id, be.is_default, be.name, be.bin,
      bz.name, bz.bin, ti.vat_rate_bp
    union all
    -- ADS-02 (D-225): advertising service billed to suppliers (Mushak-6.3), and cancellations.
    select 'sale', 'ad_bill', ab.id, ab.number, null::text, ab.business_date::text, ab.branch_id,
      sp.name, sp.bin, ab.vat_rate_bp, false,
      ab.net_paisa::bigint, ab.vat_paisa::bigint, ab.total_paisa::bigint
    from ad_booking_bills ab
    join suppliers sp on sp.id = ab.supplier_id
    where ab.business_date between ${scope.from}::date and ${scope.to}::date and ${adBillBranch}
    union all
    select 'return', 'ad_bill', ab.id, ab.number, ab.number, ab.cancel_business_date::text, ab.branch_id,
      sp.name, sp.bin, ab.vat_rate_bp, false,
      -ab.net_paisa::bigint, -ab.vat_paisa::bigint, -ab.total_paisa::bigint
    from ad_booking_bills ab
    join suppliers sp on sp.id = ab.supplier_id
    where ab.status = 'cancelled'
      and ab.cancel_business_date between ${scope.from}::date and ${scope.to}::date
      and ${adBillBranch}`;
}

/** Posted receipts positive, posted purchase returns negative. */
function purchaseRegisterSql(scope: VatScope): SQL {
  const receiptBranch = branchFilter(sql`g.branch_id`, scope.branchIds);
  const returnBranch = branchFilter(sql`p.branch_id`, scope.branchIds);
  const settlementBranch = branchFilter(sql`c.branch_id`, scope.branchIds);
  const transferBranch = branchFilter(sql`t.to_branch_id`, scope.branchIds);
  return sql`
    select 'receipt' as kind, g.id as document_id, g.number as document_number,
      g.business_date::text as business_date, g.branch_id, g.supplier_id,
      coalesce(g.mushak_bin, g.supplier_bin) as supplier_bin, g.supplier_invoice_no, g.mushak_no,
      g.mushak_date::text as mushak_date, coalesce(g.vat_claimable, false) as vat_claimable,
      (g.total_paisa - g.vat_paisa)::bigint as taxable, g.vat_paisa::bigint as vat, g.total_paisa::bigint as total
    from goods_receipts g
    where g.status = 'posted' and g.business_date between ${scope.from}::date and ${scope.to}::date
      and ${receiptBranch}
    union all
    select 'return', p.id, p.number, p.business_date::text, p.branch_id, p.supplier_id,
      coalesce(g.mushak_bin, g.supplier_bin), g.supplier_invoice_no, g.mushak_no, g.mushak_date::text,
      coalesce(g.vat_claimable, false),
      -(p.total_paisa - p.vat_paisa)::bigint, -p.vat_paisa::bigint, -p.total_paisa::bigint
    from purchase_returns p
    left join goods_receipts g on g.id = p.goods_receipt_id
    where p.status = 'posted' and p.business_date between ${scope.from}::date and ${scope.to}::date
      and ${returnBranch}
    union all
    -- D-159 (Q-SRM2): consignment goods are bought when settled, with the supplier's Mushak-6.3.
    select 'receipt', c.id, c.number, (c.created_at at time zone 'Asia/Dhaka')::date::text,
      c.branch_id, c.supplier_id, c.mushak_bin, c.mushak_no, c.mushak_no, c.mushak_date::text,
      c.vat_claimable, c.amount_paisa::bigint, c.vat_paisa::bigint,
      (c.amount_paisa + c.vat_paisa)::bigint
    from consignment_settlements c
    where (c.created_at at time zone 'Asia/Dhaka')::date between ${scope.from}::date and ${scope.to}::date
      and ${settlementBranch}
    union all
    -- D-159 (Q-ORG13): goods bought from the owner's other legal entities (the "supplier" is the
    -- selling entity), on its Mushak-6.3, from the day it was issued.
    select 'receipt', t.id, t.number, t.dispatch_date::text, t.to_branch_id, t.seller_entity_id,
      ${entityBin(sql`se`)}, t.invoice_no, t.invoice_no, t.dispatch_date::text,
      coalesce(t.vat_claimable, false), t.taxable_paisa::bigint, t.vat_paisa::bigint,
      t.total_paisa::bigint
    from transfers t
    join legal_entities se on se.id = t.seller_entity_id
    cross join (select name, bin from business limit 1) bz
    where t.invoice_no is not null
      and t.dispatch_date between ${scope.from}::date and ${scope.to}::date and ${transferBranch}`;
}

export type SalesRegisterRow = {
  kind: "sale" | "return";
  document_type: SalesRegisterDocumentType;
  document_id: string;
  document_number: string;
  original_invoice_no: string | null;
  business_date: string;
  branch_id: string;
  branch_code: string;
  branch_name: string;
  buyer_name: string | null;
  buyer_bin: string | null;
  vat_rate_bp: number;
  exempt: boolean;
  taxable: string;
  vat: string;
  total: string;
};

export type RegisterTotalsRow = {
  rows: number;
  taxable: string;
  vat: string;
  total: string;
};

export async function salesRegister(
  database: DbOrTx,
  scope: VatScope,
  page: { limit: number; offset: number; descending: boolean },
) {
  const inner = salesRegisterSql(scope);
  const direction = page.descending ? sql`desc` : sql`asc`;
  const rows = await database.execute<SalesRegisterRow>(sql`
    select reg.*, b.code as branch_code, b.name as branch_name
    from (${inner}) reg join branches b on b.id = reg.branch_id
    order by reg.business_date ${direction}, reg.document_number ${direction}, reg.vat_rate_bp
    limit ${page.limit} offset ${page.offset}`);
  const [totals] = (
    await database.execute<RegisterTotalsRow>(sql`
      select count(*)::int as rows, coalesce(sum(taxable), 0)::text as taxable,
        coalesce(sum(vat), 0)::text as vat, coalesce(sum(total), 0)::text as total
      from (${inner}) reg`)
  ).rows;
  return { rows: rows.rows, totals };
}

export type PurchaseRegisterRow = {
  kind: "receipt" | "return";
  document_id: string;
  document_number: string | null;
  business_date: string;
  branch_id: string;
  branch_code: string;
  branch_name: string;
  supplier_id: string;
  supplier_code: string;
  supplier_name: string;
  supplier_bin: string | null;
  supplier_invoice_no: string | null;
  mushak_no: string | null;
  mushak_date: string | null;
  vat_claimable: boolean;
  taxable: string;
  vat: string;
  total: string;
};

export async function purchaseRegister(
  database: DbOrTx,
  scope: VatScope,
  page: { limit: number; offset: number; descending: boolean },
) {
  const inner = purchaseRegisterSql(scope);
  const direction = page.descending ? sql`desc` : sql`asc`;
  const rows = await database.execute<PurchaseRegisterRow>(sql`
    select reg.*, b.code as branch_code, b.name as branch_name,
      coalesce(sp.code, le.code) as supplier_code,
      coalesce(sp.name, ${entityName(sql`le`)}) as supplier_name
    from (${inner}) reg
    join branches b on b.id = reg.branch_id
    left join suppliers sp on sp.id = reg.supplier_id
    left join legal_entities le on le.id = reg.supplier_id
    cross join (select name, bin from business limit 1) bz
    order by reg.business_date ${direction}, reg.document_number ${direction} nulls last
    limit ${page.limit} offset ${page.offset}`);
  const [totals] = (
    await database.execute<RegisterTotalsRow>(sql`
      select count(*)::int as rows, coalesce(sum(taxable), 0)::text as taxable,
        coalesce(sum(vat), 0)::text as vat, coalesce(sum(total), 0)::text as total
      from (${inner}) reg`)
  ).rows;
  return { rows: rows.rows, totals };
}

export type OutputByRateRow = {
  kind: "sale" | "return";
  vat_rate_bp: number;
  exempt: boolean;
  taxable: string;
  vat: string;
  total: string;
};

export async function outputByRate(database: DbOrTx, scope: VatScope) {
  const result = await database.execute<OutputByRateRow>(sql`
    select kind, vat_rate_bp, exempt, sum(taxable)::text as taxable, sum(vat)::text as vat,
      sum(total)::text as total
    from (${salesRegisterSql(scope)}) reg
    group by kind, vat_rate_bp, exempt
    order by vat_rate_bp desc`);
  return result.rows;
}

export type InputRow = {
  kind: "receipt" | "return";
  vat_claimable: boolean;
  taxable: string;
  vat: string;
};

export async function inputTotals(database: DbOrTx, scope: VatScope) {
  const result = await database.execute<InputRow>(sql`
    select kind, vat_claimable, sum(taxable)::text as taxable, sum(vat)::text as vat
    from (${purchaseRegisterSql(scope)}) reg
    group by kind, vat_claimable`);
  return result.rows;
}

export async function vatRegistered(database: DbOrTx): Promise<boolean> {
  const [row] = await database.select({ value: business.vatRegistered }).from(business).limit(1);
  return row?.value ?? false;
}

// ---------------------------------------------------------------------------------------------
// Notes

export type VatNoteRow = typeof vatNotes.$inferSelect;

export async function findNote(database: DbOrTx, id: string) {
  const [row] = await database.select().from(vatNotes).where(eq(vatNotes.id, id));
  return row;
}

export async function noteOfSource(
  database: DbOrTx,
  sourceType: VatNoteRow["sourceType"],
  sourceId: string,
) {
  const [row] = await database
    .select()
    .from(vatNotes)
    .where(and(eq(vatNotes.sourceType, sourceType), eq(vatNotes.sourceId, sourceId)));
  return row;
}

export async function insertNote(tx: Tx, row: typeof vatNotes.$inferInsert) {
  await tx.insert(vatNotes).values(row);
}

function noteSelect(database: DbOrTx) {
  return database
    .select({
      note: vatNotes,
      branch: { id: branches.id, code: branches.code, name: branches.name },
      creatorName: users.name,
      sourceNumber: sql<string | null>`case ${vatNotes.sourceType}
        when 'sale_return' then (select number from sale_returns where id = ${vatNotes.sourceId})
        else (select number from purchase_returns where id = ${vatNotes.sourceId}) end`,
    })
    .from(vatNotes)
    .innerJoin(branches, eq(branches.id, vatNotes.branchId))
    .leftJoin(users, eq(users.id, vatNotes.createdBy));
}

export type VatNoteView = NonNullable<Awaited<ReturnType<typeof noteView>>>;

export async function noteView(database: DbOrTx, id: string) {
  const [row] = await noteSelect(database).where(eq(vatNotes.id, id));
  return row;
}

export async function listNotes(
  database: DbOrTx,
  filters: {
    branchIds: readonly string[] | "all";
    kind?: VatNoteRow["kind"] | undefined;
    from?: string | undefined;
    to?: string | undefined;
  },
  page: { limit: number; offset: number; field: "businessDate" | "createdAt"; descending: boolean },
) {
  const where = and(
    filters.branchIds === "all"
      ? undefined
      : filters.branchIds.length === 0
        ? sql`false`
        : inArray(vatNotes.branchId, [...filters.branchIds]),
    filters.kind ? eq(vatNotes.kind, filters.kind) : undefined,
    filters.from ? gte(vatNotes.businessDate, filters.from) : undefined,
    filters.to ? lte(vatNotes.businessDate, filters.to) : undefined,
  );
  const column = page.field === "businessDate" ? vatNotes.businessDate : vatNotes.createdAt;
  const rows = await noteSelect(database)
    .where(where)
    .orderBy(page.descending ? desc(column) : asc(column), desc(vatNotes.id))
    .limit(page.limit)
    .offset(page.offset);
  const [count] = await database
    .select({ total: sql<number>`count(*)::int` })
    .from(vatNotes)
    .where(where);
  return { rows, total: count?.total ?? 0 };
}

export async function countNotes(database: DbOrTx, scope: VatScope) {
  const result = await database.execute<{ kind: VatNoteRow["kind"]; n: number }>(sql`
    select kind, count(*)::int as n from vat_notes
    where business_date between ${scope.from}::date and ${scope.to}::date
      and ${branchFilter(sql`branch_id`, scope.branchIds)}
    group by kind`);
  return result.rows;
}

/** What a sale return's credit note says, by rate. */
export async function saleReturnForNote(database: DbOrTx, id: string) {
  const result = await database.execute<{
    id: string;
    number: string;
    branch_id: string;
    business_date: string;
    reason: string;
    invoice_no: string;
    sale_date: string;
    buyer_name: string | null;
    buyer_bin: string | null;
    buyer_address: string | null;
    customer_name: string | null;
    customer_address_enc: string | null;
    vat_rate_bp: number;
    taxable: string;
    vat: string;
  }>(sql`
    select r.id, r.number, r.branch_id, r.business_date::text, r.reason, s.invoice_no,
      s.business_date::text as sale_date, s.buyer_name, s.buyer_bin, s.buyer_address,
      c.name as customer_name,
      (select a.line_enc from customer_addresses a where a.customer_id = c.id
        order by a.is_default desc, a.created_at limit 1) as customer_address_enc,
      i.vat_rate_bp, sum(ri.amount_paisa - ri.vat_paisa)::text as taxable, sum(ri.vat_paisa)::text as vat
    from sale_returns r
    join sales s on s.id = r.original_sale_id and s.sold_at = r.original_sold_at
    left join customers c on c.id = r.customer_id
    join sale_return_items ri on ri.sale_return_id = r.id
    join sale_items i on i.id = ri.sale_item_id and i.sold_at = ri.sale_item_sold_at
    where r.id = ${id}
    group by r.id, s.id, s.sold_at, c.id, c.name, i.vat_rate_bp
    order by i.vat_rate_bp desc`);
  // The customer's address is sealed (CUS-12).
  return result.rows.map(({ customer_address_enc: sealed, ...row }) => ({
    ...row,
    customer_address: openAddressLine(sealed, null),
  }));
}

/** What a purchase return's debit note says (one rate line: the receipt lines' VAT share). */
export async function purchaseReturnForNote(database: DbOrTx, id: string) {
  const result = await database.execute<{
    id: string;
    number: string | null;
    status: string;
    branch_id: string;
    business_date: string;
    reason: string;
    supplier_name: string;
    supplier_bin: string | null;
    supplier_address: string | null;
    supplier_invoice_no: string | null;
    receipt_date: string | null;
    total: string;
    vat: string;
  }>(sql`
    select p.id, p.number, p.status, p.branch_id, p.business_date::text, p.reason::text,
      sp.name as supplier_name, coalesce(g.mushak_bin, g.supplier_bin, sp.bin) as supplier_bin,
      sp.address as supplier_address,
      coalesce(g.mushak_no, g.supplier_invoice_no) as supplier_invoice_no,
      coalesce(g.mushak_date, g.supplier_invoice_date, g.business_date)::text as receipt_date,
      p.total_paisa::text as total, p.vat_paisa::text as vat
    from purchase_returns p
    join suppliers sp on sp.id = p.supplier_id
    left join goods_receipts g on g.id = p.goods_receipt_id
    where p.id = ${id}`);
  return result.rows[0];
}

/** Returns with VAT and no note yet. */
export async function noteCandidates(
  database: DbOrTx,
  sourceType: VatNoteRow["sourceType"],
  scope: {
    branchIds: readonly string[] | "all";
    from?: string | undefined;
    to?: string | undefined;
  },
) {
  const from = scope.from ?? "2000-01-01";
  const to = scope.to ?? "2999-12-31";
  if (sourceType === "sale_return") {
    const result = await database.execute<{
      id: string;
      number: string;
      business_date: string;
      branch_id: string;
      branch_code: string;
      branch_name: string;
      party_name: string | null;
      total: string;
      vat: string;
    }>(sql`
      select r.id, r.number, r.business_date::text, r.branch_id, b.code as branch_code,
        b.name as branch_name, coalesce(s.buyer_name, c.name) as party_name,
        r.amount_paisa::text as total, r.vat_paisa::text as vat
      from sale_returns r
      join branches b on b.id = r.branch_id
      join sales s on s.id = r.original_sale_id and s.sold_at = r.original_sold_at
      left join customers c on c.id = r.customer_id
      where r.vat_paisa > 0 and r.business_date between ${from}::date and ${to}::date
        and ${branchFilter(sql`r.branch_id`, scope.branchIds)}
        and not exists (select 1 from vat_notes n where n.source_type = 'sale_return' and n.source_id = r.id)
      order by r.business_date, r.number
      limit 500`);
    return result.rows;
  }
  const result = await database.execute<{
    id: string;
    number: string | null;
    business_date: string;
    branch_id: string;
    branch_code: string;
    branch_name: string;
    party_name: string | null;
    total: string;
    vat: string;
  }>(sql`
    select p.id, p.number, p.business_date::text, p.branch_id, b.code as branch_code,
      b.name as branch_name, sp.name as party_name, p.total_paisa::text as total,
      p.vat_paisa::text as vat
    from purchase_returns p
    join branches b on b.id = p.branch_id
    join suppliers sp on sp.id = p.supplier_id
    where p.status = 'posted' and p.vat_paisa > 0
      and p.business_date between ${from}::date and ${to}::date
      and ${branchFilter(sql`p.branch_id`, scope.branchIds)}
      and not exists (select 1 from vat_notes n where n.source_type = 'purchase_return' and n.source_id = p.id)
    order by p.business_date, p.number
    limit 500`);
  return result.rows;
}

/** D-159 (Q-SRM1): a settled price-difference claim and the receipt it corrects (Mushak-6.8). */
export async function supplierClaimForNote(database: DbOrTx, id: string) {
  const result = await database.execute<{
    id: string;
    number: string | null;
    status: string;
    branch_id: string;
    description: string;
    supplier_name: string;
    supplier_bin: string | null;
    supplier_address: string | null;
    supplier_invoice_no: string | null;
    receipt_date: string | null;
    accepted: string | null;
    vat: string | null;
  }>(sql`
    select c.id, c.number, c.status::text, c.branch_id, c.description,
      sp.name as supplier_name, coalesce(g.mushak_bin, g.supplier_bin, sp.bin) as supplier_bin,
      sp.address as supplier_address,
      coalesce(g.mushak_no, g.supplier_invoice_no) as supplier_invoice_no,
      coalesce(g.mushak_date, g.supplier_invoice_date, g.business_date)::text as receipt_date,
      c.accepted_paisa::text as accepted, c.vat_paisa::text as vat
    from supplier_claims c
    join suppliers sp on sp.id = c.supplier_id
    left join goods_receipts g on c.ref_type = 'goods_receipt' and g.id = c.ref_id
    where c.id = ${id}`);
  return result.rows[0];
}
