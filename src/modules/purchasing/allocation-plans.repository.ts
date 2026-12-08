/** PUR-15 (D-194): queries for allocation plans. */
import { and, asc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { allocationPlanLines, allocationPlans, branches, transfers } from "../../db/schema";
import { num, rowsOf } from "../reports/report-kit";

export type PlanRow = typeof allocationPlans.$inferSelect;
export type PlanLineRow = typeof allocationPlanLines.$inferSelect;
export type PlanLineInsert = typeof allocationPlanLines.$inferInsert;

export async function findPlan(database: DbOrTx, id: string): Promise<PlanRow | undefined> {
  const [row] = await database.select().from(allocationPlans).where(eq(allocationPlans.id, id));
  return row;
}

export async function lockPlan(tx: Tx, id: string): Promise<PlanRow | undefined> {
  const [row] = await tx
    .select()
    .from(allocationPlans)
    .where(eq(allocationPlans.id, id))
    .for("update");
  return row;
}

export async function listPlans(
  database: DbOrTx,
  where: SQL | undefined,
  order: SQL,
  window: { readonly limit: number; readonly offset: number },
): Promise<{ rows: PlanRow[]; total: number }> {
  const [rows, totals] = await Promise.all([
    database
      .select()
      .from(allocationPlans)
      .where(where)
      .orderBy(order, asc(allocationPlans.id))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ count: sql<number>`count(*)::int` })
      .from(allocationPlans)
      .where(where),
  ]);
  return { rows, total: totals[0]?.count ?? 0 };
}

export async function insertPlan(
  tx: Tx,
  row: typeof allocationPlans.$inferInsert,
  lines: readonly PlanLineInsert[],
): Promise<void> {
  await tx.insert(allocationPlans).values(row);
  await tx.insert(allocationPlanLines).values([...lines]);
}

/** A draft's lines are replaced as a whole. */
export async function replaceLines(
  tx: Tx,
  planId: string,
  lines: readonly PlanLineInsert[],
): Promise<void> {
  await tx.delete(allocationPlanLines).where(eq(allocationPlanLines.planId, planId));
  await tx.insert(allocationPlanLines).values([...lines]);
}

export async function updatePlan(
  tx: Tx,
  id: string,
  changes: Partial<typeof allocationPlans.$inferInsert>,
): Promise<void> {
  await tx
    .update(allocationPlans)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(allocationPlans.id, id));
}

export async function setLineTransfer(
  tx: Tx,
  planId: string,
  toBranchId: string,
  transferId: string,
): Promise<void> {
  await tx
    .update(allocationPlanLines)
    .set({ transferId })
    .where(
      and(eq(allocationPlanLines.planId, planId), eq(allocationPlanLines.toBranchId, toBranchId)),
    );
}

export async function linesOf(database: DbOrTx, planIds: readonly string[]) {
  if (planIds.length === 0) return [];
  return database
    .select()
    .from(allocationPlanLines)
    .where(inArray(allocationPlanLines.planId, [...planIds]))
    .orderBy(asc(allocationPlanLines.planId), asc(allocationPlanLines.lineNo));
}

export async function transferNumbers(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await database
    .select({ id: transfers.id, number: transfers.number })
    .from(transfers)
    .where(inArray(transfers.id, [...ids]));
  return new Map(rows.map((row) => [row.id, row.number]));
}

/** Active branches among `ids` (all active ones when `ids` is undefined). */
export async function activeBranchIds(
  database: DbOrTx,
  ids: readonly string[] | undefined,
): Promise<string[]> {
  const rows = await database
    .select({ id: branches.id })
    .from(branches)
    .where(
      and(
        eq(branches.isActive, true),
        ids === undefined ? undefined : inArray(branches.id, [...ids]),
      ),
    )
    .orderBy(asc(branches.code));
  return rows.map((row) => row.id);
}

/** On hand at a branch per variant, held for the caller's transaction. */
export async function lockOnHand(
  tx: Tx,
  branchId: string,
  variantIds: readonly string[],
): Promise<Map<string, number>> {
  if (variantIds.length === 0) return new Map();
  const ids = sql.join(
    variantIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = await rowsOf(
    tx,
    sql`select variant_id, on_hand_milli::text as on_hand from variant_costs
      where branch_id = ${branchId}::uuid and variant_id in (${ids}) for update`,
  );
  return new Map(rows.map((row) => [String(row.variant_id), num(row.on_hand)]));
}

/** What one variant sold, and has on hand, at each branch over the last `days`. */
export async function branchDemand(
  database: DbOrTx,
  variantId: string,
  branchIds: readonly string[],
  days: number,
): Promise<Map<string, { soldMilli: number; onHandMilli: number }>> {
  if (branchIds.length === 0) return new Map();
  const ids = sql.join(
    branchIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = await rowsOf(
    database,
    sql`select b.id as branch_id,
      coalesce((select -sum(m.qty_milli) from stock_movements m
        where m.variant_id = ${variantId}::uuid and m.branch_id = b.id
          and m.type in ('sale', 'sale_return')
          and m.business_date > ((now() at time zone 'Asia/Dhaka')::date - ${days}::int)), 0)::text as sold,
      coalesce((select vc.on_hand_milli from variant_costs vc
        where vc.variant_id = ${variantId}::uuid and vc.branch_id = b.id), 0)::text as on_hand
    from branches b where b.id in (${ids})`,
  );
  return new Map(
    rows.map((row) => [
      String(row.branch_id),
      { soldMilli: Math.max(num(row.sold), 0), onHandMilli: num(row.on_hand) },
    ]),
  );
}

/** Whether each variant is counted in whole pieces. */
export async function wholeUnitVariants(
  database: DbOrTx,
  variantIds: readonly string[],
): Promise<Map<string, boolean>> {
  if (variantIds.length === 0) return new Map();
  const ids = sql.join(
    variantIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = await rowsOf(
    database,
    sql`select v.id, not u.allows_fraction as whole_units from variants v
      join products p on p.id = v.product_id join units u on u.id = p.base_unit_id
      where v.id in (${ids})`,
  );
  return new Map(rows.map((row) => [String(row.id), row.whole_units === true]));
}
