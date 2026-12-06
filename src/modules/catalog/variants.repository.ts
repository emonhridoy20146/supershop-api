import { and, asc, desc, eq, gt, inArray, isNotNull, ne, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  barcodes,
  priceChanges,
  products,
  units,
  variantBranch,
  variantCosts,
  variantPacks,
  variants,
} from "../../db/schema";

export type VariantRow = typeof variants.$inferSelect;
export type BarcodeRow = typeof barcodes.$inferSelect;
export type PackRow = typeof variantPacks.$inferSelect;
export type VariantBranchRow = typeof variantBranch.$inferSelect;

// ---------------------------------------------------------------------------------------------
// Variants

export async function findVariant(database: DbOrTx, id: string): Promise<VariantRow | undefined> {
  const [row] = await database.select().from(variants).where(eq(variants.id, id));
  return row;
}

export function findVariants(database: DbOrTx, ids: readonly string[]): Promise<VariantRow[]> {
  if (ids.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(variants)
    .where(inArray(variants.id, [...ids]));
}

/** Locks the SKU row: price changes and MRP edits of one SKU serialise on it. */
export async function lockVariant(tx: Tx, id: string): Promise<VariantRow | undefined> {
  const [row] = await tx.select().from(variants).where(eq(variants.id, id)).for("update");
  return row;
}

export function variantsOfProducts(
  database: DbOrTx,
  productIds: readonly string[],
): Promise<VariantRow[]> {
  if (productIds.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(variants)
    .where(inArray(variants.productId, [...productIds]))
    .orderBy(asc(variants.productId), asc(variants.sortOrder), asc(variants.id));
}

export function variantsBySku(database: DbOrTx, skus: readonly string[]): Promise<VariantRow[]> {
  if (skus.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(variants)
    .where(inArray(variants.sku, [...new Set(skus)]));
}

export function takenSkus(database: DbOrTx, skus: readonly string[]): Promise<{ sku: string }[]> {
  if (skus.length === 0) return Promise.resolve([]);
  return database
    .select({ sku: variants.sku })
    .from(variants)
    .where(inArray(variants.sku, [...skus]));
}

export async function insertVariants(
  tx: Tx,
  rows: readonly (typeof variants.$inferInsert)[],
): Promise<VariantRow[]> {
  if (rows.length === 0) return [];
  return tx
    .insert(variants)
    .values([...rows])
    .returning();
}

export async function updateVariant(
  tx: Tx,
  id: string,
  values: Partial<typeof variants.$inferInsert>,
): Promise<VariantRow> {
  const [variant] = await tx.update(variants).set(values).where(eq(variants.id, id)).returning();
  if (!variant) throw new Error("variant update returned nothing");
  return variant;
}

/** Takes the default flag off the product's current default variant. */
export async function clearDefault(tx: Tx, productId: string, at: Date): Promise<void> {
  await tx
    .update(variants)
    .set({ isDefault: false, updatedAt: at })
    .where(and(eq(variants.productId, productId), eq(variants.isDefault, true)));
}

// ---------------------------------------------------------------------------------------------
// Generated codes. One advisory lock serialises the transactions that generate SKUs or in-house
// barcodes, so two of them never read the same highest number.

export async function lockCodeGeneration(tx: Tx): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('supershop.catalog.codes'))`);
}

/** The highest running number among generated SKUs (`P000123` → 123); 0 when there is none. */
export async function maxGeneratedSkuNumber(tx: Tx): Promise<number> {
  const [row] = await tx
    .select({ max: sql<string | null>`max(substring(${variants.sku} from 2)::bigint)` })
    .from(variants)
    .where(sql`${variants.sku} ~ '^P[0-9]{6,15}$'`);
  return row?.max ? Number(row.max) : 0;
}

/** The highest running number among in-house barcodes ever issued (active or not). */
export async function maxInHouseSequence(tx: Tx): Promise<number> {
  const [row] = await tx
    .select({ max: sql<string | null>`max(substring(${barcodes.code} from 3 for 10)::bigint)` })
    .from(barcodes)
    .where(and(eq(barcodes.kind, "inhouse"), sql`${barcodes.code} ~ '^04[0-9]{11}$'`));
  return row?.max ? Number(row.max) : 0;
}

// ---------------------------------------------------------------------------------------------
// Barcodes (CAT-03)

export function barcodesOf(database: DbOrTx, variantIds: readonly string[]): Promise<BarcodeRow[]> {
  if (variantIds.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(barcodes)
    .where(inArray(barcodes.variantId, [...variantIds]))
    .orderBy(
      desc(barcodes.isActive),
      desc(barcodes.isPrimary),
      asc(barcodes.createdAt),
      asc(barcodes.id),
    );
}

export async function findBarcode(database: DbOrTx, id: string): Promise<BarcodeRow | undefined> {
  const [row] = await database.select().from(barcodes).where(eq(barcodes.id, id));
  return row;
}

/** Active barcodes with one of these codes (a code is unique among active barcodes). */
export function activeBarcodesByCode(
  database: DbOrTx,
  codes: readonly string[],
): Promise<BarcodeRow[]> {
  if (codes.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(barcodes)
    .where(and(inArray(barcodes.code, [...codes]), eq(barcodes.isActive, true)));
}

export async function insertBarcodes(
  tx: Tx,
  rows: readonly (typeof barcodes.$inferInsert)[],
): Promise<BarcodeRow[]> {
  if (rows.length === 0) return [];
  return tx
    .insert(barcodes)
    .values([...rows])
    .returning();
}

export async function updateBarcode(
  tx: Tx,
  id: string,
  values: Partial<typeof barcodes.$inferInsert>,
): Promise<BarcodeRow> {
  const [barcode] = await tx.update(barcodes).set(values).where(eq(barcodes.id, id)).returning();
  if (!barcode) throw new Error("barcode update returned nothing");
  return barcode;
}

/** Takes the primary flag off the variant's active primary barcode. */
export async function clearPrimaryBarcode(tx: Tx, variantId: string, at: Date): Promise<void> {
  await tx
    .update(barcodes)
    .set({ isPrimary: false, updatedAt: at })
    .where(
      and(
        eq(barcodes.variantId, variantId),
        eq(barcodes.isPrimary, true),
        eq(barcodes.isActive, true),
      ),
    );
}

/** Deactivates the active barcodes tied to a pack; returns their codes. */
export async function deactivatePackBarcodes(
  tx: Tx,
  packId: string,
  at: Date,
  userId: string,
): Promise<string[]> {
  const rows = await tx
    .update(barcodes)
    .set({ isActive: false, isPrimary: false, updatedAt: at, updatedBy: userId })
    .where(and(eq(barcodes.packId, packId), eq(barcodes.isActive, true)))
    .returning({ code: barcodes.code });
  return rows.map((row) => row.code);
}

// ---------------------------------------------------------------------------------------------
// Packs (CAT-05)

export function packsOf(database: DbOrTx, variantIds: readonly string[]) {
  if (variantIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      id: variantPacks.id,
      variantId: variantPacks.variantId,
      unitId: variantPacks.unitId,
      unitCode: units.code,
      unitName: units.name,
      factorMilli: variantPacks.factorMilli,
      isPurchaseDefault: variantPacks.isPurchaseDefault,
      isActive: variantPacks.isActive,
    })
    .from(variantPacks)
    .innerJoin(units, eq(units.id, variantPacks.unitId))
    .where(inArray(variantPacks.variantId, [...variantIds]))
    .orderBy(desc(variantPacks.isActive), asc(variantPacks.factorMilli), asc(variantPacks.id));
}

export async function findPack(database: DbOrTx, id: string): Promise<PackRow | undefined> {
  const [row] = await database.select().from(variantPacks).where(eq(variantPacks.id, id));
  return row;
}

export async function findPackByShape(
  database: DbOrTx,
  variantId: string,
  unitId: string,
  factorMilli: number,
): Promise<PackRow | undefined> {
  const [row] = await database
    .select()
    .from(variantPacks)
    .where(
      and(
        eq(variantPacks.variantId, variantId),
        eq(variantPacks.unitId, unitId),
        eq(variantPacks.factorMilli, factorMilli),
      ),
    );
  return row;
}

export async function insertPacks(
  tx: Tx,
  rows: readonly (typeof variantPacks.$inferInsert)[],
): Promise<PackRow[]> {
  if (rows.length === 0) return [];
  return tx
    .insert(variantPacks)
    .values([...rows])
    .returning();
}

export async function updatePack(
  tx: Tx,
  id: string,
  values: Partial<typeof variantPacks.$inferInsert>,
): Promise<PackRow> {
  const [pack] = await tx
    .update(variantPacks)
    .set(values)
    .where(eq(variantPacks.id, id))
    .returning();
  if (!pack) throw new Error("pack update returned nothing");
  return pack;
}

/** Takes the purchase-default flag off the variant's active default pack. */
export async function clearPurchaseDefault(tx: Tx, variantId: string, at: Date): Promise<void> {
  await tx
    .update(variantPacks)
    .set({ isPurchaseDefault: false, updatedAt: at })
    .where(
      and(
        eq(variantPacks.variantId, variantId),
        eq(variantPacks.isPurchaseDefault, true),
        eq(variantPacks.isActive, true),
      ),
    );
}

// ---------------------------------------------------------------------------------------------
// Branch settings, stock and cost of SKUs in one branch (CAT-08)

export async function findVariantBranch(
  database: DbOrTx,
  variantId: string,
  branchId: string,
): Promise<VariantBranchRow | undefined> {
  const [row] = await database
    .select()
    .from(variantBranch)
    .where(and(eq(variantBranch.variantId, variantId), eq(variantBranch.branchId, branchId)));
  return row;
}

export function variantBranchRows(
  database: DbOrTx,
  variantIds: readonly string[],
  branchId: string,
): Promise<VariantBranchRow[]> {
  if (variantIds.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(variantBranch)
    .where(
      and(inArray(variantBranch.variantId, [...variantIds]), eq(variantBranch.branchId, branchId)),
    );
}

/** Creates or replaces the listing and stock levels of a SKU in a branch; the price is kept. */
export async function upsertVariantBranchSettings(
  tx: Tx,
  row: {
    id: string;
    variantId: string;
    branchId: string;
    isListed: boolean;
    minQtyMilli: number | null;
    maxQtyMilli: number | null;
    reorderQtyMilli: number | null;
    legalMaxQtyMilli: number | null;
    updatedAt: Date;
    updatedBy: string | null;
  },
): Promise<VariantBranchRow> {
  const { id, variantId, branchId, ...settings } = row;
  const [saved] = await tx
    .insert(variantBranch)
    .values({ id, variantId, branchId, ...settings, createdAt: row.updatedAt })
    .onConflictDoUpdate({
      target: [variantBranch.variantId, variantBranch.branchId],
      set: settings,
    })
    .returning();
  if (!saved) throw new Error("variant_branch upsert returned nothing");
  return saved;
}

/** Sets or clears the branch price override of a SKU; listing and levels are kept. */
export async function upsertVariantBranchPrice(
  tx: Tx,
  row: {
    id: string;
    variantId: string;
    branchId: string;
    pricePaisa: number | null;
    updatedAt: Date;
    updatedBy: string | null;
  },
): Promise<void> {
  await tx
    .insert(variantBranch)
    .values({ ...row, createdAt: row.updatedAt })
    .onConflictDoUpdate({
      target: [variantBranch.variantId, variantBranch.branchId],
      set: { pricePaisa: row.pricePaisa, updatedAt: row.updatedAt, updatedBy: row.updatedBy },
    });
}

/** Stock on hand and cost of SKUs in a branch (kept by the stock ledger). */
export function costRows(database: DbOrTx, variantIds: readonly string[], branchId: string) {
  if (variantIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      variantId: variantCosts.variantId,
      avgCostPaisa: variantCosts.avgCostPaisa,
      lastCostPaisa: variantCosts.lastCostPaisa,
      onHandMilli: variantCosts.onHandMilli,
    })
    .from(variantCosts)
    .where(
      and(inArray(variantCosts.variantId, [...variantIds]), eq(variantCosts.branchId, branchId)),
    );
}

// ---------------------------------------------------------------------------------------------
// Prices that an MRP must stay above (docs/07 §3.2)

/** The highest branch override of the SKU that is above `mrpPaisa`, if any. */
export async function overrideAbove(
  database: DbOrTx,
  variantId: string,
  mrpPaisa: number,
): Promise<{ branchId: string; pricePaisa: number } | undefined> {
  const [row] = await database
    .select({ branchId: variantBranch.branchId, pricePaisa: variantBranch.pricePaisa })
    .from(variantBranch)
    .where(
      and(
        eq(variantBranch.variantId, variantId),
        isNotNull(variantBranch.pricePaisa),
        gt(variantBranch.pricePaisa, mrpPaisa),
      ),
    )
    .orderBy(desc(variantBranch.pricePaisa), asc(variantBranch.id))
    .limit(1);
  return row && row.pricePaisa !== null
    ? { branchId: row.branchId, pricePaisa: row.pricePaisa }
    : undefined;
}

/** A scheduled price change of the SKU whose new price is above `mrpPaisa`, if any. */
export async function scheduledPriceAbove(
  database: DbOrTx,
  variantId: string,
  mrpPaisa: number,
): Promise<{ id: string; newPricePaisa: number; effectiveAt: Date } | undefined> {
  const [row] = await database
    .select({
      id: priceChanges.id,
      newPricePaisa: priceChanges.newPricePaisa,
      effectiveAt: priceChanges.effectiveAt,
    })
    .from(priceChanges)
    .where(
      and(
        eq(priceChanges.variantId, variantId),
        eq(priceChanges.status, "scheduled"),
        gt(priceChanges.newPricePaisa, mrpPaisa),
      ),
    )
    .orderBy(asc(priceChanges.effectiveAt), asc(priceChanges.id))
    .limit(1);
  return row && row.newPricePaisa !== null
    ? { id: row.id, newPricePaisa: row.newPricePaisa, effectiveAt: row.effectiveAt }
    : undefined;
}

/** Variants of a product that are still active, other than the given one. */
export function countOtherActiveVariants(
  database: DbOrTx,
  productId: string,
  exceptId: string,
): Promise<number> {
  return database.$count(
    variants,
    and(
      eq(variants.productId, productId),
      ne(variants.id, exceptId),
      eq(variants.status, "active"),
    ),
  );
}

/** 7.X2: Bangla product names (for shelf labels), by product id. */
export async function productBanglaNames(
  database: DbOrTx,
  productIds: readonly string[],
): Promise<Map<string, string>> {
  if (productIds.length === 0) return new Map();
  const rows = await database
    .select({ id: products.id, nameBn: products.nameBn })
    .from(products)
    .where(inArray(products.id, [...new Set(productIds)]));
  return new Map(rows.flatMap((row) => (row.nameBn ? [[row.id, row.nameBn] as const] : [])));
}
