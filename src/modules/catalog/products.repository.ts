import { and, asc, desc, eq, exists, ilike, inArray, ne, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  barcodes,
  files,
  productAliases,
  productImages,
  products,
  stockLevels,
  variants,
} from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";

export type ProductRow = typeof products.$inferSelect;
export type ProductImageRow = typeof productImages.$inferSelect;

export async function findProduct(database: DbOrTx, id: string): Promise<ProductRow | undefined> {
  const [row] = await database.select().from(products).where(eq(products.id, id));
  return row;
}

/** Locks the product: every change to it, its variants or its images takes this lock first. */
export async function lockProduct(tx: Tx, id: string): Promise<ProductRow | undefined> {
  const [row] = await tx.select().from(products).where(eq(products.id, id)).for("update");
  return row;
}

export function findProducts(database: DbOrTx, ids: readonly string[]): Promise<ProductRow[]> {
  if (ids.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(products)
    .where(inArray(products.id, [...new Set(ids)]));
}

/** Every product, or those of some categories, by name (exports). */
export function allProducts(
  database: DbOrTx,
  categoryIds: readonly string[] | null,
): Promise<ProductRow[]> {
  return database
    .select()
    .from(products)
    .where(
      categoryIds === null
        ? undefined
        : categoryIds.length === 0
          ? sql`false`
          : inArray(products.categoryId, [...categoryIds]),
    )
    .orderBy(asc(products.name), asc(products.id));
}

/** Locks products in id order (imports change many at once). */
export async function lockProducts(tx: Tx, ids: readonly string[]): Promise<ProductRow[]> {
  if (ids.length === 0) return [];
  return tx
    .select()
    .from(products)
    .where(inArray(products.id, [...new Set(ids)]))
    .orderBy(asc(products.id))
    .for("update");
}

/** Products with one of these names (any letter case) in the given category. */
export function productsNamed(
  database: DbOrTx,
  pairs: readonly { readonly name: string; readonly categoryId: string }[],
): Promise<ProductRow[]> {
  if (pairs.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(products)
    .where(
      or(
        ...pairs.map((pair) =>
          and(
            eq(products.categoryId, pair.categoryId),
            sql`lower(${products.name}) = ${pair.name.toLowerCase()}`,
          ),
        ),
      ),
    )
    .orderBy(asc(products.id));
}

export async function isSlugTaken(
  database: DbOrTx,
  slug: string,
  excludeId?: string,
): Promise<boolean> {
  const [row] = await database
    .select({ id: products.id })
    .from(products)
    .where(and(eq(products.slug, slug), excludeId ? ne(products.id, excludeId) : undefined));
  return row !== undefined;
}

export async function insertProduct(
  tx: Tx,
  row: typeof products.$inferInsert,
): Promise<ProductRow> {
  const [product] = await tx.insert(products).values(row).returning();
  if (!product) throw new Error("product insert returned nothing");
  return product;
}

export async function updateProduct(
  tx: Tx,
  id: string,
  values: Partial<typeof products.$inferInsert>,
): Promise<ProductRow> {
  const [product] = await tx.update(products).set(values).where(eq(products.id, id)).returning();
  if (!product) throw new Error("product update returned nothing");
  return product;
}

/** Whether any SKU of the product has stock (of either sign) anywhere. */
export async function hasStock(database: DbOrTx, productId: string): Promise<boolean> {
  const [row] = await database
    .select({ id: stockLevels.id })
    .from(stockLevels)
    .innerJoin(variants, eq(variants.id, stockLevels.variantId))
    .where(and(eq(variants.productId, productId), ne(stockLevels.qtyMilli, 0)))
    .limit(1);
  return row !== undefined;
}

export interface ProductListFilters {
  status: "active" | "discontinued" | "blocked" | "all";
  q?: string | undefined;
  /** The category and every category below it, already resolved. */
  categoryIds?: readonly string[] | undefined;
  brandId?: string | undefined;
  saleType?: "piece" | "weight" | "volume" | undefined;
  isOnline?: boolean | undefined;
  trackExpiry?: boolean | undefined;
}

export async function listProducts(
  database: DbOrTx,
  filters: ProductListFilters,
  page: {
    page: number;
    pageSize: number;
    sort: { field: "name" | "createdAt" | "updatedAt"; direction: "asc" | "desc" };
  },
) {
  if (filters.categoryIds && filters.categoryIds.length === 0) return { rows: [], total: 0 };
  const conditions: (SQL | undefined)[] = [];
  if (filters.status !== "all") conditions.push(eq(products.status, filters.status));
  if (filters.categoryIds) conditions.push(inArray(products.categoryId, [...filters.categoryIds]));
  if (filters.brandId) conditions.push(eq(products.brandId, filters.brandId));
  if (filters.saleType) conditions.push(eq(products.saleType, filters.saleType));
  if (filters.isOnline !== undefined) conditions.push(eq(products.isOnline, filters.isOnline));
  if (filters.trackExpiry !== undefined) {
    conditions.push(eq(products.trackExpiry, filters.trackExpiry));
  }
  if (filters.q) {
    const pattern = likePattern(filters.q);
    conditions.push(
      or(
        ilike(products.name, pattern),
        exists(
          database
            .select({ one: sql`1` })
            .from(variants)
            .where(
              and(
                eq(variants.productId, products.id),
                or(ilike(variants.name, pattern), ilike(variants.sku, pattern)),
              ),
            ),
        ),
        exists(
          database
            .select({ one: sql`1` })
            .from(barcodes)
            .innerJoin(variants, eq(variants.id, barcodes.variantId))
            .where(
              and(
                eq(variants.productId, products.id),
                eq(barcodes.code, filters.q),
                eq(barcodes.isActive, true),
              ),
            ),
        ),
      ),
    );
  }
  const where = and(...conditions);
  const column = {
    name: products.name,
    createdAt: products.createdAt,
    updatedAt: products.updatedAt,
  }[page.sort.field];
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(products)
      .where(where)
      .orderBy(direction(column), direction(products.id))
      .limit(limit)
      .offset(offset),
    database.$count(products, where),
  ]);
  return { rows, total };
}

/** Variant counts and the default variant (with its primary barcode) of each product. */
export async function listSummaries(database: DbOrTx, productIds: readonly string[]) {
  if (productIds.length === 0) return { counts: new Map<string, number>(), defaults: [] };
  const ids = [...productIds];
  const [counts, defaults] = await Promise.all([
    database
      .select({ productId: variants.productId, count: sql<number>`count(*)::int` })
      .from(variants)
      .where(inArray(variants.productId, ids))
      .groupBy(variants.productId),
    database
      .select({
        productId: variants.productId,
        id: variants.id,
        sku: variants.sku,
        name: variants.name,
        pricePaisa: variants.pricePaisa,
        mrpPaisa: variants.mrpPaisa,
        barcode: barcodes.code,
      })
      .from(variants)
      .leftJoin(
        barcodes,
        and(
          eq(barcodes.variantId, variants.id),
          eq(barcodes.isPrimary, true),
          eq(barcodes.isActive, true),
        ),
      )
      .where(and(inArray(variants.productId, ids), eq(variants.isDefault, true))),
  ]);
  return { counts: new Map(counts.map((row) => [row.productId, row.count])), defaults };
}

// ---------------------------------------------------------------------------------------------
// Images (CAT-07)

export function imagesOf(database: DbOrTx, productIds: readonly string[]) {
  if (productIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      id: productImages.id,
      productId: productImages.productId,
      fileId: productImages.fileId,
      sortOrder: productImages.sortOrder,
      storageKey: files.storageKey,
      visibility: files.visibility,
      width: files.width,
      height: files.height,
    })
    .from(productImages)
    .innerJoin(files, eq(files.id, productImages.fileId))
    .where(inArray(productImages.productId, [...productIds]))
    .orderBy(asc(productImages.productId), asc(productImages.sortOrder), asc(productImages.id));
}

export async function findImageByFile(
  database: DbOrTx,
  fileId: string,
): Promise<ProductImageRow | undefined> {
  const [row] = await database.select().from(productImages).where(eq(productImages.fileId, fileId));
  return row;
}

export async function insertImage(tx: Tx, row: typeof productImages.$inferInsert): Promise<void> {
  await tx.insert(productImages).values(row);
}

export async function deleteImage(tx: Tx, id: string): Promise<void> {
  await tx.delete(productImages).where(eq(productImages.id, id));
}

export async function setImageOrder(tx: Tx, id: string, sortOrder: number): Promise<void> {
  await tx.update(productImages).set({ sortOrder }).where(eq(productImages.id, id));
}

/** Search aliases of products (CAT-26), in the order they were given. */
export async function aliasesOf(
  database: DbOrTx,
  productIds: readonly string[],
): Promise<Map<string, string[]>> {
  if (productIds.length === 0) return new Map();
  const rows = await database
    .select({ productId: productAliases.productId, alias: productAliases.alias })
    .from(productAliases)
    .where(inArray(productAliases.productId, [...new Set(productIds)]))
    .orderBy(asc(productAliases.productId), asc(productAliases.createdAt), asc(productAliases.id));
  const byProduct = new Map<string, string[]>();
  for (const row of rows) {
    const list = byProduct.get(row.productId) ?? [];
    list.push(row.alias);
    byProduct.set(row.productId, list);
  }
  return byProduct;
}

export async function replaceAliases(
  tx: Tx,
  productId: string,
  aliases: readonly { readonly id: string; readonly alias: string }[],
  at: Date,
): Promise<void> {
  await tx.delete(productAliases).where(eq(productAliases.productId, productId));
  if (aliases.length === 0) return;
  // One row after another in a fixed order: createdAt keeps the given order.
  await tx.insert(productAliases).values(
    aliases.map((entry, index) => ({
      id: entry.id,
      productId,
      alias: entry.alias,
      createdAt: new Date(at.getTime() + index),
    })),
  );
}
