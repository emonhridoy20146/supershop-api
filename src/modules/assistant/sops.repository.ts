/** SOP documents (AIA-01, D-226): queries only. */
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { roles, sopDocuments } from "../../db/schema";
import { likePattern } from "../../lib/pagination";

export type SopRow = typeof sopDocuments.$inferSelect;
export type NewSopRow = typeof sopDocuments.$inferInsert;

export async function findSop(database: DbOrTx, id: string): Promise<SopRow | null> {
  const [row] = await database.select().from(sopDocuments).where(eq(sopDocuments.id, id));
  return row ?? null;
}

export async function lockSop(tx: Tx, id: string): Promise<SopRow | null> {
  const [row] = await tx.select().from(sopDocuments).where(eq(sopDocuments.id, id)).for("update");
  return row ?? null;
}

export async function insertSop(tx: Tx, row: NewSopRow): Promise<void> {
  await tx.insert(sopDocuments).values(row);
}

export async function updateSop(tx: Tx, id: string, changes: Partial<NewSopRow>): Promise<void> {
  await tx
    .update(sopDocuments)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(sopDocuments.id, id));
}

export async function listSops(
  database: DbOrTx,
  where: SQL | undefined,
  order: SQL[],
  window: { readonly limit: number; readonly offset: number },
): Promise<{ rows: SopRow[]; total: number }> {
  const [rows, [count]] = await Promise.all([
    database
      .select()
      .from(sopDocuments)
      .where(where)
      .orderBy(...order)
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(sopDocuments)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

/** Active staff roles by id, for checking and naming a document's audience. */
export async function staffRoles(
  database: DbOrTx,
  ids: readonly string[],
): Promise<{ id: string; name: string; isActive: boolean; audience: string }[]> {
  if (ids.length === 0) return [];
  return database
    .select({ id: roles.id, name: roles.name, isActive: roles.isActive, audience: roles.audience })
    .from(roles)
    .where(sql`${roles.id} = any(${sql.param([...ids])}::uuid[])`);
}

const SEARCH_TEXT = sql`to_tsvector('simple', ${sopDocuments.title} || ' ' || coalesce(${sopDocuments.category}, '') || ' ' || ${sopDocuments.body})`;

/**
 * Published documents matching the words, best first (PostgreSQL full text on the same
 * expression as the index), else whose title contains the text. `visible` limits them to the
 * asker's branches and roles.
 */
export async function searchSops(
  database: DbOrTx,
  text: string,
  visible: SQL | undefined,
  limit: number,
): Promise<SopRow[]> {
  const query = sql`websearch_to_tsquery('simple', ${text})`;
  return database
    .select()
    .from(sopDocuments)
    .where(
      and(
        eq(sopDocuments.status, "published"),
        visible,
        sql`(${SEARCH_TEXT} @@ ${query} or ${sopDocuments.title} ilike ${likePattern(text)})`,
      ),
    )
    .orderBy(sql`ts_rank(${SEARCH_TEXT}, ${query}) desc`, sopDocuments.title, sopDocuments.id)
    .limit(limit);
}

/** Documents for one of these roles (by key) or for every role. */
export function forRoleKeys(keys: readonly string[]): SQL {
  return sql`(cardinality(${sopDocuments.roleIds}) = 0 or ${sopDocuments.roleIds} && array(
    select ${roles.id} from ${roles} where ${roles.key} = any(${sql.param([...keys])}::text[])
  ))`;
}

/** Documents for every branch or one of these. */
export function forBranches(branchIds: ReadonlySet<string> | "all"): SQL | undefined {
  if (branchIds === "all") return undefined;
  return sql`(${sopDocuments.branchId} is null or ${sopDocuments.branchId} = any(${sql.param([
    ...branchIds,
  ])}::uuid[]))`;
}
