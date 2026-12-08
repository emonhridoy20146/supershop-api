/** ADS-01 (D-223): queries for in-store screens. */
import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { displayPlaylists, signageScreens } from "../../db/schema";

export type ScreenRow = typeof signageScreens.$inferSelect;

export async function findScreen(database: DbOrTx, id: string): Promise<ScreenRow | undefined> {
  const [row] = await database.select().from(signageScreens).where(eq(signageScreens.id, id));
  return row;
}

export async function lockScreen(tx: Tx, id: string): Promise<ScreenRow | undefined> {
  const [row] = await tx
    .select()
    .from(signageScreens)
    .where(eq(signageScreens.id, id))
    .for("update");
  return row;
}

export async function insertScreen(tx: Tx, row: typeof signageScreens.$inferInsert): Promise<void> {
  await tx.insert(signageScreens).values(row);
}

export async function updateScreen(
  database: DbOrTx,
  id: string,
  set: Partial<typeof signageScreens.$inferInsert>,
): Promise<void> {
  await database.update(signageScreens).set(set).where(eq(signageScreens.id, id));
}

const SORT: Record<string, SQL> = {
  name: sql`lower(${signageScreens.name})`,
  lastSeenAt: sql`${signageScreens.lastSeenAt}`,
};

export async function listScreens(
  database: DbOrTx,
  filter: {
    branchIds: readonly string[] | "all";
    branchId?: string | undefined;
    isActive?: boolean | undefined;
  },
  page: {
    sort: { field: string; direction: "asc" | "desc" };
    limit: number;
    offset: number;
  },
): Promise<{ rows: ScreenRow[]; total: number }> {
  const where = and(
    filter.branchIds === "all"
      ? undefined
      : filter.branchIds.length === 0
        ? sql`false`
        : inArray(signageScreens.branchId, [...filter.branchIds]),
    filter.branchId ? eq(signageScreens.branchId, filter.branchId) : undefined,
    filter.isActive === undefined ? undefined : eq(signageScreens.isActive, filter.isActive),
  );
  const column = SORT[page.sort.field] ?? SORT.name ?? sql`1`;
  const order = page.sort.direction === "asc" ? asc(column) : desc(column);
  const [rows, totals] = await Promise.all([
    database
      .select()
      .from(signageScreens)
      .where(where)
      .orderBy(order, asc(signageScreens.id))
      .limit(page.limit)
      .offset(page.offset),
    database
      .select({ count: sql<number>`count(*)::int` })
      .from(signageScreens)
      .where(where),
  ]);
  return { rows, total: totals[0]?.count ?? 0 };
}

export async function activeScreens(database: DbOrTx): Promise<ScreenRow[]> {
  return database.select().from(signageScreens).where(eq(signageScreens.isActive, true));
}

export async function playlistSurfaces(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, readonly string[]>> {
  if (ids.length === 0) return new Map();
  const rows = await database
    .select({ id: displayPlaylists.id, surfaces: displayPlaylists.surfaces })
    .from(displayPlaylists)
    .where(inArray(displayPlaylists.id, [...ids]));
  return new Map(rows.map((row) => [row.id, row.surfaces]));
}
