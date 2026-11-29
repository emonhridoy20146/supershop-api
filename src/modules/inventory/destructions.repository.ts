import type { DestructionReason, DestructionStatus } from "@supershop/shared";
import { and, asc, desc, eq, ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { destructionItems, destructions } from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";

export type DestructionRow = typeof destructions.$inferSelect;
export type DestructionItemRow = typeof destructionItems.$inferSelect;
export type NewDestructionItem = typeof destructionItems.$inferInsert;

export async function findDestruction(
  database: DbOrTx,
  id: string,
): Promise<DestructionRow | undefined> {
  const [row] = await database.select().from(destructions).where(eq(destructions.id, id));
  return row;
}

/** Locks the record so two people cannot approve or reject it at once. */
export async function lockDestruction(tx: Tx, id: string): Promise<DestructionRow | undefined> {
  const [row] = await tx.select().from(destructions).where(eq(destructions.id, id)).for("update");
  return row;
}

export function itemsOf(
  database: DbOrTx,
  destructionIds: readonly string[],
): Promise<DestructionItemRow[]> {
  if (destructionIds.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(destructionItems)
    .where(inArray(destructionItems.destructionId, [...destructionIds]))
    .orderBy(asc(destructionItems.destructionId), asc(destructionItems.lineNo));
}

export async function insertDestruction(
  tx: Tx,
  row: typeof destructions.$inferInsert,
  items: readonly NewDestructionItem[],
): Promise<void> {
  await tx.insert(destructions).values(row);
  await tx.insert(destructionItems).values([...items]);
}

/** Draft lines are replaced as a whole (the delete guard allows it for drafts only). */
export async function replaceItems(
  tx: Tx,
  destructionId: string,
  items: readonly NewDestructionItem[],
): Promise<void> {
  await tx.delete(destructionItems).where(eq(destructionItems.destructionId, destructionId));
  await tx.insert(destructionItems).values([...items]);
}

export async function updateDestruction(
  tx: Tx,
  id: string,
  values: Partial<typeof destructions.$inferInsert>,
): Promise<void> {
  await tx.update(destructions).set(values).where(eq(destructions.id, id));
}

export async function setItemCost(
  tx: Tx,
  itemId: string,
  cost: { unitCostPaisa: number; valuePaisa: number },
): Promise<void> {
  await tx.update(destructionItems).set(cost).where(eq(destructionItems.id, itemId));
}

export async function deleteDestruction(tx: Tx, id: string): Promise<void> {
  await tx.delete(destructionItems).where(eq(destructionItems.destructionId, id));
  await tx.delete(destructions).where(eq(destructions.id, id));
}

export interface DestructionListFilters {
  /** null: every branch. */
  readonly branchIds: readonly string[] | null;
  readonly status?: DestructionStatus | undefined;
  readonly reason?: DestructionReason | undefined;
  /** On `destroyed_on`. */
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly q?: string | undefined;
  readonly sort: { field: "createdAt" | "destroyedOn" | "number"; direction: "asc" | "desc" };
  readonly page: number;
  readonly pageSize: number;
}

export async function listDestructions(
  database: DbOrTx,
  filters: DestructionListFilters,
): Promise<{ rows: DestructionRow[]; total: number }> {
  if (filters.branchIds?.length === 0) return { rows: [], total: 0 };
  const conditions: (SQL | undefined)[] = [
    filters.branchIds ? inArray(destructions.branchId, [...filters.branchIds]) : undefined,
    filters.status ? eq(destructions.status, filters.status) : undefined,
    filters.reason ? eq(destructions.reason, filters.reason) : undefined,
    filters.from ? sql`${destructions.destroyedOn} >= ${filters.from}` : undefined,
    filters.to ? sql`${destructions.destroyedOn} <= ${filters.to}` : undefined,
    filters.q
      ? or(
          ilike(destructions.number, likePattern(filters.q)),
          ilike(destructions.authorityRef, likePattern(filters.q)),
          ilike(destructions.notes, likePattern(filters.q)),
        )
      : undefined,
  ];
  const where = and(...conditions);
  const direction = filters.sort.direction === "asc" ? asc : desc;
  const order =
    filters.sort.field === "number"
      ? sql`${destructions.number} ${filters.sort.direction === "asc" ? sql`asc nulls last` : sql`desc nulls last`}`
      : filters.sort.field === "destroyedOn"
        ? direction(destructions.destroyedOn)
        : direction(destructions.createdAt);
  const { limit, offset } = pageWindow(filters);
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(destructions)
      .where(where)
      .orderBy(order, direction(destructions.id))
      .limit(limit)
      .offset(offset),
    database.$count(destructions, where),
  ]);
  return { rows, total };
}
