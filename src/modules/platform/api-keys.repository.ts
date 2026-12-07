/** API keys (INT-05; task 7.16, D-183). */
import { eq, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { apiKeys, users } from "../../db/schema";
import { rowsOf, type SqlRow } from "../reports/report-kit";

export type ApiKeyRow = typeof apiKeys.$inferSelect;
export type KeyUserRow = typeof users.$inferSelect;

export async function insertKey(tx: Tx, row: typeof apiKeys.$inferInsert): Promise<void> {
  await tx.insert(apiKeys).values(row);
}

export async function lockKey(tx: Tx, id: string): Promise<ApiKeyRow | undefined> {
  const [row] = await tx.select().from(apiKeys).where(eq(apiKeys.id, id)).for("update");
  return row;
}

export async function revokeKey(
  tx: Tx,
  id: string,
  set: { revokedAt: Date; revokedBy: string; revokeReason: string },
): Promise<void> {
  await tx.update(apiKeys).set(set).where(eq(apiKeys.id, id));
}

/** The key by its lookup characters, with the account it acts for. */
export async function findByLookup(
  database: DbOrTx,
  lookup: string,
): Promise<{ key: ApiKeyRow; user: KeyUserRow } | undefined> {
  const [row] = await database
    .select({ key: apiKeys, user: users })
    .from(apiKeys)
    .innerJoin(users, eq(users.id, apiKeys.createdBy))
    .where(eq(apiKeys.lookup, lookup))
    .limit(1);
  return row;
}

export async function touchKey(
  database: DbOrTx,
  id: string,
  at: Date,
  ip: string | null,
): Promise<void> {
  await database.update(apiKeys).set({ lastUsedAt: at, lastUsedIp: ip }).where(eq(apiKeys.id, id));
}

const KEY_SELECT = sql`
  select k.*, cu.name as created_name, ru.name as revoked_name,
    case when k.branch_ids is null then null else (
      select coalesce(json_agg(json_build_object('id', b.id, 'name', b.name) order by b.name), '[]')
      from branches b where b.id = any(k.branch_ids)) end as branches
  from api_keys k join users cu on cu.id = k.created_by left join users ru on ru.id = k.revoked_by`;

const STATUS_FILTER: Readonly<Record<string, ReturnType<typeof sql>>> = {
  active: sql`k.revoked_at is null and (k.expires_at is null or k.expires_at > now())`,
  revoked: sql`k.revoked_at is not null`,
  expired: sql`k.revoked_at is null and k.expires_at <= now()`,
  all: sql`true`,
};

export async function findKey(database: DbOrTx, id: string): Promise<SqlRow | undefined> {
  const rows = await rowsOf(database, sql`${KEY_SELECT} where k.id = ${id}::uuid`);
  return rows[0];
}

export async function listKeys(
  database: DbOrTx,
  filter: { status: string; search?: string | undefined },
  page: { sort: { field: string; direction: "asc" | "desc" }; limit: number; offset: number },
): Promise<{ rows: SqlRow[]; total: number }> {
  const where = sql`${STATUS_FILTER[filter.status] ?? sql`true`}
    and ${filter.search ? sql`k.name ilike ${filter.search}` : sql`true`}`;
  const order =
    { name: sql`k.name`, lastUsedAt: sql`k.last_used_at` }[page.sort.field] ?? sql`k.created_at`;
  const direction = page.sort.direction === "asc" ? sql`asc nulls first` : sql`desc nulls last`;
  const [rows, counted] = await Promise.all([
    rowsOf(
      database,
      sql`${KEY_SELECT} where ${where} order by ${order} ${direction}, k.id desc
        limit ${page.limit} offset ${page.offset}`,
    ),
    rowsOf(database, sql`select count(*)::int as total from api_keys k where ${where}`),
  ]);
  return { rows, total: Number(counted[0]?.total ?? 0) };
}

/** How many of these ids are existing branches. */
export async function branchesExist(database: DbOrTx, ids: readonly string[]): Promise<number> {
  const rows = await rowsOf(
    database,
    sql`select count(*)::int as found from branches where id in (${sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})`,
  );
  return Number(rows[0]?.found ?? 0);
}
