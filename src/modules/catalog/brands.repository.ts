import { and, asc, desc, eq, ilike, inArray, ne, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { brands, products } from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";

export type BrandRow = typeof brands.$inferSelect;

export async function findBrand(database: DbOrTx, id: string): Promise<BrandRow | undefined> {
  const [row] = await database.select().from(brands).where(eq(brands.id, id));
  return row;
}

export function findBrands(database: DbOrTx, ids: readonly string[]): Promise<BrandRow[]> {
  if (ids.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(brands)
    .where(inArray(brands.id, [...ids]));
}

/** Brands with one of these names, in any letter case. */
export function brandsNamed(database: DbOrTx, names: readonly string[]): Promise<BrandRow[]> {
  if (names.length === 0) return Promise.resolve([]);
  const lowered = [...new Set(names.map((name) => name.toLowerCase()))];
  return database
    .select()
    .from(brands)
    .where(inArray(sql`lower(${brands.name})`, lowered));
}

export async function lockBrand(tx: Tx, id: string): Promise<BrandRow | undefined> {
  const [row] = await tx.select().from(brands).where(eq(brands.id, id)).for("update");
  return row;
}

/** Reads the brand and keeps it from being deactivated until the transaction ends. */
export async function findBrandShared(tx: Tx, id: string): Promise<BrandRow | undefined> {
  const [row] = await tx.select().from(brands).where(eq(brands.id, id)).for("share");
  return row;
}

export async function isNameTaken(
  database: DbOrTx,
  name: string,
  excludeId?: string,
): Promise<boolean> {
  const [row] = await database
    .select({ id: brands.id })
    .from(brands)
    .where(
      and(
        sql`lower(${brands.name}) = lower(${name})`,
        excludeId ? ne(brands.id, excludeId) : undefined,
      ),
    );
  return row !== undefined;
}

export async function insertBrand(tx: Tx, row: typeof brands.$inferInsert): Promise<BrandRow> {
  const [brand] = await tx.insert(brands).values(row).returning();
  if (!brand) throw new Error("brand insert returned nothing");
  return brand;
}

export async function updateBrand(
  tx: Tx,
  id: string,
  values: Partial<typeof brands.$inferInsert>,
): Promise<BrandRow> {
  const [brand] = await tx.update(brands).set(values).where(eq(brands.id, id)).returning();
  if (!brand) throw new Error("brand update returned nothing");
  return brand;
}

/** Products of each brand that are not blocked. */
export async function productCounts(
  database: DbOrTx,
  brandIds: readonly string[],
): Promise<Map<string, number>> {
  if (brandIds.length === 0) return new Map();
  const rows = await database
    .select({ brandId: products.brandId, count: sql<number>`count(*)::int` })
    .from(products)
    .where(and(inArray(products.brandId, [...brandIds]), ne(products.status, "blocked")))
    .groupBy(products.brandId);
  return new Map(rows.flatMap((row) => (row.brandId ? [[row.brandId, row.count]] : [])));
}

export async function listBrands(
  database: DbOrTx,
  filters: { status: "active" | "inactive" | "all"; q?: string | undefined },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "name" | "createdAt"; direction: "asc" | "desc" };
  },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.status !== "all") conditions.push(eq(brands.isActive, filters.status === "active"));
  if (filters.q) conditions.push(ilike(brands.name, likePattern(filters.q)));
  const where = and(...conditions);
  const column = page.sort.field === "name" ? brands.name : brands.createdAt;
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(brands)
      .where(where)
      .orderBy(direction(column), direction(brands.id))
      .limit(limit)
      .offset(offset),
    database.$count(brands, where),
  ]);
  return { rows, total };
}
