import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { bundleComponents, products, stockLevels, units, variants } from "../../db/schema";

export type BundleComponentRow = typeof bundleComponents.$inferSelect;

/** The SKUs a bundle change touches, locked in id order so two changes cannot cross. */
export async function lockVariants(tx: Tx, ids: readonly string[]) {
  const sorted = [...new Set(ids)].sort();
  const rows = [];
  for (const id of sorted) {
    const [row] = await tx
      .select({
        id: variants.id,
        sku: variants.sku,
        name: variants.name,
        pricePaisa: variants.pricePaisa,
        status: variants.status,
        productStatus: products.status,
        saleType: products.saleType,
        restrictedClass: products.restrictedClass,
        unitCode: units.code,
      })
      .from(variants)
      .innerJoin(products, eq(products.id, variants.productId))
      .innerJoin(units, eq(units.id, products.baseUnitId))
      .where(eq(variants.id, id))
      .for("update", { of: variants });
    if (row) rows.push(row);
  }
  return new Map(rows.map((row) => [row.id, row]));
}

export async function findVariant(database: DbOrTx, id: string) {
  const [row] = await database
    .select({ id: variants.id, pricePaisa: variants.pricePaisa })
    .from(variants)
    .where(eq(variants.id, id));
  return row;
}

export function componentsOf(database: DbOrTx, bundleVariantId: string) {
  return database
    .select({
      id: bundleComponents.id,
      componentVariantId: bundleComponents.componentVariantId,
      qtyMilli: bundleComponents.qtyMilli,
      isActive: bundleComponents.isActive,
      updatedAt: bundleComponents.updatedAt,
      sku: variants.sku,
      name: variants.name,
      pricePaisa: variants.pricePaisa,
      unitCode: units.code,
    })
    .from(bundleComponents)
    .innerJoin(variants, eq(variants.id, bundleComponents.componentVariantId))
    .innerJoin(products, eq(products.id, variants.productId))
    .innerJoin(units, eq(units.id, products.baseUnitId))
    .where(eq(bundleComponents.bundleVariantId, bundleVariantId))
    .orderBy(asc(variants.sku));
}

/** Active bundles among these SKUs (a component may not be a bundle itself). */
export async function bundlesAmong(database: DbOrTx, variantIds: readonly string[]) {
  if (variantIds.length === 0) return new Set<string>();
  const rows = await database
    .selectDistinct({ id: bundleComponents.bundleVariantId })
    .from(bundleComponents)
    .where(
      and(
        inArray(bundleComponents.bundleVariantId, [...variantIds]),
        eq(bundleComponents.isActive, true),
      ),
    );
  return new Set(rows.map((row) => row.id));
}

/** Active bundles that use this SKU as a component, other than `exceptBundleId`. */
export function bundlesUsing(database: DbOrTx, componentVariantId: string, exceptBundleId: string) {
  return database
    .selectDistinct({ id: variants.id, sku: variants.sku })
    .from(bundleComponents)
    .innerJoin(variants, eq(variants.id, bundleComponents.bundleVariantId))
    .where(
      and(
        eq(bundleComponents.componentVariantId, componentVariantId),
        eq(bundleComponents.isActive, true),
        ne(bundleComponents.bundleVariantId, exceptBundleId),
      ),
    );
}

/** Stock of the SKU anywhere (any branch, location or batch) that is not zero. */
export async function hasStock(database: DbOrTx, variantId: string): Promise<boolean> {
  const [row] = await database
    .select({ found: sql<number>`1` })
    .from(stockLevels)
    .where(and(eq(stockLevels.variantId, variantId), ne(stockLevels.qtyMilli, 0)))
    .limit(1);
  return row !== undefined;
}

export async function upsertComponent(
  tx: Tx,
  row: {
    id: string;
    bundleVariantId: string;
    componentVariantId: string;
    qtyMilli: number;
    actorId: string;
    now: Date;
  },
): Promise<void> {
  await tx
    .insert(bundleComponents)
    .values({
      id: row.id,
      bundleVariantId: row.bundleVariantId,
      componentVariantId: row.componentVariantId,
      qtyMilli: row.qtyMilli,
      createdAt: row.now,
      createdBy: row.actorId,
      updatedAt: row.now,
      updatedBy: row.actorId,
    })
    .onConflictDoUpdate({
      target: [bundleComponents.bundleVariantId, bundleComponents.componentVariantId],
      set: { qtyMilli: row.qtyMilli, isActive: true, updatedAt: row.now, updatedBy: row.actorId },
    });
}

export async function deactivateComponents(
  tx: Tx,
  ids: readonly string[],
  actorId: string,
  now: Date,
): Promise<void> {
  if (ids.length === 0) return;
  await tx
    .update(bundleComponents)
    .set({ isActive: false, updatedAt: now, updatedBy: actorId })
    .where(inArray(bundleComponents.id, [...ids]));
}
