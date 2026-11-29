import { and, asc, desc, eq, ilike, inArray, ne, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  products,
  supplierProducts,
  suppliers,
  units,
  variantPacks,
  variants,
} from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";

export type SupplierProductRow = typeof supplierProducts.$inferSelect;

const viewColumns = {
  terms: supplierProducts,
  variantSku: variants.sku,
  variantName: variants.name,
  productName: products.name,
  packUnitCode: units.code,
  packFactorMilli: variantPacks.factorMilli,
  supplierCode: suppliers.code,
  supplierName: suppliers.name,
  supplierIsActive: suppliers.isActive,
};

/** A supplier's terms for a SKU with the names a screen shows next to them. */
function views(database: DbOrTx) {
  return database
    .select(viewColumns)
    .from(supplierProducts)
    .innerJoin(suppliers, eq(suppliers.id, supplierProducts.supplierId))
    .innerJoin(variants, eq(variants.id, supplierProducts.variantId))
    .innerJoin(products, eq(products.id, variants.productId))
    .leftJoin(variantPacks, eq(variantPacks.id, supplierProducts.packId))
    .leftJoin(units, eq(units.id, variantPacks.unitId));
}

export type SupplierProductView = Awaited<ReturnType<typeof views>>[number];

export async function findView(
  database: DbOrTx,
  supplierId: string,
  variantId: string,
): Promise<SupplierProductView | undefined> {
  const [row] = await views(database).where(
    and(eq(supplierProducts.supplierId, supplierId), eq(supplierProducts.variantId, variantId)),
  );
  return row;
}

export async function listForSupplier(
  database: DbOrTx,
  supplierId: string,
  filters: { status: "active" | "inactive" | "all"; q?: string | undefined },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "sku" | "name"; direction: "asc" | "desc" };
  },
): Promise<{ rows: SupplierProductView[]; total: number }> {
  const conditions: (SQL | undefined)[] = [eq(supplierProducts.supplierId, supplierId)];
  if (filters.status !== "all") {
    conditions.push(eq(supplierProducts.isActive, filters.status === "active"));
  }
  if (filters.q) {
    const pattern = likePattern(filters.q);
    conditions.push(
      or(
        ilike(variants.sku, pattern),
        ilike(variants.name, pattern),
        ilike(products.name, pattern),
        ilike(supplierProducts.supplierSku, pattern),
      ),
    );
  }
  const where = and(...conditions);
  const direction = page.sort.direction === "asc" ? asc : desc;
  const order =
    page.sort.field === "sku"
      ? [direction(variants.sku)]
      : [direction(products.name), direction(variants.name)];
  const { limit, offset } = pageWindow(page);
  const [rows, counted] = await Promise.all([
    views(database)
      .where(where)
      .orderBy(...order, direction(supplierProducts.id))
      .limit(limit)
      .offset(offset),
    database
      .select({ total: sql<number>`count(*)::int`.mapWith(Number) })
      .from(supplierProducts)
      .innerJoin(variants, eq(variants.id, supplierProducts.variantId))
      .innerJoin(products, eq(products.id, variants.productId))
      .where(where),
  ]);
  return { rows, total: counted[0]?.total ?? 0 };
}

/** Every supplier of a SKU: the preferred one first, then by supplier name. */
export function listForVariant(
  database: DbOrTx,
  variantId: string,
  status: "active" | "inactive" | "all",
): Promise<SupplierProductView[]> {
  return views(database)
    .where(
      and(
        eq(supplierProducts.variantId, variantId),
        status === "all" ? undefined : eq(supplierProducts.isActive, status === "active"),
      ),
    )
    .orderBy(desc(supplierProducts.isPreferred), asc(suppliers.name), asc(supplierProducts.id));
}

/** The SKU with what the terms are checked against: whether its unit sells in fractions. */
export async function findVariant(
  database: DbOrTx,
  id: string,
): Promise<{ id: string; sku: string; allowsFraction: boolean } | undefined> {
  const [row] = await database
    .select({ id: variants.id, sku: variants.sku, allowsFraction: units.allowsFraction })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .innerJoin(units, eq(units.id, products.baseUnitId))
    .where(eq(variants.id, id));
  return row;
}

export async function isActivePackOf(
  database: DbOrTx,
  packId: string,
  variantId: string,
): Promise<boolean> {
  const [row] = await database
    .select({ id: variantPacks.id })
    .from(variantPacks)
    .where(
      and(
        eq(variantPacks.id, packId),
        eq(variantPacks.variantId, variantId),
        eq(variantPacks.isActive, true),
      ),
    );
  return row !== undefined;
}

/** Serialises changes to who supplies a SKU (the preferred flag) until the transaction ends. */
export async function lockVariantSuppliers(tx: Tx, variantId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`supplier_products.variant:${variantId}`}, 0))`,
  );
}

export async function lockTerms(
  tx: Tx,
  supplierId: string,
  variantId: string,
): Promise<SupplierProductRow | undefined> {
  const [row] = await tx
    .select()
    .from(supplierProducts)
    .where(
      and(eq(supplierProducts.supplierId, supplierId), eq(supplierProducts.variantId, variantId)),
    )
    .for("update");
  return row;
}

/** Takes the preferred flag off every other supplier of the SKU; returns who lost it. */
export async function clearPreferred(
  tx: Tx,
  variantId: string,
  exceptSupplierId: string,
  stamp: { updatedAt: Date; updatedBy: string },
): Promise<string[]> {
  const rows = await tx
    .update(supplierProducts)
    .set({ isPreferred: false, ...stamp })
    .where(
      and(
        eq(supplierProducts.variantId, variantId),
        eq(supplierProducts.isPreferred, true),
        ne(supplierProducts.supplierId, exceptSupplierId),
      ),
    )
    .returning({ supplierId: supplierProducts.supplierId });
  return rows.map((row) => row.supplierId);
}

export async function insertTerms(
  tx: Tx,
  row: typeof supplierProducts.$inferInsert,
): Promise<SupplierProductRow> {
  const [terms] = await tx.insert(supplierProducts).values(row).returning();
  if (!terms) throw new Error("supplier product insert returned nothing");
  return terms;
}

export async function updateTerms(
  tx: Tx,
  id: string,
  values: Partial<typeof supplierProducts.$inferInsert>,
): Promise<SupplierProductRow> {
  const [terms] = await tx
    .update(supplierProducts)
    .set(values)
    .where(eq(supplierProducts.id, id))
    .returning();
  if (!terms) throw new Error("supplier product update returned nothing");
  return terms;
}

/**
 * Stores the cost of the latest receipt, creating the supplier–SKU row when the supplier was not
 * listed for the SKU yet. An older receipt posted late does not replace a newer cost.
 */
export async function upsertLastCost(
  tx: Tx,
  row: { id: string; supplierId: string; variantId: string; costPaisa: number; at: Date },
): Promise<void> {
  await tx
    .insert(supplierProducts)
    .values({
      id: row.id,
      supplierId: row.supplierId,
      variantId: row.variantId,
      lastCostPaisa: row.costPaisa,
      lastCostAt: row.at,
    })
    .onConflictDoUpdate({
      target: [supplierProducts.supplierId, supplierProducts.variantId],
      set: { lastCostPaisa: row.costPaisa, lastCostAt: row.at, isActive: true },
      setWhere: sql`${supplierProducts.lastCostAt} is null or ${supplierProducts.lastCostAt} <= ${row.at}`,
    });
}

/** A supplier's active order terms for some SKUs (PUR-10): minimum order and pack size. */
export function orderTerms(database: DbOrTx, supplierId: string, variantIds: readonly string[]) {
  if (variantIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      variantId: supplierProducts.variantId,
      minOrderMilli: supplierProducts.minOrderMilli,
      packMilli: variantPacks.factorMilli,
      packUnitCode: units.code,
    })
    .from(supplierProducts)
    .leftJoin(
      variantPacks,
      and(eq(variantPacks.id, supplierProducts.packId), eq(variantPacks.isActive, true)),
    )
    .leftJoin(units, eq(units.id, variantPacks.unitId))
    .where(
      and(
        eq(supplierProducts.supplierId, supplierId),
        eq(supplierProducts.isActive, true),
        inArray(supplierProducts.variantId, [...new Set(variantIds)]),
      ),
    );
}
