import type { AdjustmentReason, AdjustmentStatus } from "@supershop/shared";
import { and, asc, desc, eq, ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { adjustmentItems, adjustments, variantCosts } from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";

export type AdjustmentRow = typeof adjustments.$inferSelect;
export type AdjustmentItemRow = typeof adjustmentItems.$inferSelect;
export type NewAdjustmentItem = typeof adjustmentItems.$inferInsert;

export async function findAdjustment(
  database: DbOrTx,
  id: string,
): Promise<AdjustmentRow | undefined> {
  const [row] = await database.select().from(adjustments).where(eq(adjustments.id, id));
  return row;
}

/** Locks the document so two people cannot submit, approve or reject it at once. */
export async function lockAdjustment(tx: Tx, id: string): Promise<AdjustmentRow | undefined> {
  const [row] = await tx.select().from(adjustments).where(eq(adjustments.id, id)).for("update");
  return row;
}

export function itemsOf(
  database: DbOrTx,
  adjustmentIds: readonly string[],
): Promise<AdjustmentItemRow[]> {
  if (adjustmentIds.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(adjustmentItems)
    .where(inArray(adjustmentItems.adjustmentId, [...adjustmentIds]))
    .orderBy(asc(adjustmentItems.adjustmentId), asc(adjustmentItems.lineNo));
}

export async function insertAdjustment(
  tx: Tx,
  row: typeof adjustments.$inferInsert,
  items: readonly NewAdjustmentItem[],
): Promise<void> {
  await tx.insert(adjustments).values(row);
  await tx.insert(adjustmentItems).values([...items]);
}

/** Draft lines are replaced as a whole (the delete guard allows it for drafts only). */
export async function replaceItems(
  tx: Tx,
  adjustmentId: string,
  items: readonly NewAdjustmentItem[],
): Promise<void> {
  await tx.delete(adjustmentItems).where(eq(adjustmentItems.adjustmentId, adjustmentId));
  await tx.insert(adjustmentItems).values([...items]);
}

export async function updateAdjustment(
  tx: Tx,
  id: string,
  values: Partial<typeof adjustments.$inferInsert>,
): Promise<void> {
  await tx
    .update(adjustments)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(adjustments.id, id));
}

export async function setItemCost(tx: Tx, itemId: string, unitCostPaisa: number): Promise<void> {
  await tx.update(adjustmentItems).set({ unitCostPaisa }).where(eq(adjustmentItems.id, itemId));
}

export async function deleteDraft(tx: Tx, id: string): Promise<void> {
  await tx.delete(adjustmentItems).where(eq(adjustmentItems.adjustmentId, id));
  await tx.delete(adjustments).where(eq(adjustments.id, id));
}

/** Current average cost per SKU in a branch (0 for a SKU never stocked there). */
export async function averageCosts(
  database: DbOrTx,
  branchId: string,
  variantIds: readonly string[],
): Promise<Map<string, number>> {
  if (variantIds.length === 0) return new Map();
  const rows = await database
    .select({ variantId: variantCosts.variantId, avgCostPaisa: variantCosts.avgCostPaisa })
    .from(variantCosts)
    .where(
      and(
        eq(variantCosts.branchId, branchId),
        inArray(variantCosts.variantId, [...new Set(variantIds)]),
      ),
    );
  return new Map(rows.map((row) => [row.variantId, row.avgCostPaisa]));
}

export interface AdjustmentListFilters {
  /** null: every branch. */
  readonly branchIds: readonly string[] | null;
  readonly status?: AdjustmentStatus | undefined;
  readonly reason?: AdjustmentReason | undefined;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly q?: string | undefined;
  readonly sort: { field: "createdAt" | "number"; direction: "asc" | "desc" };
  readonly page: number;
  readonly pageSize: number;
}

export async function listAdjustments(
  database: DbOrTx,
  filters: AdjustmentListFilters,
): Promise<{ rows: AdjustmentRow[]; total: number }> {
  if (filters.branchIds?.length === 0) return { rows: [], total: 0 };
  const conditions: (SQL | undefined)[] = [
    filters.branchIds ? inArray(adjustments.branchId, [...filters.branchIds]) : undefined,
    filters.status ? eq(adjustments.status, filters.status) : undefined,
    filters.reason ? eq(adjustments.reason, filters.reason) : undefined,
    filters.from ? sql`${adjustments.businessDate} >= ${filters.from}` : undefined,
    filters.to ? sql`${adjustments.businessDate} <= ${filters.to}` : undefined,
    filters.q
      ? or(
          ilike(adjustments.number, likePattern(filters.q)),
          ilike(adjustments.notes, likePattern(filters.q)),
        )
      : undefined,
  ];
  const where = and(...conditions);
  const direction = filters.sort.direction === "asc" ? asc : desc;
  const order =
    filters.sort.field === "number"
      ? sql`${adjustments.number} ${filters.sort.direction === "asc" ? sql`asc nulls last` : sql`desc nulls last`}`
      : direction(adjustments.createdAt);
  const { limit, offset } = pageWindow(filters);
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(adjustments)
      .where(where)
      .orderBy(order, direction(adjustments.id))
      .limit(limit)
      .offset(offset),
    database.$count(adjustments, where),
  ]);
  return { rows, total };
}

/** Number and status of adjustments raised by other documents (a transfer's shortage). */
export async function adjustmentSummaries(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, { id: string; number: string | null; status: AdjustmentStatus }>> {
  if (ids.length === 0) return new Map();
  const rows = await database
    .select({ id: adjustments.id, number: adjustments.number, status: adjustments.status })
    .from(adjustments)
    .where(inArray(adjustments.id, [...new Set(ids)]));
  return new Map(rows.map((row) => [row.id, row]));
}
