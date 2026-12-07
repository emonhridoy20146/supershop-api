/** "View as user" periods (OPS-08; task 7.16, D-184). */
import { and, eq, isNull, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { impersonations, sessions, users } from "../../db/schema";
import { rowsOf, type SqlRow } from "../reports/report-kit";

export type ImpersonationRow = typeof impersonations.$inferSelect;
export type UserRow = typeof users.$inferSelect;

export async function findUser(database: DbOrTx, id: string): Promise<UserRow | undefined> {
  const [row] = await database.select().from(users).where(eq(users.id, id));
  return row;
}

export async function findImpersonation(
  database: DbOrTx,
  id: string,
): Promise<ImpersonationRow | undefined> {
  const [row] = await database.select().from(impersonations).where(eq(impersonations.id, id));
  return row;
}

export async function insertImpersonation(
  tx: Tx,
  row: typeof impersonations.$inferInsert,
): Promise<void> {
  await tx.insert(impersonations).values(row);
}

/** Ends it (if not yet ended) and unhooks it from its session; false when already ended. */
export async function endImpersonation(
  database: DbOrTx,
  id: string,
  reason: "stopped" | "expired" | "signed_out",
  at: Date,
): Promise<boolean> {
  const ended = await database
    .update(impersonations)
    .set({ endedAt: at, endReason: reason })
    .where(and(eq(impersonations.id, id), isNull(impersonations.endedAt)))
    .returning({ sessionId: impersonations.sessionId });
  await database
    .update(sessions)
    .set({ impersonationId: null })
    .where(eq(sessions.impersonationId, id));
  return ended.length > 0;
}

export async function hookSession(tx: Tx, sessionId: string, id: string): Promise<void> {
  await tx.update(sessions).set({ impersonationId: id }).where(eq(sessions.id, sessionId));
}

export async function sessionImpersonation(
  database: DbOrTx,
  sessionId: string,
): Promise<string | null> {
  const [row] = await database
    .select({ impersonationId: sessions.impersonationId })
    .from(sessions)
    .where(eq(sessions.id, sessionId));
  return row?.impersonationId ?? null;
}

const SELECT = sql`
  select i.*, iu.name as impersonator_name, tu.name as target_name
  from impersonations i join users iu on iu.id = i.impersonator_id join users tu on tu.id = i.target_user_id`;

export async function findDetailed(database: DbOrTx, id: string): Promise<SqlRow | undefined> {
  const rows = await rowsOf(database, sql`${SELECT} where i.id = ${id}::uuid`);
  return rows[0];
}

export async function list(
  database: DbOrTx,
  filter: {
    impersonatorId?: string | undefined;
    targetUserId?: string | undefined;
    active?: boolean | undefined;
  },
  page: { direction: "asc" | "desc"; limit: number; offset: number },
): Promise<{ rows: SqlRow[]; total: number }> {
  const activeSql = sql`(i.ended_at is null and i.ends_at > now())`;
  const activeFilter = (active: boolean) => (active ? activeSql : sql`not ${activeSql}`);
  const where = sql`${filter.impersonatorId ? sql`i.impersonator_id = ${filter.impersonatorId}::uuid` : sql`true`}
    and ${filter.targetUserId ? sql`i.target_user_id = ${filter.targetUserId}::uuid` : sql`true`}
    and ${filter.active === undefined ? sql`true` : activeFilter(filter.active)}`;
  const direction = page.direction === "asc" ? sql`asc` : sql`desc`;
  const [rows, counted] = await Promise.all([
    rowsOf(
      database,
      sql`${SELECT} where ${where} order by i.started_at ${direction}, i.id ${direction}
        limit ${page.limit} offset ${page.offset}`,
    ),
    rowsOf(database, sql`select count(*)::int as total from impersonations i where ${where}`),
  ]);
  return { rows, total: Number(counted[0]?.total ?? 0) };
}
