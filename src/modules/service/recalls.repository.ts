/**
 * Product recalls (SVC-05; task 7.15, D-182): the recalled stock still on hand, the sales that took
 * it (from the stock ledger) and who bought it. SVC-08 (D-219): its notices to the authority and
 * the public.
 */
import { eq, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { recallDisclosures, recallItems, recallNotices, recalls } from "../../db/schema";
import { inBranches, rowsOf, type SqlRow } from "../reports/report-kit";
import { openPhoneIn } from "../customers/sealed";

export type RecallRow = typeof recalls.$inferSelect;
type Branches = readonly string[] | "all";

const VARIANT_LABEL = sql`p.name || case when v.name = 'Standard' then '' else ' — ' || v.name end`;

/** A ledger row (or level) of the recall's items: its SKU and, unless every batch, its batch. */
const MATCHES_ITEM = (variant: SQL, batchId: SQL) => sql`ri.variant_id = ${variant}
  and (ri.batch_no is null or exists (select 1 from stock_batches sb
    where sb.id = ${batchId} and sb.batch_no = ri.batch_no))`;

export async function insertRecall(tx: Tx, row: typeof recalls.$inferInsert): Promise<void> {
  await tx.insert(recalls).values(row);
}

export async function insertItems(
  tx: Tx,
  rows: (typeof recallItems.$inferInsert)[],
): Promise<void> {
  await tx.insert(recallItems).values(rows);
}

export async function lockRecall(tx: Tx, id: string): Promise<RecallRow | undefined> {
  const [row] = await tx.select().from(recalls).where(eq(recalls.id, id)).for("update");
  return row;
}

export async function updateRecall(
  tx: Tx,
  id: string,
  set: Partial<typeof recalls.$inferInsert>,
): Promise<void> {
  await tx
    .update(recalls)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(recalls.id, id));
}

const RECALL_SELECT = sql`
  select r.*, ou.name as opened_name, cu.name as closed_name
  from recalls r join users ou on ou.id = r.opened_by left join users cu on cu.id = r.closed_by`;

export async function findRecall(database: DbOrTx, id: string): Promise<SqlRow | undefined> {
  const rows = await rowsOf(database, sql`${RECALL_SELECT} where r.id = ${id}::uuid`);
  return rows[0];
}

export async function listRecalls(
  database: DbOrTx,
  filter: {
    status?: string | undefined;
    variantId?: string | undefined;
    search?: string | undefined;
  },
  page: { sort: { field: string; direction: "asc" | "desc" }; limit: number; offset: number },
): Promise<{ rows: SqlRow[]; total: number }> {
  const where = sql`${filter.status ? sql`r.status = ${filter.status}::recall_status` : sql`true`}
    and ${
      filter.variantId
        ? sql`exists (select 1 from recall_items ri where ri.recall_id = r.id
            and ri.variant_id = ${filter.variantId}::uuid)`
        : sql`true`
    }
    and ${filter.search ? sql`(r.number ilike ${filter.search} or r.reason ilike ${filter.search})` : sql`true`}`;
  const order = page.sort.field === "number" ? sql`r.number` : sql`r.opened_at`;
  const direction = page.sort.direction === "asc" ? sql`asc` : sql`desc`;
  const [rows, counted] = await Promise.all([
    rowsOf(
      database,
      sql`${RECALL_SELECT} where ${where} order by ${order} ${direction}, r.id desc
        limit ${page.limit} offset ${page.offset}`,
    ),
    rowsOf(database, sql`select count(*)::int as total from recalls r where ${where}`),
  ]);
  return { rows, total: Number(counted[0]?.total ?? 0) };
}

export async function itemsOf(database: DbOrTx, recallIds: readonly string[]): Promise<SqlRow[]> {
  if (recallIds.length === 0) return [];
  return rowsOf(
    database,
    sql`select ri.recall_id::text, ri.variant_id::text, ri.batch_no, v.sku, ${VARIANT_LABEL} as name
    from recall_items ri join variants v on v.id = ri.variant_id join products p on p.id = v.product_id
    where ri.recall_id in (${sql.join(
      recallIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})
    order by v.sku, ri.batch_no nulls first`,
  );
}

/** Recalled stock on hand per item and branch. */
export async function onHand(
  database: DbOrTx,
  recallId: string,
  branchIds: Branches,
): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`select ri.variant_id::text, ri.batch_no, l.branch_id::text, b.name as branch_name,
      sum(l.qty_milli)::text as qty
    from recall_items ri
      join stock_levels l on ${MATCHES_ITEM(sql`l.variant_id`, sql`l.batch_id`)}
      join branches b on b.id = l.branch_id
    where ri.recall_id = ${recallId}::uuid and l.qty_milli > 0
      and ${inBranches(sql`l.branch_id`, branchIds)}
    group by ri.variant_id, ri.batch_no, l.branch_id, b.name
    order by b.name`,
  );
}

/** What the sales took of each item (returns not netted: the goods were in customers' hands). */
export async function soldPerItem(
  database: DbOrTx,
  recallId: string,
  branchIds: Branches,
): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`select ri.variant_id::text, ri.batch_no, coalesce(-sum(m.qty_milli), 0)::text as qty
    from recall_items ri
      join stock_movements m on m.type = 'sale' and ${MATCHES_ITEM(sql`m.variant_id`, sql`m.batch_id`)}
    where ri.recall_id = ${recallId}::uuid and ${inBranches(sql`m.branch_id`, branchIds)}
    group by ri.variant_id, ri.batch_no`,
  );
}

/** The sale lines that took recalled stock, one row per sale, SKU and batch. */
function affectedLines(recallId: string, branchIds: Branches): SQL {
  return sql`
    select m.ref_id as sale_id, m.branch_id, m.variant_id, sb.batch_no, -sum(m.qty_milli) as qty
    from recall_items ri
      join stock_movements m on m.type = 'sale' and m.ref_type = 'sale'
        and ${MATCHES_ITEM(sql`m.variant_id`, sql`m.batch_id`)}
      left join stock_batches sb on sb.id = m.batch_id
    where ri.recall_id = ${recallId}::uuid and ${inBranches(sql`m.branch_id`, branchIds)}
    group by m.ref_id, m.branch_id, m.variant_id, sb.batch_no`;
}

export async function affectedCounts(
  database: DbOrTx,
  recallId: string,
  branchIds: Branches,
): Promise<{ sales: number; customers: number; notified: number }> {
  const rows = await rowsOf(
    database,
    sql`with lines as (${affectedLines(recallId, branchIds)})
    select count(distinct l.sale_id)::int as sales, count(distinct s.customer_id)::int as customers,
      (select count(*)::int from recall_notices n where n.recall_id = ${recallId}::uuid and n.sent)
        as notified
    from lines l join sales s on s.id = l.sale_id`,
  );
  const row = rows[0];
  return {
    sales: Number(row?.sales ?? 0),
    customers: Number(row?.customers ?? 0),
    notified: Number(row?.notified ?? 0),
  };
}

export async function affectedSales(
  database: DbOrTx,
  recallId: string,
  branchIds: Branches,
  page: { direction: "asc" | "desc"; limit: number; offset: number },
): Promise<{ rows: SqlRow[]; total: number }> {
  const direction = page.direction === "asc" ? sql`asc` : sql`desc`;
  const [rows, counted] = await Promise.all([
    rowsOf(
      database,
      sql`with lines as (${affectedLines(recallId, branchIds)})
      select l.sale_id::text, s.invoice_no as sale_number, s.sold_at, l.branch_id::text,
        b.name as branch_name, c.id::text as customer_id, c.name as customer_name,
        c.phone_enc as customer_phone_enc, l.variant_id::text, v.sku, l.batch_no, l.qty::text as qty,
        exists (select 1 from recall_notices n where n.recall_id = ${recallId}::uuid
          and n.customer_id = c.id and n.sent) as notified
      from lines l
        join sales s on s.id = l.sale_id
        join branches b on b.id = l.branch_id
        join variants v on v.id = l.variant_id
        left join customers c on c.id = s.customer_id
      order by s.sold_at ${direction}, s.invoice_no, v.sku
      limit ${page.limit} offset ${page.offset}`,
    ),
    rowsOf(
      database,
      sql`with lines as (${affectedLines(recallId, branchIds)}) select count(*)::int as total from lines`,
    ),
  ]);
  return {
    rows: rows.map((row) => openPhoneIn(row, "customer_phone_enc", "customer_phone")),
    total: Number(counted[0]?.total ?? 0),
  };
}

/**
 * Buyers still to tell: customers on an affected sale with no notice sent (and, unless
 * retrying, none that failed), with the SKU and batches they bought.
 */
export async function customersToNotify(
  database: DbOrTx,
  recallId: string,
  input: { readonly retryFailed: boolean; readonly limit: number },
): Promise<{ rows: SqlRow[]; remaining: number }> {
  const pending = sql`
    with lines as (${affectedLines(recallId, "all")}),
    buyers as (
      select s.customer_id, string_agg(distinct v.sku, ', ') as skus,
        string_agg(distinct coalesce(l.batch_no, 'all'), ', ') as batches,
        min(l.branch_id::text) as branch_id
      from lines l join sales s on s.id = l.sale_id join variants v on v.id = l.variant_id
      where s.customer_id is not null
      group by s.customer_id
    )
    select b.customer_id::text, b.skus, b.batches, b.branch_id, c.name, c.phone_enc, c.email
    from buyers b join customers c on c.id = b.customer_id
    where not exists (select 1 from recall_notices n where n.recall_id = ${recallId}::uuid
      and n.customer_id = b.customer_id and (n.sent or ${!input.retryFailed}::boolean))`;
  const [rows, counted] = await Promise.all([
    rowsOf(database, sql`${pending} order by b.customer_id limit ${input.limit}`),
    rowsOf(database, sql`select count(*)::int as total from (${pending}) p`),
  ]);
  return {
    rows: rows.map((row) => openPhoneIn(row, "phone_enc", "phone")),
    remaining: Math.max(0, Number(counted[0]?.total ?? 0) - rows.length),
  };
}

export async function insertNotice(
  tx: DbOrTx,
  row: typeof recallNotices.$inferInsert,
): Promise<void> {
  await tx.insert(recallNotices).values(row);
}

export async function variantsExist(database: DbOrTx, ids: readonly string[]): Promise<number> {
  const rows = await rowsOf(
    database,
    sql`select count(*)::int as found from variants where id in (${sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})`,
  );
  return Number(rows[0]?.found ?? 0);
}

/** Managers of every branch hold recalled stock: who to tell when a recall opens. */
export async function branchesHolding(database: DbOrTx, recallId: string): Promise<string[]> {
  const rows = await rowsOf(
    database,
    sql`select distinct l.branch_id::text from recall_items ri
      join stock_levels l on ${MATCHES_ITEM(sql`l.variant_id`, sql`l.batch_id`)}
      where ri.recall_id = ${recallId}::uuid and l.qty_milli > 0`,
  );
  return rows.map((row) => String(row.branch_id));
}

/** The branch whose series numbers a business-wide recall: the first active one in view. */
export async function firstBranch(database: DbOrTx, branchIds: Branches): Promise<string | null> {
  const rows = await rowsOf(
    database,
    sql`select b.id::text from branches b where b.is_active and ${inBranches(sql`b.id`, branchIds)}
      order by b.code limit 1`,
  );
  return rows[0] ? String(rows[0].id) : null;
}

export async function insertDisclosure(
  tx: Tx,
  row: typeof recallDisclosures.$inferInsert,
): Promise<void> {
  await tx.insert(recallDisclosures).values(row);
}

export async function disclosureById(
  database: DbOrTx,
  id: string,
): Promise<{ recallId: string } | undefined> {
  const [row] = await database
    .select({ recallId: recallDisclosures.recallId })
    .from(recallDisclosures)
    .where(eq(recallDisclosures.id, id));
  return row;
}

export async function disclosuresOf(database: DbOrTx, recallId: string): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`select d.*, u.name as created_name from recall_disclosures d
      join users u on u.id = d.created_by
      where d.recall_id = ${recallId}::uuid order by d.made_at, d.created_at`,
  );
}

/** SVC-08: open recalls past their authority-notice time with no authority notice, not yet alerted. */
export async function authorityNoticeOverdue(database: DbOrTx, now: Date): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`select r.id::text, r.number, r.authority_notice_due_at from recalls r
      where r.status = 'open' and r.authority_alerted_at is null
        and r.authority_notice_due_at < ${now}
        and not exists (select 1 from recall_disclosures d
          where d.recall_id = r.id and d.kind = 'authority')
      order by r.authority_notice_due_at`,
  );
}
