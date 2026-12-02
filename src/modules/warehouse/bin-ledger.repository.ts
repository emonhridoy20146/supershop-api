import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { binMovements, bins, binStock } from "../../db/schema";
import { newId } from "../../lib/ids";

export interface BinStockKey {
  readonly variantId: string;
  readonly batchId: string | null;
}

/** Locks the bin's balance row for a SKU and batch (creating it at zero) and returns it. */
export async function lockBinStock(
  tx: Tx,
  binId: string,
  key: BinStockKey,
): Promise<{ id: string; qtyMilli: number }> {
  await tx
    .insert(binStock)
    .values({ id: newId(), binId, variantId: key.variantId, batchId: key.batchId, qtyMilli: 0 })
    .onConflictDoNothing();
  const [row] = await tx
    .select({ id: binStock.id, qtyMilli: binStock.qtyMilli })
    .from(binStock)
    .where(
      and(
        eq(binStock.binId, binId),
        eq(binStock.variantId, key.variantId),
        sql`${binStock.batchId} is not distinct from ${key.batchId}`,
      ),
    )
    .for("update");
  if (!row) throw new Error("bin stock row missing after upsert");
  return row;
}

export async function setBinStock(tx: Tx, id: string, qtyMilli: number): Promise<void> {
  await tx.update(binStock).set({ qtyMilli, updatedAt: new Date() }).where(eq(binStock.id, id));
}

export async function insertBinMovement(
  tx: Tx,
  row: typeof binMovements.$inferInsert,
): Promise<void> {
  await tx.insert(binMovements).values(row);
}

/** Units of a SKU and batch held in the bins of a location. */
export async function binnedQty(
  database: DbOrTx,
  locationId: string,
  key: BinStockKey,
): Promise<number> {
  const [row] = await database
    .select({ qty: sql<string>`coalesce(sum(${binStock.qtyMilli}), 0)` })
    .from(binStock)
    .innerJoin(bins, eq(bins.id, binStock.binId))
    .where(
      and(
        eq(bins.locationId, locationId),
        eq(binStock.variantId, key.variantId),
        sql`${binStock.batchId} is not distinct from ${key.batchId}`,
      ),
    );
  return Number(row?.qty ?? 0);
}

/**
 * The bins of a location holding a SKU and batch, in the order stock leaves them when it goes
 * without a bin being named: pickable bins first (that is where sales and picks come from), then
 * by the bin's walking order.
 */
export async function holdingBins(
  tx: Tx,
  locationId: string,
  key: BinStockKey,
): Promise<{ binId: string; code: string; qtyMilli: number }[]> {
  return tx
    .select({ binId: binStock.binId, code: bins.code, qtyMilli: binStock.qtyMilli })
    .from(binStock)
    .innerJoin(bins, eq(bins.id, binStock.binId))
    .where(
      and(
        eq(bins.locationId, locationId),
        eq(binStock.variantId, key.variantId),
        sql`${binStock.batchId} is not distinct from ${key.batchId}`,
        sql`${binStock.qtyMilli} > 0`,
      ),
    )
    .orderBy(desc(bins.isPickable), asc(bins.sortOrder), asc(bins.code));
}

/** Units in a bin, all SKUs together. */
export async function binUsedQty(database: DbOrTx, binId: string): Promise<number> {
  const [row] = await database
    .select({ qty: sql<string>`coalesce(sum(${binStock.qtyMilli}), 0)` })
    .from(binStock)
    .where(eq(binStock.binId, binId));
  return Number(row?.qty ?? 0);
}

/** Locks a bin row (capacity checks of concurrent put-aways run one after another). */
export async function lockBin(tx: Tx, binId: string) {
  const [row] = await tx.select().from(bins).where(eq(bins.id, binId)).for("update");
  return row;
}

/** Whether a document already wrote bin movements (idempotent retries). */
export async function hasMovementsOf(database: DbOrTx, refType: string, refId: string) {
  const [row] = await database
    .select({ id: binMovements.id })
    .from(binMovements)
    .where(and(eq(binMovements.refType, refType), eq(binMovements.refId, refId)))
    .limit(1);
  return row !== undefined;
}

export async function movementsOf(database: DbOrTx, refType: string, refId: string) {
  return database
    .select()
    .from(binMovements)
    .where(and(eq(binMovements.refType, refType), eq(binMovements.refId, refId)))
    .orderBy(asc(binMovements.qtyMilli));
}
