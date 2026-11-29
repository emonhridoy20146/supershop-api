import { and, asc, eq, inArray } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { priceTiers, products, variants } from "../../db/schema";

export type PriceTierRow = typeof priceTiers.$inferSelect;

/** The SKU with what a tier is checked against; locked so tier changes are serialised. */
export async function lockVariant(tx: Tx, id: string) {
  const [row] = await tx
    .select({
      id: variants.id,
      sku: variants.sku,
      pricePaisa: variants.pricePaisa,
      mrpPaisa: variants.mrpPaisa,
      saleType: products.saleType,
      restrictedClass: products.restrictedClass,
    })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .where(eq(variants.id, id))
    .for("update", { of: variants });
  return row;
}

export async function variantExists(database: DbOrTx, id: string): Promise<boolean> {
  const [row] = await database
    .select({ id: variants.id })
    .from(variants)
    .where(eq(variants.id, id));
  return row !== undefined;
}

/** Every tier row of the SKU, active or not, smallest quantity first. */
export function tiersOf(database: DbOrTx, variantId: string): Promise<PriceTierRow[]> {
  return database
    .select()
    .from(priceTiers)
    .where(eq(priceTiers.variantId, variantId))
    .orderBy(asc(priceTiers.minQtyMilli));
}

export async function upsertTier(
  tx: Tx,
  row: {
    id: string;
    variantId: string;
    minQtyMilli: number;
    pricePaisa: number;
    actorId: string;
    now: Date;
  },
): Promise<void> {
  await tx
    .insert(priceTiers)
    .values({
      id: row.id,
      variantId: row.variantId,
      minQtyMilli: row.minQtyMilli,
      pricePaisa: row.pricePaisa,
      createdAt: row.now,
      createdBy: row.actorId,
      updatedAt: row.now,
      updatedBy: row.actorId,
    })
    .onConflictDoUpdate({
      target: [priceTiers.variantId, priceTiers.minQtyMilli],
      set: {
        pricePaisa: row.pricePaisa,
        isActive: true,
        updatedAt: row.now,
        updatedBy: row.actorId,
      },
    });
}

export async function deactivateTiers(
  tx: Tx,
  ids: readonly string[],
  actorId: string,
  now: Date,
): Promise<void> {
  if (ids.length === 0) return;
  await tx
    .update(priceTiers)
    .set({ isActive: false, updatedAt: now, updatedBy: actorId })
    .where(and(inArray(priceTiers.id, [...ids]), eq(priceTiers.isActive, true)));
}
