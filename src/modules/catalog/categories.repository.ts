import { and, asc, desc, eq, ilike, inArray, isNull, ne, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { categories, products } from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";

export type CategoryRow = typeof categories.$inferSelect;

/** Every category. The tree is small (hundreds of rows at most), so it is built in memory. */
export function allCategories(database: DbOrTx): Promise<CategoryRow[]> {
  return database.select().from(categories).orderBy(asc(categories.name), asc(categories.id));
}

export async function findCategory(database: DbOrTx, id: string): Promise<CategoryRow | undefined> {
  const [row] = await database.select().from(categories).where(eq(categories.id, id));
  return row;
}

/** Reads the category and keeps it from being deactivated until the transaction ends. */
export async function findCategoryShared(tx: Tx, id: string): Promise<CategoryRow | undefined> {
  const [row] = await tx.select().from(categories).where(eq(categories.id, id)).for("share");
  return row;
}

export async function isSlugTaken(
  database: DbOrTx,
  slug: string,
  excludeId?: string,
): Promise<boolean> {
  const [row] = await database
    .select({ id: categories.id })
    .from(categories)
    .where(and(eq(categories.slug, slug), excludeId ? ne(categories.id, excludeId) : undefined));
  return row !== undefined;
}

/** Whether a sibling (same parent) already has this name, ignoring case. */
export async function isSiblingNameTaken(
  database: DbOrTx,
  parentId: string | null,
  name: string,
  excludeId?: string,
): Promise<boolean> {
  const [row] = await database
    .select({ id: categories.id })
    .from(categories)
    .where(
      and(
        parentId === null ? isNull(categories.parentId) : eq(categories.parentId, parentId),
        sql`lower(${categories.name}) = lower(${name})`,
        excludeId ? ne(categories.id, excludeId) : undefined,
      ),
    );
  return row !== undefined;
}

export async function insertCategory(
  tx: Tx,
  row: typeof categories.$inferInsert,
): Promise<CategoryRow> {
  const [category] = await tx.insert(categories).values(row).returning();
  if (!category) throw new Error("category insert returned nothing");
  return category;
}

export async function updateCategory(
  tx: Tx,
  id: string,
  values: Partial<typeof categories.$inferInsert>,
): Promise<CategoryRow> {
  const [category] = await tx
    .update(categories)
    .set(values)
    .where(eq(categories.id, id))
    .returning();
  if (!category) throw new Error("category update returned nothing");
  return category;
}

/** Locks the given categories (a moved subtree, a parent) until the transaction ends. */
export async function lockCategories(tx: Tx, ids: readonly string[]): Promise<CategoryRow[]> {
  if (ids.length === 0) return [];
  return tx
    .select()
    .from(categories)
    .where(inArray(categories.id, [...ids]))
    .orderBy(asc(categories.id))
    .for("update");
}

export async function setDepth(tx: Tx, id: string, depth: number): Promise<void> {
  await tx.update(categories).set({ depth }).where(eq(categories.id, id));
}

/** Products that are not blocked, counted per category (direct assignments only). */
export async function productCountsByCategory(database: DbOrTx): Promise<Map<string, number>> {
  const rows = await database
    .select({ categoryId: products.categoryId, count: sql<number>`count(*)::int` })
    .from(products)
    .where(ne(products.status, "blocked"))
    .groupBy(products.categoryId);
  return new Map(rows.map((row) => [row.categoryId, row.count]));
}

export function countOpenProductsIn(database: DbOrTx, categoryId: string): Promise<number> {
  return database.$count(
    products,
    and(eq(products.categoryId, categoryId), ne(products.status, "blocked")),
  );
}

export async function listCategories(
  database: DbOrTx,
  filters: {
    status: "active" | "inactive" | "all";
    q?: string | undefined;
    parentId?: string | undefined;
  },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "name" | "sortOrder" | "createdAt"; direction: "asc" | "desc" };
  },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.status !== "all") {
    conditions.push(eq(categories.isActive, filters.status === "active"));
  }
  if (filters.q) conditions.push(ilike(categories.name, likePattern(filters.q)));
  if (filters.parentId === "root") conditions.push(isNull(categories.parentId));
  else if (filters.parentId) conditions.push(eq(categories.parentId, filters.parentId));
  const where = and(...conditions);
  const direction = page.sort.direction === "asc" ? asc : desc;
  const order =
    page.sort.field === "sortOrder"
      ? [direction(categories.sortOrder), direction(categories.name), direction(categories.id)]
      : [
          direction(page.sort.field === "name" ? categories.name : categories.createdAt),
          direction(categories.id),
        ];
  const { limit, offset } = pageWindow(page);
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(categories)
      .where(where)
      .orderBy(...order)
      .limit(limit)
      .offset(offset),
    database.$count(categories, where),
  ]);
  return { rows, total };
}
