import { and, asc, count, desc, eq, gte, inArray, lte, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  goodsReceipts,
  landedCostLines,
  landedCosts,
  landedCostWeights,
  variantCosts,
} from "../../db/schema";
import { pageWindow } from "../../lib/pagination";

export type LandedCostRow = typeof landedCosts.$inferSelect;
export type LandedCostLineRow = typeof landedCostLines.$inferSelect;

export async function findLandedCost(database: DbOrTx, id: string) {
  const [row] = await database.select().from(landedCosts).where(eq(landedCosts.id, id));
  return row;
}

export async function linesOf(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return [];
  return database
    .select()
    .from(landedCostLines)
    .where(inArray(landedCostLines.landedCostId, [...ids]));
}

/** The stored weights of receipt lines (FIN-01 weight basis). */
export async function weightsOf(database: DbOrTx, itemIds: readonly string[]) {
  if (itemIds.length === 0) return new Map<string, number>();
  const rows = await database
    .select()
    .from(landedCostWeights)
    .where(inArray(landedCostWeights.goodsReceiptItemId, [...itemIds]));
  return new Map(rows.map((row) => [row.goodsReceiptItemId, row.weightMilli]));
}

/** Keeps the weights entered for a receipt; a line weighed again takes the new weight. */
export async function saveWeights(
  tx: Tx,
  rows: readonly { goodsReceiptItemId: string; weightMilli: number }[],
) {
  for (const row of rows) {
    await tx
      .insert(landedCostWeights)
      .values(row)
      .onConflictDoUpdate({
        target: landedCostWeights.goodsReceiptItemId,
        set: { weightMilli: row.weightMilli },
      });
  }
}

/** Units on hand per SKU at a branch (the cached figure kept with the average cost). */
export async function onHandOf(database: DbOrTx, branchId: string, variantIds: readonly string[]) {
  if (variantIds.length === 0) return new Map<string, number>();
  const rows = await database
    .select({ variantId: variantCosts.variantId, onHandMilli: variantCosts.onHandMilli })
    .from(variantCosts)
    .where(
      and(eq(variantCosts.branchId, branchId), inArray(variantCosts.variantId, [...variantIds])),
    );
  return new Map(rows.map((row) => [row.variantId, row.onHandMilli]));
}

export async function insertLandedCost(
  tx: Tx,
  row: typeof landedCosts.$inferInsert,
  lines: (typeof landedCostLines.$inferInsert)[],
) {
  await tx.insert(landedCosts).values(row);
  await tx.insert(landedCostLines).values(lines);
}

export async function listLandedCosts(
  database: DbOrTx,
  filters: {
    scope: ReadonlySet<string> | "all";
    goodsReceiptId?: string | undefined;
    supplierId?: string | undefined;
    branchId?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
  },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "businessDate"; direction: "asc" | "desc" };
  },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.scope !== "all") {
    if (filters.scope.size === 0) return { rows: [], total: 0 };
    conditions.push(inArray(goodsReceipts.branchId, [...filters.scope]));
  }
  if (filters.goodsReceiptId) {
    conditions.push(eq(landedCosts.goodsReceiptId, filters.goodsReceiptId));
  }
  if (filters.supplierId) conditions.push(eq(landedCosts.supplierId, filters.supplierId));
  if (filters.branchId) conditions.push(eq(goodsReceipts.branchId, filters.branchId));
  if (filters.from) conditions.push(gte(landedCosts.businessDate, filters.from));
  if (filters.to) conditions.push(lte(landedCosts.businessDate, filters.to));
  const where = and(...conditions);
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, [total]] = await Promise.all([
    database
      .select({ row: landedCosts })
      .from(landedCosts)
      .innerJoin(goodsReceipts, eq(goodsReceipts.id, landedCosts.goodsReceiptId))
      .where(where)
      .orderBy(
        direction(landedCosts.businessDate),
        desc(landedCosts.createdAt),
        asc(landedCosts.id),
      )
      .limit(limit)
      .offset(offset),
    database
      .select({ n: count() })
      .from(landedCosts)
      .innerJoin(goodsReceipts, eq(goodsReceipts.id, landedCosts.goodsReceiptId))
      .where(where),
  ]);
  return { rows: rows.map(({ row }) => row), total: total?.n ?? 0 };
}
