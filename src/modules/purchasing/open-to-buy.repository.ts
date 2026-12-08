/** PUR-15 (D-194): queries for open-to-buy budgets. */
import { and, asc, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { categories, otbBudgets } from "../../db/schema";
import { num, rowsOf } from "../reports/report-kit";

export type BudgetRow = typeof otbBudgets.$inferSelect;

/** The category and every category below it, as SQL (all goods when null). */
function categoryFilter(categoryId: string | null): SQL {
  if (categoryId === null) return sql`true`;
  return sql`p.category_id in (
    with recursive tree as (
      select id from categories where id = ${categoryId}::uuid
      union all select c.id from categories c join tree on c.parent_id = tree.id
    ) select id from tree)`;
}

function branchFilter(column: SQL, branchId: string | null): SQL {
  return branchId === null ? sql`true` : sql`${column} = ${branchId}::uuid`;
}

/** What a budget's scope has spent in its month. */
export async function spentOf(
  database: DbOrTx,
  budget: { period: string; branchId: string | null; categoryId: string | null },
): Promise<{ orderedPaisa: number; receivedDirectPaisa: number }> {
  const [row] = await rowsOf(
    database,
    sql`select
      coalesce((select sum(case when po.status = 'closed'
          then (i.received_milli::bigint * i.cost_paisa + 500) / 1000
          else i.line_total_paisa end)
        from purchase_order_items i
        join purchase_orders po on po.id = i.purchase_order_id
        join variants v on v.id = i.variant_id join products p on p.id = v.product_id
        where po.status in ('approved', 'partial', 'received', 'closed')
          and to_char(po.order_date, 'YYYY-MM') = ${budget.period}
          and ${branchFilter(sql`po.branch_id`, budget.branchId)}
          and ${categoryFilter(budget.categoryId)}), 0)::text as ordered,
      coalesce((select sum(i.line_total_paisa)
        from goods_receipt_items i
        join goods_receipts gr on gr.id = i.goods_receipt_id
        join variants v on v.id = i.variant_id join products p on p.id = v.product_id
        where gr.status = 'posted' and gr.purchase_order_id is null
          and to_char(gr.business_date, 'YYYY-MM') = ${budget.period}
          and ${branchFilter(sql`gr.branch_id`, budget.branchId)}
          and ${categoryFilter(budget.categoryId)}), 0)::text as received`,
  );
  return { orderedPaisa: num(row?.ordered), receivedDirectPaisa: num(row?.received) };
}

/** An order's lines in a category (and those below it), at their line totals. */
export async function orderAmountIn(
  database: DbOrTx,
  orderId: string,
  categoryId: string | null,
): Promise<number> {
  const [row] = await rowsOf(
    database,
    sql`select coalesce(sum(i.line_total_paisa), 0)::text as amount
      from purchase_order_items i
      join variants v on v.id = i.variant_id join products p on p.id = v.product_id
      where i.purchase_order_id = ${orderId}::uuid and ${categoryFilter(categoryId)}`,
  );
  return num(row?.amount);
}

/** The budgets of a month that cover a branch (its own and the company-wide ones). */
export async function budgetsCovering(
  database: DbOrTx,
  period: string,
  branchId: string,
): Promise<BudgetRow[]> {
  return database
    .select()
    .from(otbBudgets)
    .where(
      and(
        eq(otbBudgets.period, period),
        or(isNull(otbBudgets.branchId), eq(otbBudgets.branchId, branchId)),
      ),
    );
}

export async function findBudget(database: DbOrTx, id: string): Promise<BudgetRow | undefined> {
  const [row] = await database.select().from(otbBudgets).where(eq(otbBudgets.id, id));
  return row;
}

export async function lockBudget(tx: Tx, id: string): Promise<BudgetRow | undefined> {
  const [row] = await tx.select().from(otbBudgets).where(eq(otbBudgets.id, id)).for("update");
  return row;
}

export async function listBudgets(
  database: DbOrTx,
  where: SQL | undefined,
  order: SQL,
  window: { readonly limit: number; readonly offset: number },
): Promise<{ rows: BudgetRow[]; total: number }> {
  const [rows, totals] = await Promise.all([
    database
      .select()
      .from(otbBudgets)
      .where(where)
      .orderBy(order, asc(otbBudgets.id))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ count: sql<number>`count(*)::int` })
      .from(otbBudgets)
      .where(where),
  ]);
  return { rows, total: totals[0]?.count ?? 0 };
}

export async function insertBudget(
  tx: Tx,
  row: typeof otbBudgets.$inferInsert,
): Promise<BudgetRow> {
  const [inserted] = await tx.insert(otbBudgets).values(row).returning();
  if (!inserted) throw new Error("budget insert returned nothing");
  return inserted;
}

export async function updateBudget(
  tx: Tx,
  id: string,
  changes: Partial<typeof otbBudgets.$inferInsert>,
): Promise<void> {
  await tx
    .update(otbBudgets)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(otbBudgets.id, id));
}

export async function categoryRefs(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, { id: string; name: string }>> {
  if (ids.length === 0) return new Map();
  const rows = await database
    .select({ id: categories.id, name: categories.name })
    .from(categories)
    .where(inArray(categories.id, [...new Set(ids)]));
  return new Map(rows.map((row) => [row.id, row]));
}
