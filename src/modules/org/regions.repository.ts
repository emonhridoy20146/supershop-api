import {
  and,
  asc,
  desc,
  eq,
  ilike,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { branches, regions } from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";

export type RegionRow = typeof regions.$inferSelect;

/** Every region. The table is small (tens of rows), so trees are built in memory. */
export function allRegions(database: DbOrTx): Promise<RegionRow[]> {
  return database.select().from(regions).orderBy(asc(regions.name), asc(regions.id));
}

export async function findRegion(database: DbOrTx, id: string): Promise<RegionRow | undefined> {
  const [row] = await database.select().from(regions).where(eq(regions.id, id));
  return row;
}

export async function isCodeTaken(database: DbOrTx, code: string): Promise<boolean> {
  const [row] = await database
    .select({ id: regions.id })
    .from(regions)
    .where(eq(regions.code, code));
  return row !== undefined;
}

export async function isNameTaken(
  database: DbOrTx,
  name: string,
  excludeId?: string,
): Promise<boolean> {
  const [row] = await database
    .select({ id: regions.id })
    .from(regions)
    .where(
      and(
        sql`lower(${regions.name}) = lower(${name})`,
        excludeId ? ne(regions.id, excludeId) : undefined,
      ),
    );
  return row !== undefined;
}

export async function insertRegion(tx: Tx, row: typeof regions.$inferInsert): Promise<RegionRow> {
  const [region] = await tx.insert(regions).values(row).returning();
  if (!region) throw new Error("region insert returned nothing");
  return region;
}

export async function updateRegion(
  tx: Tx,
  id: string,
  values: Partial<typeof regions.$inferInsert>,
): Promise<RegionRow> {
  const [region] = await tx.update(regions).set(values).where(eq(regions.id, id)).returning();
  if (!region) throw new Error("region update returned nothing");
  return region;
}

/** Locks the given regions (a moved subtree) until the transaction ends. */
export async function lockRegions(tx: Tx, ids: readonly string[]): Promise<RegionRow[]> {
  if (ids.length === 0) return [];
  return tx
    .select()
    .from(regions)
    .where(inArray(regions.id, [...ids]))
    .orderBy(asc(regions.id))
    .for("update");
}

export async function setDepth(tx: Tx, id: string, depth: number): Promise<void> {
  await tx.update(regions).set({ depth }).where(eq(regions.id, id));
}

/** Active branches with a region, limited to the viewer's branches. */
export function branchRegions(
  database: DbOrTx,
  scope: ReadonlySet<string> | "all",
): Promise<{ regionId: string | null }[]> {
  if (scope !== "all" && scope.size === 0) return Promise.resolve([]);
  return database
    .select({ regionId: branches.regionId })
    .from(branches)
    .where(
      and(
        eq(branches.isActive, true),
        isNotNull(branches.regionId),
        scope === "all" ? undefined : inArray(branches.id, [...scope]),
      ),
    );
}

export function countActiveBranchesIn(database: DbOrTx, regionIds: readonly string[]) {
  if (regionIds.length === 0) return Promise.resolve(0);
  return database.$count(
    branches,
    and(eq(branches.isActive, true), inArray(branches.regionId, [...regionIds])),
  );
}

export async function listRegions(
  database: DbOrTx,
  filters: {
    status: "active" | "inactive" | "all";
    q?: string | undefined;
    parentId?: string | undefined;
  },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "code" | "name" | "createdAt"; direction: "asc" | "desc" };
  },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.status !== "all") conditions.push(eq(regions.isActive, filters.status === "active"));
  if (filters.q) {
    conditions.push(
      or(ilike(regions.name, likePattern(filters.q)), ilike(regions.code, likePattern(filters.q))),
    );
  }
  if (filters.parentId === "root") conditions.push(isNull(regions.parentId));
  else if (filters.parentId) conditions.push(eq(regions.parentId, filters.parentId));
  const where = and(...conditions);
  const column = { code: regions.code, name: regions.name, createdAt: regions.createdAt }[
    page.sort.field
  ];
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(regions)
      .where(where)
      .orderBy(direction(column), direction(regions.id))
      .limit(limit)
      .offset(offset),
    database.$count(regions, where),
  ]);
  return { rows, total };
}
