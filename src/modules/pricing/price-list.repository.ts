import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { priceChanges } from "../../db/schema";

/** When each SKU's price last changed at the branch (its own, its group's or the base price). */
export async function lastPriceChanges(
  database: DbOrTx,
  branchId: string,
  variantIds: readonly string[],
): Promise<Map<string, Date>> {
  if (variantIds.length === 0) return new Map();
  const rows = await database
    .select({
      variantId: priceChanges.variantId,
      at: sql<Date>`max(${priceChanges.appliedAt})`,
    })
    .from(priceChanges)
    .where(
      and(
        inArray(priceChanges.variantId, [...variantIds]),
        eq(priceChanges.status, "applied"),
        isNotNull(priceChanges.appliedAt),
        or(isNull(priceChanges.branchId), eq(priceChanges.branchId, branchId)),
      ),
    )
    .groupBy(priceChanges.variantId);
  return new Map(rows.map((row) => [row.variantId, new Date(row.at)]));
}
