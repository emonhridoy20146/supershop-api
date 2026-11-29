import { db, type DbOrTx } from "../../db/client";
import { loadAccess, type UserAccess } from "../users/access.service";
import * as sessionRepository from "./session.repository";
import type { SessionRow, UserRow } from "./session.repository";
import { hashSessionToken, isWellFormedToken, SESSION_TOUCH_INTERVAL_MS } from "./session-tokens";

export interface AuthenticatedSession {
  readonly session: SessionRow;
  readonly user: UserRow;
  readonly access: UserAccess;
}

export function isSessionLive(session: SessionRow, now: Date): boolean {
  if (session.revokedAt !== null) return false;
  if (session.expiresAt.getTime() <= now.getTime()) return false;
  const idleUntil = session.lastSeenAt.getTime() + session.idleTimeoutMinutes * 60_000;
  return idleUntil > now.getTime();
}

/**
 * Resolves a bearer or cookie token to a live session of an active user, with the user's current
 * roles, permissions and branches. Returns null for anything else; callers answer 401.
 */
export async function authenticate(
  token: string,
  now: Date = new Date(),
  database: DbOrTx = db,
): Promise<AuthenticatedSession | null> {
  if (!isWellFormedToken(token)) return null;
  const found = await sessionRepository.findSessionByTokenHash(database, hashSessionToken(token));
  if (!found) return null;
  const { session, user } = found;
  if (!isSessionLive(session, now) || !user.isActive) return null;

  if (now.getTime() - session.lastSeenAt.getTime() >= SESSION_TOUCH_INTERVAL_MS) {
    await sessionRepository.touchSession(database, session.id, now);
  }
  return { session, user, access: await loadAccess(user, database) };
}

/** Ends a user's sessions (deactivation, password reset, role change …); returns how many. */
export async function endSessionsOfUser(
  database: DbOrTx,
  userId: string,
  reason: sessionRepository.SessionEndReason,
  exceptSessionId?: string,
): Promise<number> {
  const ended = await sessionRepository.revokeUserSessions(
    database,
    userId,
    reason,
    new Date(),
    exceptSessionId,
  );
  return ended.length;
}

export function liveSessionsOf(userId: string, now: Date = new Date(), database: DbOrTx = db) {
  return sessionRepository.listLiveSessions(database, userId, now);
}

/** Ends every session bound to a terminal; returns how many. */
export function endSessionsOfTerminal(database: DbOrTx, terminalId: string): Promise<number> {
  return sessionRepository.revokeTerminalSessions(
    database,
    terminalId,
    "revoked_by_admin",
    new Date(),
  );
}
