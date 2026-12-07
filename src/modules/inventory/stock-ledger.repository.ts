import { and, eq, gt, isNull, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  bundleComponents,
  business,
  locations,
  products,
  stockBatches,
  stockLevels,
  stockMovements,
  variantCosts,
  variants,
} from "../../db/schema";
import { newId } from "../../lib/ids";

export type VariantCostRow = typeof variantCosts.$inferSelect;
export type StockBatchRow = typeof stockBatches.$inferSelect;
export type LocationRow = typeof locations.$inferSelect;

/**
 * Locks the cost row of a SKU in a branch (creating it on first use). Every stock change takes
 * this lock first, so changes to one SKU in one branch run one after another.
 */
export async function lockVariantCost(
  tx: Tx,
  variantId: string,
  branchId: string,
): Promise<VariantCostRow> {
  await tx
    .insert(variantCosts)
    .values({ id: newId(), variantId, branchId })
    .onConflictDoNothing({ target: [variantCosts.variantId, variantCosts.branchId] });
  const [row] = await tx
    .select()
    .from(variantCosts)
    .where(and(eq(variantCosts.variantId, variantId), eq(variantCosts.branchId, branchId)))
    .for("update");
  if (!row) throw new Error("variant_costs row could not be locked");
  return row;
}

export async function updateVariantCost(
  tx: Tx,
  id: string,
  values: { avgCostPaisa: number; lastCostPaisa: number | null; onHandMilli: number },
): Promise<void> {
  await tx
    .update(variantCosts)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(variantCosts.id, id));
}

export async function findVariantForStock(database: DbOrTx, variantId: string) {
  const [row] = await database
    .select({
      id: variants.id,
      sku: variants.sku,
      saleType: products.saleType,
      trackExpiry: products.trackExpiry,
      /** A bundle (CAT-09) holds no stock: its components move instead. */
      isBundle: sql<boolean>`exists (select 1 from ${bundleComponents} where ${bundleComponents.bundleVariantId} = ${variants.id} and ${bundleComponents.isActive})`,
    })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .where(eq(variants.id, variantId));
  return row;
}

export async function findLocation(database: DbOrTx, id: string): Promise<LocationRow | undefined> {
  const [row] = await database.select().from(locations).where(eq(locations.id, id));
  return row;
}

export async function findBatch(database: DbOrTx, id: string): Promise<StockBatchRow | undefined> {
  const [row] = await database.select().from(stockBatches).where(eq(stockBatches.id, id));
  return row;
}

export async function insertBatch(
  tx: Tx,
  row: typeof stockBatches.$inferInsert,
): Promise<StockBatchRow> {
  const [batch] = await tx.insert(stockBatches).values(row).returning();
  if (!batch) throw new Error("stock batch insert returned nothing");
  return batch;
}

/** Adds `deltaMilli` (signed) to one level, creating it when missing; returns the new quantity. */
export async function addToLevel(
  tx: Tx,
  key: { branchId: string; variantId: string; locationId: string; batchId: string | null },
  deltaMilli: number,
): Promise<number> {
  const now = new Date();
  const [row] = await tx
    .insert(stockLevels)
    .values({ id: newId(), ...key, qtyMilli: deltaMilli, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: [stockLevels.variantId, stockLevels.locationId, stockLevels.batchId],
      set: { qtyMilli: sql`${stockLevels.qtyMilli} + ${deltaMilli}`, updatedAt: now },
    })
    .returning({ qtyMilli: stockLevels.qtyMilli });
  if (!row) throw new Error("stock level upsert returned nothing");
  return row.qtyMilli;
}

export async function levelQty(
  tx: Tx,
  key: { variantId: string; locationId: string; batchId: string | null },
): Promise<number> {
  const [row] = await tx
    .select({ qtyMilli: stockLevels.qtyMilli })
    .from(stockLevels)
    .where(
      and(
        eq(stockLevels.variantId, key.variantId),
        eq(stockLevels.locationId, key.locationId),
        sql`${stockLevels.batchId} is not distinct from ${key.batchId}`,
      ),
    );
  return row?.qtyMilli ?? 0;
}

/** Levels of a SKU in one location that hold stock, with their batch (if any). */
/**
 * SVC-05 (D-182): stock of a SKU under an open recall — the recall names its batch number, or
 * recalls every batch (and stock without a batch).
 */
export function recalledStock(variantId: SQL, batchNo: SQL, batchId: SQL): SQL {
  return sql`exists (select 1 from recall_items ri join recalls r on r.id = ri.recall_id
    where r.status = 'open' and ri.variant_id = ${variantId}
      and (ri.batch_no is null or (${batchId} is not null and ri.batch_no = ${batchNo})))`;
}

/** The open recalls that block a batch (or the SKU's stock without a batch). */
export async function recallsBlocking(
  tx: DbOrTx,
  variantId: string,
  batchId: string | null,
): Promise<string[]> {
  const rows = await tx.execute<{ number: string }>(sql`
    select distinct r.number from recall_items ri join recalls r on r.id = ri.recall_id
    left join stock_batches b on b.id = ${batchId}::uuid
    where r.status = 'open' and ri.variant_id = ${variantId}::uuid
      and (ri.batch_no is null or (b.id is not null and ri.batch_no = b.batch_no))
    order by r.number`);
  return rows.rows.map((row) => row.number);
}

export function positiveLevels(
  tx: Tx,
  variantId: string,
  locationId: string,
  ownStockOnly = false,
) {
  return tx
    .select({
      batchId: stockLevels.batchId,
      qtyMilli: stockLevels.qtyMilli,
      expiryDate: stockBatches.expiryDate,
      receivedAt: stockBatches.receivedAt,
      recalled: sql<boolean>`${recalledStock(sql`${stockLevels.variantId}`, sql`${stockBatches.batchNo}`, sql`${stockLevels.batchId}`)}`,
    })
    .from(stockLevels)
    .leftJoin(stockBatches, eq(stockBatches.id, stockLevels.batchId))
    .where(
      and(
        eq(stockLevels.variantId, variantId),
        eq(stockLevels.locationId, locationId),
        gt(stockLevels.qtyMilli, 0),
        // SRM-09: documents about the shop's own goods never take a consignment supplier's.
        ownStockOnly
          ? or(isNull(stockLevels.batchId), eq(stockBatches.ownership, "own"))
          : undefined,
      ),
    );
}

export async function insertMovement(
  tx: Tx,
  row: typeof stockMovements.$inferInsert,
): Promise<void> {
  await tx.insert(stockMovements).values(row);
}

export async function periodLockDate(database: DbOrTx): Promise<string | null> {
  const [row] = await database.select({ date: business.periodLockDate }).from(business).limit(1);
  return row?.date ?? null;
}

/** INV-11: the branch's legal maximum holding of a SKU, if one is set. */
export async function legalMaxOf(
  tx: Tx,
  variantId: string,
  branchId: string,
): Promise<number | null> {
  const rows = await tx.execute<{ max: string | null }>(
    sql`select legal_max_qty_milli::text as max from variant_branch
      where variant_id = ${variantId} and branch_id = ${branchId}`,
  );
  const value = rows.rows[0]?.max;
  return value === null || value === undefined ? null : Number(value);
}
