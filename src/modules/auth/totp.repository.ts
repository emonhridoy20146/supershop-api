/** OPS-10 (D-231): authenticator state, recovery codes and sign-in challenges. */
import { and, count, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { loginChallenges, recoveryCodes, sessions, users } from "../../db/schema";
import { newId } from "../../lib/ids";

export type ChallengeRow = typeof loginChallenges.$inferSelect;

export async function setPendingSecret(tx: Tx, userId: string, sealed: string): Promise<void> {
  await tx.update(users).set({ totpPendingSecretEnc: sealed }).where(eq(users.id, userId));
}

export async function enableTotp(tx: Tx, userId: string, sealed: string, at: Date, step: number) {
  await tx
    .update(users)
    .set({
      totpSecretEnc: sealed,
      totpEnabledAt: at,
      totpLastStep: step,
      totpPendingSecretEnc: null,
    })
    .where(eq(users.id, userId));
}

export async function disableTotp(tx: Tx, userId: string): Promise<void> {
  await tx
    .update(users)
    .set({
      totpSecretEnc: null,
      totpEnabledAt: null,
      totpLastStep: null,
      totpPendingSecretEnc: null,
    })
    .where(eq(users.id, userId));
  await tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId));
}

/** Records the step a code was accepted for; false when it (or a later one) was already used. */
export async function advanceStep(tx: Tx, userId: string, step: number): Promise<boolean> {
  const updated = await tx
    .update(users)
    .set({ totpLastStep: step })
    .where(and(eq(users.id, userId), or(isNull(users.totpLastStep), lt(users.totpLastStep, step))))
    .returning({ id: users.id });
  return updated.length > 0;
}

export async function replaceRecoveryCodes(
  tx: Tx,
  userId: string,
  hashes: readonly string[],
): Promise<void> {
  await tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId));
  await tx
    .insert(recoveryCodes)
    .values(hashes.map((codeHash) => ({ id: newId(), userId, codeHash })));
}

/** Marks an unused recovery code used; false when there is none. */
export async function useRecoveryCode(
  tx: Tx,
  userId: string,
  codeHash: string,
  at: Date,
): Promise<boolean> {
  const used = await tx
    .update(recoveryCodes)
    .set({ usedAt: at })
    .where(
      and(
        eq(recoveryCodes.userId, userId),
        eq(recoveryCodes.codeHash, codeHash),
        isNull(recoveryCodes.usedAt),
      ),
    )
    .returning({ id: recoveryCodes.id });
  return used.length > 0;
}

export async function recoveryCodesLeft(database: DbOrTx, userId: string): Promise<number> {
  const [row] = await database
    .select({ left: count() })
    .from(recoveryCodes)
    .where(and(eq(recoveryCodes.userId, userId), isNull(recoveryCodes.usedAt)));
  return row?.left ?? 0;
}

/** Lifts the "set up the authenticator first" limit from every session of the user. */
export async function releaseEnrolmentSessions(tx: Tx, userId: string): Promise<void> {
  await tx
    .update(sessions)
    .set({ totpEnrolmentRequired: false })
    .where(and(eq(sessions.userId, userId), eq(sessions.totpEnrolmentRequired, true)));
}

export async function insertChallenge(
  tx: Tx,
  values: { userId: string; tokenHash: string; expiresAt: Date },
): Promise<void> {
  await tx.insert(loginChallenges).values({ id: newId(), ...values });
}

/** A live challenge, locked; counts this attempt. */
export async function lockChallenge(
  tx: Tx,
  tokenHash: string,
  now: Date,
): Promise<ChallengeRow | undefined> {
  const [row] = await tx
    .update(loginChallenges)
    .set({ attempts: sql`${loginChallenges.attempts} + 1` })
    .where(
      and(
        eq(loginChallenges.tokenHash, tokenHash),
        isNull(loginChallenges.consumedAt),
        gt(loginChallenges.expiresAt, now),
      ),
    )
    .returning();
  return row;
}

/** A live challenge without counting an attempt (the SMS fallback). */
export async function findLiveChallenge(
  database: DbOrTx,
  tokenHash: string,
  now: Date,
): Promise<ChallengeRow | undefined> {
  const [row] = await database
    .select()
    .from(loginChallenges)
    .where(
      and(
        eq(loginChallenges.tokenHash, tokenHash),
        isNull(loginChallenges.consumedAt),
        gt(loginChallenges.expiresAt, now),
      ),
    );
  return row;
}

export async function consumeChallenge(tx: Tx, id: string, at: Date): Promise<void> {
  await tx.update(loginChallenges).set({ consumedAt: at }).where(eq(loginChallenges.id, id));
}
