import { and, asc, count, desc, eq, ilike, inArray, ne, or, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { branches, terminals } from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";

export type BranchRow = typeof branches.$inferSelect;

export function findBranches(database: DbOrTx, ids: readonly string[]): Promise<BranchRow[]> {
  if (ids.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(branches)
    .where(inArray(branches.id, [...ids]))
    .orderBy(asc(branches.code));
}

export async function findBranch(database: DbOrTx, id: string): Promise<BranchRow | undefined> {
  const [row] = await database.select().from(branches).where(eq(branches.id, id));
  return row;
}

export async function isCodeTaken(database: DbOrTx, code: string): Promise<boolean> {
  const [row] = await database
    .select({ id: branches.id })
    .from(branches)
    .where(eq(branches.code, code));
  return row !== undefined;
}

export async function insertBranch(tx: Tx, row: typeof branches.$inferInsert): Promise<BranchRow> {
  const [branch] = await tx.insert(branches).values(row).returning();
  if (!branch) throw new Error("branch insert returned nothing");
  return branch;
}

export async function updateBranch(
  tx: Tx,
  id: string,
  values: Partial<typeof branches.$inferInsert>,
): Promise<BranchRow> {
  const [branch] = await tx.update(branches).set(values).where(eq(branches.id, id)).returning();
  if (!branch) throw new Error("branch update returned nothing");
  return branch;
}

export function countOtherActiveBranches(database: DbOrTx, excludeId: string): Promise<number> {
  return database.$count(branches, and(eq(branches.isActive, true), ne(branches.id, excludeId)));
}

export async function terminalCounts(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (ids.length === 0) return result;
  const rows = await database
    .select({ branchId: terminals.branchId, terminals: count() })
    .from(terminals)
    .where(
      and(
        inArray(terminals.branchId, [...ids]),
        eq(terminals.isActive, true),
        ne(terminals.type, "online"),
      ),
    )
    .groupBy(terminals.branchId);
  for (const row of rows) result.set(row.branchId, row.terminals);
  return result;
}

export async function listBranches(
  database: DbOrTx,
  filters: {
    status: "active" | "inactive" | "all";
    q?: string | undefined;
    /** Only branches in these regions (a region and its sub-regions). */
    regionIds?: readonly string[] | undefined;
    type?: "store" | "warehouse" | undefined;
    legalEntityId?: string | undefined;
    scope: ReadonlySet<string> | "all";
  },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "code" | "name" | "createdAt"; direction: "asc" | "desc" };
  },
) {
  if (filters.scope !== "all" && filters.scope.size === 0) return { rows: [], total: 0 };
  if (filters.regionIds && filters.regionIds.length === 0) return { rows: [], total: 0 };
  const conditions: (SQL | undefined)[] = [];
  if (filters.status !== "all") conditions.push(eq(branches.isActive, filters.status === "active"));
  if (filters.q)
    conditions.push(
      or(
        ilike(branches.name, likePattern(filters.q)),
        ilike(branches.code, likePattern(filters.q)),
      ),
    );
  if (filters.scope !== "all") conditions.push(inArray(branches.id, [...filters.scope]));
  if (filters.regionIds) conditions.push(inArray(branches.regionId, [...filters.regionIds]));
  if (filters.type) conditions.push(eq(branches.type, filters.type));
  if (filters.legalEntityId) conditions.push(eq(branches.legalEntityId, filters.legalEntityId));
  const where = and(...conditions);
  const column = { code: branches.code, name: branches.name, createdAt: branches.createdAt }[
    page.sort.field
  ];
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(branches)
      .where(where)
      .orderBy(direction(column), direction(branches.id))
      .limit(limit)
      .offset(offset),
    database.$count(branches, where),
  ]);
  return { rows, total };
}
