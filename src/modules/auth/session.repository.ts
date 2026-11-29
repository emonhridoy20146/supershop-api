import { and, desc, eq, gt, isNull, ne, sql } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { sessions, users } from "../../db/schema";

export type SessionRow = typeof sessions.$inferSelect;
export type UserRow = typeof users.$inferSelect;
export type SessionEndReason = NonNullable<SessionRow["revokedReason"]>;

export async function findSessionByTokenHash(
  database: DbOrTx,
  tokenHash: string,
): Promise<{ session: SessionRow; user: UserRow } | undefined> {
  const [row] = await database
    .select({ session: sessions, user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(eq(sessions.tokenHash, tokenHash));
  return row;
}

export async function findSession(database: DbOrTx, sessionId: string) {
  const [row] = await database.select().from(sessions).where(eq(sessions.id, sessionId));
  return row;
}

export async function touchSession(database: DbOrTx, sessionId: string, at: Date): Promise<void> {
  await database.update(sessions).set({ lastSeenAt: at }).where(eq(sessions.id, sessionId));
}

export async function insertSession(
  database: DbOrTx,
  row: typeof sessions.$inferInsert,
): Promise<SessionRow> {
  const [session] = await database.insert(sessions).values(row).returning();
  if (!session) throw new Error("session insert returned nothing");
  return session;
}

/** Sessions that are not revoked, not past their absolute expiry, and not idle-expired. */
function live(now: Date) {
  return and(
    isNull(sessions.revokedAt),
    gt(sessions.expiresAt, now),
    sql`${sessions.lastSeenAt} + make_interval(mins => ${sessions.idleTimeoutMinutes}) > ${now}`,
  );
}

export function listLiveSessions(database: DbOrTx, userId: string, now: Date) {
  return database
    .select()
    .from(sessions)
    .where(and(eq(sessions.userId, userId), live(now)))
    .orderBy(desc(sessions.lastSeenAt), desc(sessions.id));
}

export async function revokeSession(
  database: DbOrTx,
  sessionId: string,
  reason: SessionEndReason,
  at: Date,
): Promise<boolean> {
  const revoked = await database
    .update(sessions)
    .set({ revokedAt: at, revokedReason: reason })
    .where(and(eq(sessions.id, sessionId), isNull(sessions.revokedAt)))
    .returning({ id: sessions.id });
  return revoked.length > 0;
}

/** Revokes every unrevoked session of a user, optionally keeping one; returns the ids revoked. */
export async function revokeUserSessions(
  database: DbOrTx,
  userId: string,
  reason: SessionEndReason,
  at: Date,
  exceptSessionId?: string,
): Promise<string[]> {
  const conditions = [eq(sessions.userId, userId), isNull(sessions.revokedAt)];
  if (exceptSessionId) conditions.push(ne(sessions.id, exceptSessionId));
  const revoked = await database
    .update(sessions)
    .set({ revokedAt: at, revokedReason: reason })
    .where(and(...conditions))
    .returning({ id: sessions.id });
  return revoked.map((row) => row.id);
}

/** Revokes every unrevoked session bound to a terminal (terminal deactivated). */
export async function revokeTerminalSessions(
  database: DbOrTx,
  terminalId: string,
  reason: SessionEndReason,
  at: Date,
): Promise<number> {
  const revoked = await database
    .update(sessions)
    .set({ revokedAt: at, revokedReason: reason })
    .where(and(eq(sessions.terminalId, terminalId), isNull(sessions.revokedAt)))
    .returning({ id: sessions.id });
  return revoked.length;
}
