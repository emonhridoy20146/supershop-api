/**
 * OPS-10 (task 8.2a, D-231): staff two-factor sign-in with an authenticator app (TOTP, RFC 6238)
 * and one-time recovery codes. The secret is sealed (AES-256-GCM, `lib/secret-box`); a code is
 * accepted once (its 30-second step must be later than the last one used). Recovery codes and
 * sign-in challenges are stored as HMACs only.
 */
import { createHmac, randomBytes, randomInt } from "node:crypto";
import {
  BUSINESS_RULES,
  RECOVERY_CODE_COUNT,
  normaliseRecoveryCode,
  type RecoveryCodesDto,
  type SecondFactorStatusDto,
  type TotpEnrolmentDto,
} from "@supershop/shared";
import { authenticator } from "otplib";
import { env } from "../../config/env";
import { db, type Tx } from "../../db/client";
import { notFound, ruleError } from "../../lib/errors";
import { verifySecret } from "../../lib/password";
import type { AuthedContext } from "../../lib/request-context";
import { seal, unseal } from "../../lib/secret-box";
import * as audit from "../audit/audit.service";
import { summary as businessSummary } from "../org/business.service";
import { getSetting } from "../org/settings.service";
import * as authRepository from "./auth.repository";
import * as sessionRepository from "./session.repository";
import * as totpRepository from "./totp.repository";

const SEAL_PURPOSE = "totp-secret";
const SECRET_BYTES = 20;
const STEP_SECONDS = 30;
const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60_000;
const CHALLENGE_BYTES = 32;
export const CHALLENGE_TTL_MINUTES = 5;
export const CHALLENGE_MAX_ATTEMPTS = 5;
/** Base 32 without the look-alikes I, O, 0 and 1. */
const RECOVERY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const RECOVERY_GROUP = 5;
const RECOVERY_LENGTH = RECOVERY_GROUP + RECOVERY_GROUP;

/** Whether any of the roles must use the authenticator (setting `security.totpRequiredRoles`). */
export async function totpRequiredFor(roleKeys: readonly string[]): Promise<boolean> {
  const required: readonly string[] = await getSetting("security.totpRequiredRoles");
  return roleKeys.some((key) => required.includes(key));
}

/** The 30-second step the code is valid for (one step of clock drift either way), or null. */
function stepOf(secret: string, code: string, now: Date): number | null {
  const check = authenticator.clone({ epoch: now.getTime(), window: 1 });
  const delta = check.checkDelta(code, secret);
  if (delta === null) return null;
  return Math.floor(now.getTime() / MS_PER_SECOND / STEP_SECONDS) + delta;
}

/** Accepts an authenticator code for a user once; false when wrong or already used. */
export async function acceptTotp(
  tx: Tx,
  user: { readonly id: string; readonly totpSecretEnc: string | null },
  code: string,
  now: Date,
): Promise<boolean> {
  if (!user.totpSecretEnc) return false;
  const step = stepOf(unseal(SEAL_PURPOSE, user.totpSecretEnc), code, now);
  return step !== null && totpRepository.advanceStep(tx, user.id, step);
}

function recoveryHash(userId: string, code: string): string {
  return createHmac("sha256", env.SESSION_SECRET)
    .update(`recovery-code:${userId}:${normaliseRecoveryCode(code)}`)
    .digest("hex");
}

export function acceptRecoveryCode(tx: Tx, userId: string, code: string, now: Date) {
  return totpRepository.useRecoveryCode(tx, userId, recoveryHash(userId, code), now);
}

function newRecoveryCode(): string {
  const characters = Array.from(
    { length: RECOVERY_LENGTH },
    () => RECOVERY_ALPHABET[randomInt(0, RECOVERY_ALPHABET.length)] ?? "",
  ).join("");
  return `${characters.slice(0, RECOVERY_GROUP)}-${characters.slice(RECOVERY_GROUP)}`;
}

async function issueRecoveryCodes(tx: Tx, userId: string): Promise<RecoveryCodesDto> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode);
  await totpRepository.replaceRecoveryCodes(
    tx,
    userId,
    codes.map((code) => recoveryHash(userId, code)),
  );
  return { codes };
}

export function challengeHash(token: string): string {
  return createHmac("sha256", env.SESSION_SECRET).update(`login-challenge:${token}`).digest("hex");
}

/** A sign-in challenge after a right password; the token goes back with the code. */
export async function createChallenge(
  userId: string,
  now: Date,
): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(CHALLENGE_BYTES).toString("base64url");
  const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MINUTES * MS_PER_MINUTE);
  await db.transaction((tx) =>
    totpRepository.insertChallenge(tx, { userId, tokenHash: challengeHash(token), expiresAt }),
  );
  return { token, expiresAt };
}

async function ownUser(context: AuthedContext) {
  const user = await authRepository.findUser(db, context.actor.id);
  if (!user || user.type !== "staff") throw notFound("User");
  return user;
}

async function assertPassword(passwordHash: string | null, password: string): Promise<void> {
  if (!passwordHash || !(await verifySecret(passwordHash, password))) {
    throw ruleError(BUSINESS_RULES.CURRENT_PASSWORD_INVALID, "The password is incorrect", {
      field: "password",
    });
  }
}

function wrongCode(): never {
  throw ruleError(BUSINESS_RULES.SECOND_FACTOR_CODE_INVALID, "The code is wrong or has expired", {
    field: "code",
  });
}

/** OPS-10: where the caller's two-factor sign-in stands. */
export async function status(context: AuthedContext): Promise<SecondFactorStatusDto> {
  const user = await ownUser(context);
  const [session, required, left, smsFallback] = await Promise.all([
    sessionRepository.findSession(db, context.actor.sessionId),
    totpRequiredFor(context.actor.roleKeys),
    totpRepository.recoveryCodesLeft(db, user.id),
    getSetting("security.smsSecondFactorFallback"),
  ]);
  return {
    totpEnabled: user.totpEnabledAt !== null,
    enabledAt: user.totpEnabledAt?.toISOString() ?? null,
    required,
    enrolmentPending: session?.totpEnrolmentRequired ?? false,
    recoveryCodesLeft: left,
    smsFallback,
  };
}

/** OPS-10: a new secret to add to the app; it works once its first code is confirmed. */
export async function startEnrolment(
  context: AuthedContext,
  password: string,
): Promise<TotpEnrolmentDto> {
  const user = await ownUser(context);
  await assertPassword(user.passwordHash, password);
  if (user.totpEnabledAt) {
    throw ruleError(BUSINESS_RULES.TOTP_ALREADY_ON, "The authenticator app is already set up");
  }
  const secret = authenticator.generateSecret(SECRET_BYTES);
  await db.transaction((tx) =>
    totpRepository.setPendingSecret(tx, user.id, seal(SEAL_PURPOSE, secret)),
  );
  const issuer = (await businessSummary()).name;
  const account = user.username ?? user.phone ?? user.name;
  return { secret, otpauthUrl: authenticator.keyuri(account, issuer, secret), issuer, account };
}

/** OPS-10: the first code switches the app on, lifts the setup limit and gives recovery codes. */
export async function confirmEnrolment(
  context: AuthedContext,
  code: string,
  now = new Date(),
): Promise<RecoveryCodesDto> {
  const user = await ownUser(context);
  if (user.totpEnabledAt) {
    throw ruleError(BUSINESS_RULES.TOTP_ALREADY_ON, "The authenticator app is already set up");
  }
  if (!user.totpPendingSecretEnc) {
    throw ruleError(BUSINESS_RULES.TOTP_NOT_ON, "Start setting up the authenticator app first");
  }
  const sealed = user.totpPendingSecretEnc;
  const step = stepOf(unseal(SEAL_PURPOSE, sealed), code, now);
  if (step === null) wrongCode();
  return db.transaction(async (tx) => {
    await totpRepository.enableTotp(tx, user.id, sealed, now, step);
    await totpRepository.releaseEnrolmentSessions(tx, user.id);
    const codes = await issueRecoveryCodes(tx, user.id);
    await audit.record(tx, context, {
      action: "auth.totp_enrolled",
      entityType: "user",
      entityId: user.id,
      after: { recoveryCodes: codes.codes.length },
    });
    return codes;
  });
}

/** OPS-10: new recovery codes against a current code; the old ones stop working. */
export async function regenerateRecoveryCodes(
  context: AuthedContext,
  code: string,
  now = new Date(),
): Promise<RecoveryCodesDto> {
  const user = await ownUser(context);
  if (!user.totpEnabledAt) {
    throw ruleError(BUSINESS_RULES.TOTP_NOT_ON, "Set up the authenticator app first");
  }
  return db.transaction(async (tx) => {
    if (!(await acceptTotp(tx, user, code, now))) wrongCode();
    const codes = await issueRecoveryCodes(tx, user.id);
    await audit.record(tx, context, {
      action: "auth.recovery_codes_generated",
      entityType: "user",
      entityId: user.id,
      after: { recoveryCodes: codes.codes.length },
    });
    return codes;
  });
}

/** OPS-10: switches the app off (password and a current code); refused while a role needs it. */
export async function disable(
  context: AuthedContext,
  input: { password: string; code: string },
  now = new Date(),
): Promise<SecondFactorStatusDto> {
  const user = await ownUser(context);
  await assertPassword(user.passwordHash, input.password);
  if (!user.totpEnabledAt) {
    throw ruleError(BUSINESS_RULES.TOTP_NOT_ON, "The authenticator app is not set up");
  }
  if (await totpRequiredFor(context.actor.roleKeys)) {
    throw ruleError(BUSINESS_RULES.TOTP_REQUIRED, "Your role requires the authenticator app");
  }
  await db.transaction(async (tx) => {
    if (!(await acceptTotp(tx, user, input.code, now))) wrongCode();
    await totpRepository.disableTotp(tx, user.id);
    await audit.record(tx, context, {
      action: "auth.totp_disabled",
      entityType: "user",
      entityId: user.id,
    });
  });
  return status(context);
}
