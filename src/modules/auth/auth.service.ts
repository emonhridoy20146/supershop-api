import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import {
  BUSINESS_RULES,
  isBdMobile,
  maskPhone,
  normalizeBdPhone,
  type MeDto,
  type SecondStepRequiredDto,
  type SessionClient,
  type SessionDto,
} from "@supershop/shared";
import { env } from "../../config/env";
import { db, type DbOrTx } from "../../db/client";
import { AppError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import {
  hashSecret,
  secretNeedsRehash,
  verifyAgainstDummy,
  verifySecret,
} from "../../lib/password";
import type { AuthedContext, RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { summary as businessSummary } from "../org/business.service";
import { findCustomer } from "../customers/customers.repository";
import { sendSms } from "../sms/sms.service";
import { loadAccess } from "../users/access.service";
import * as authRepository from "./auth.repository";
import { assertPasswordFitsAccount } from "./password-policy";
import * as sessionRepository from "./session.repository";
import { hashSessionToken, newSessionToken, SESSION_LIFETIMES } from "./session-tokens";
import { isSessionLive } from "./session.service";
import { bannerOf, stop as stopImpersonation } from "../platform/impersonation.service";

const INVALID_CREDENTIALS = "The phone number, username or password is incorrect";

function identifierHint(identifier: string): string {
  const phone = normalizeBdPhone(identifier);
  if (phone) return maskPhone(phone);
  const value = identifier.trim();
  if (value.length <= 2) return "*".repeat(value.length);
  return `${value[0] ?? ""}${"*".repeat(Math.min(value.length - 2, 8))}${value.at(-1) ?? ""}`;
}

/** Phone numbers in any common form, otherwise a username (stored in lower case). */
function findStaffAccount(identifier: string) {
  const phone = normalizeBdPhone(identifier);
  if (phone && isBdMobile(phone)) return authRepository.findStaffByPhone(db, phone);
  return authRepository.findStaffByUsername(db, identifier.trim().toLowerCase());
}

/**
 * AUTH-05: a supplier-portal user by phone or e-mail. The account of a deactivated supplier
 * cannot sign in (reported as an inactive account).
 */
async function findSupplierAccount(identifier: string) {
  const value = identifier.trim();
  const phone = normalizeBdPhone(value);
  const row =
    phone && isBdMobile(phone)
      ? await authRepository.findSupplierUser(db, { phone })
      : value.includes("@")
        ? await authRepository.findSupplierUser(db, { email: value.toLowerCase() })
        : undefined;
  if (!row) return undefined;
  return row.supplierActive ? row.user : { ...row.user, isActive: false };
}

/**
 * FRN-05 (D-222): an investor-portal user by phone or e-mail; the account of an inactive
 * investor cannot sign in (reported as an inactive account).
 */
async function findInvestorAccount(identifier: string) {
  const value = identifier.trim();
  const phone = normalizeBdPhone(value);
  const row =
    phone && isBdMobile(phone)
      ? await authRepository.findInvestorUser(db, { phone })
      : value.includes("@")
        ? await authRepository.findInvestorUser(db, { email: value.toLowerCase() })
        : undefined;
  if (!row) return undefined;
  return row.investorActive ? row.user : { ...row.user, isActive: false };
}

/** External portals whose sign-in has a second step by SMS (AUTH-13, FRN-05). */
type PortalAudience = "supplier" | "investor";
const PORTAL_ACCOUNT: Readonly<
  Record<PortalAudience, (identifier: string) => ReturnType<typeof findSupplierAccount>>
> = {
  supplier: findSupplierAccount,
  investor: findInvestorAccount,
};
const SECOND_STEP_PURPOSE: Readonly<Record<PortalAudience, "supplier_login" | "investor_login">> = {
  supplier: "supplier_login",
  investor: "investor_login",
};

export async function buildMe(
  userId: string,
  sessionId: string,
  database: DbOrTx = db,
): Promise<MeDto> {
  const [user, session] = await Promise.all([
    authRepository.findUser(database, userId),
    sessionRepository.findSession(database, sessionId),
  ]);
  if (!user || !session)
    throw new AppError("UNAUTHENTICATED", "Your session has ended. Sign in again.");
  const access = await loadAccess(user, database);
  const [branches, business, customer] = await Promise.all([
    authRepository.activeBranchesOf(database, access.branchIds),
    businessSummary(),
    user.customerId ? findCustomer(database, user.customerId) : undefined,
  ]);
  return {
    user: {
      id: user.id,
      type: user.type,
      name: user.name,
      username: user.username,
      phone: user.phone,
      email: user.email,
      mustChangePassword: user.mustChangePassword,
      hasPin: user.pinHash !== null,
      lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
    },
    business,
    roles: access.roles,
    permissions: [...access.permissions].sort(),
    isOwner: access.isOwner,
    branches,
    session: {
      id: session.id,
      client: session.client,
      createdAt: session.createdAt.toISOString(),
      expiresAt: session.expiresAt.toISOString(),
    },
    customer: customer
      ? { id: customer.id, code: customer.code, name: customer.name, phone: customer.phone }
      : null,
    impersonation: await bannerOf(sessionId),
  };
}

export interface LoginOutcome {
  readonly me: MeDto;
  readonly token: string;
  readonly expiresAt: Date;
}

/**
 * Staff (AUTH-01, AUTH-09) and supplier-portal (AUTH-05) sign-in. Every outcome is audited. Failures look the same whether or
 * not the account exists, and take the same time (a dummy hash is verified).
 */
export async function login(
  context: RequestContext,
  input: {
    identifier: string;
    password: string;
    client: SessionClient;
    audience?: "staff" | PortalAudience | undefined;
  },
): Promise<LoginOutcome | SecondStepRequiredDto> {
  const now = new Date();
  const user =
    input.audience === undefined || input.audience === "staff"
      ? await findStaffAccount(input.identifier)
      : await PORTAL_ACCOUNT[input.audience](input.identifier);

  if (!user || !user.isActive || !user.passwordHash) {
    await verifyAgainstDummy(input.password);
    const reason = !user ? "unknown_account" : !user.isActive ? "inactive" : "no_password";
    await db.transaction((tx) =>
      audit.record(tx, context, {
        action: "auth.login_failed",
        entityType: "user",
        entityId: user?.id ?? null,
        actor: null,
        after: { identifier: identifierHint(input.identifier), reason },
      }),
    );
    throw new AppError("UNAUTHENTICATED", INVALID_CREDENTIALS);
  }

  if (user.lockedUntil && user.lockedUntil.getTime() > now.getTime()) {
    await db.transaction((tx) =>
      audit.record(tx, context, {
        action: "auth.login_blocked",
        entityType: "user",
        entityId: user.id,
        actor: null,
        after: { lockedUntil: user.lockedUntil },
      }),
    );
    // Same work and same answer as an unknown account (docs/06-security.md §1); the per-account
    // limiter gives the "try again in 15 minutes" message to real and unknown identifiers alike.
    await verifyAgainstDummy(input.password);
    throw new AppError("UNAUTHENTICATED", INVALID_CREDENTIALS);
  }

  const passwordHash = user.passwordHash;
  if (!(await verifySecret(passwordHash, input.password))) {
    await db.transaction(async (tx) => {
      const result = await authRepository.recordFailedLogin(tx, user.id, now);
      await audit.record(tx, context, {
        action: "auth.login_failed",
        entityType: "user",
        entityId: user.id,
        actor: null,
        after: { identifier: identifierHint(input.identifier), reason: "wrong_password" },
      });
      if (result.locked) {
        await audit.record(tx, context, {
          action: "auth.locked",
          entityType: "user",
          entityId: user.id,
          actor: null,
          after: { lockedUntil: result.lockedUntil },
        });
      }
    });
    throw new AppError("UNAUTHENTICATED", INVALID_CREDENTIALS);
  }

  // AUTH-13: a supplier-portal account proves it holds its mobile before a session opens.
  if (user.type === "supplier" || user.type === "investor") {
    return sendSecondStep(context, user, input.identifier, now, user.type);
  }
  const rehashed = secretNeedsRehash(passwordHash) ? await hashSecret(input.password) : null;
  return openSession(context, user, input.client, now, rehashed);
}

export function me(context: AuthedContext): Promise<MeDto> {
  return buildMe(context.actor.id, context.actor.sessionId);
}

export async function logout(context: AuthedContext): Promise<void> {
  const viewing = context.actor.impersonation;
  if (viewing) await stopImpersonation(context, "signed_out");
  await db.transaction(async (tx) => {
    const revoked = await sessionRepository.revokeSession(
      tx,
      context.actor.sessionId,
      "logout",
      new Date(),
    );
    if (revoked) {
      await audit.record(tx, context, {
        action: "auth.logout",
        entityType: "session",
        entityId: context.actor.sessionId,
        ...(viewing ? { actor: { id: viewing.impersonatorId, roleKeys: [] } } : {}),
      });
    }
  });
}

export async function listSessions(context: AuthedContext): Promise<SessionDto[]> {
  const rows = await sessionRepository.listLiveSessions(db, context.actor.id, new Date());
  return rows.map((row) => ({
    id: row.id,
    client: row.client,
    ip: row.ip,
    userAgent: row.userAgent,
    createdAt: row.createdAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    current: row.id === context.actor.sessionId,
  }));
}

/** Ends one of the caller's own sessions (AUTH-06). Another user's session is "not found". */
export async function revokeOwnSession(
  context: AuthedContext,
  sessionId: string,
): Promise<{ endedCurrent: boolean }> {
  const session = await sessionRepository.findSession(db, sessionId);
  if (!session || session.userId !== context.actor.id) throw notFound("Session");
  const now = new Date();
  if (!isSessionLive(session, now)) return { endedCurrent: false };
  await db.transaction(async (tx) => {
    if (await sessionRepository.revokeSession(tx, sessionId, "revoked_by_user", now)) {
      await audit.record(tx, context, {
        action: "auth.session_revoked",
        entityType: "session",
        entityId: sessionId,
        after: { client: session.client, ip: session.ip },
      });
    }
  });
  return { endedCurrent: sessionId === context.actor.sessionId };
}

/** "Sign out everywhere" (AUTH-06), keeping the current session unless asked not to. */
export async function revokeAllSessions(
  context: AuthedContext,
  keepCurrent: boolean,
): Promise<{ ended: number; endedCurrent: boolean }> {
  const ended = await db.transaction(async (tx) => {
    const revoked = await sessionRepository.revokeUserSessions(
      tx,
      context.actor.id,
      "signed_out_everywhere",
      new Date(),
      keepCurrent ? context.actor.sessionId : undefined,
    );
    await audit.record(tx, context, {
      action: "auth.sessions_revoked",
      entityType: "user",
      entityId: context.actor.id,
      after: { ended: revoked.length, keptCurrent: keepCurrent },
    });
    return revoked.length;
  });
  return { ended, endedCurrent: !keepCurrent };
}

/**
 * Changes the caller's own password. Every other session of the user is ended (AUTH-06); the
 * session making the change stays signed in.
 */
export async function changePassword(
  context: AuthedContext,
  input: { currentPassword: string; newPassword: string },
): Promise<{ endedSessions: number }> {
  const user = await authRepository.findUser(db, context.actor.id);
  if (!user?.passwordHash) throw notFound("User");
  if (!(await verifySecret(user.passwordHash, input.currentPassword))) {
    throw ruleError(BUSINESS_RULES.CURRENT_PASSWORD_INVALID, "The current password is incorrect", {
      field: "currentPassword",
    });
  }
  if (input.newPassword === input.currentPassword) {
    throw ruleError(BUSINESS_RULES.PASSWORD_POLICY, "Choose a password you have not been using", {
      field: "newPassword",
    });
  }
  assertPasswordFitsAccount(input.newPassword, user);

  const passwordHash = await hashSecret(input.newPassword);
  return db.transaction(async (tx) => {
    const now = new Date();
    await authRepository.updatePassword(tx, user.id, passwordHash, now);
    const ended = await sessionRepository.revokeUserSessions(
      tx,
      user.id,
      "password_changed",
      now,
      context.actor.sessionId,
    );
    await audit.record(tx, context, {
      action: "auth.password_changed",
      entityType: "user",
      entityId: user.id,
      after: { otherSessionsEnded: ended.length, wasRequired: user.mustChangePassword },
    });
    return { endedSessions: ended.length };
  });
}

/** Sets the caller's own POS PIN after confirming their password; other sessions end. */
export async function changePin(
  context: AuthedContext,
  input: { currentPassword: string; pin: string },
): Promise<{ endedSessions: number }> {
  const user = await authRepository.findUser(db, context.actor.id);
  if (!user?.passwordHash) throw notFound("User");
  if (!(await verifySecret(user.passwordHash, input.currentPassword))) {
    throw ruleError(BUSINESS_RULES.CURRENT_PASSWORD_INVALID, "The current password is incorrect", {
      field: "currentPassword",
    });
  }
  const pinHash = await hashSecret(input.pin);
  return db.transaction(async (tx) => {
    const now = new Date();
    await authRepository.updatePin(tx, user.id, pinHash, now);
    const ended = await sessionRepository.revokeUserSessions(
      tx,
      user.id,
      "pin_changed",
      now,
      context.actor.sessionId,
    );
    await audit.record(tx, context, {
      action: "auth.pin_changed",
      entityType: "user",
      entityId: user.id,
      after: { otherSessionsEnded: ended.length, hadPin: user.pinHash !== null },
    });
    return { endedSessions: ended.length };
  });
}

type SignInUser = NonNullable<Awaited<ReturnType<typeof findSupplierAccount>>>;

/** Opens a session for a user who has proved who they are. */
async function openSession(
  context: RequestContext,
  user: SignInUser,
  client: SessionClient,
  now: Date,
  rehashed: string | null,
): Promise<LoginOutcome> {
  const token = newSessionToken();
  const lifetime = SESSION_LIFETIMES[user.type];
  const session = await db.transaction(async (tx) => {
    await authRepository.recordSuccessfulLogin(tx, user.id, now, rehashed);
    const created = await sessionRepository.insertSession(tx, {
      id: newId(),
      userId: user.id,
      tokenHash: hashSessionToken(token),
      client: client,
      ip: context.ip,
      userAgent: context.userAgent,
      lastSeenAt: now,
      idleTimeoutMinutes: lifetime.idleMinutes,
      expiresAt: new Date(now.getTime() + lifetime.absoluteMinutes * 60_000),
    });
    const access = await loadAccess(user, tx);
    await audit.record(tx, context, {
      action: "auth.login",
      entityType: "session",
      entityId: created.id,
      actor: { id: user.id, roleKeys: access.roles.map((role) => role.key) },
      after: { client: client },
    });
    return created;
  });

  return { me: await buildMe(user.id, session.id), token, expiresAt: session.expiresAt };
}

const SECOND_STEP_TTL_MINUTES = 5;
const SECOND_STEP_MAX_ATTEMPTS = 5;
const WRONG_CODE = "The code is wrong or has expired. Sign in again.";

const SECOND_STEP_HASH_PREFIX: Readonly<Record<PortalAudience, string>> = {
  supplier: "supplier-login",
  investor: "investor-login",
};

function secondStepHash(audience: PortalAudience, phone: string, code: string): string {
  return createHmac("sha256", env.SESSION_SECRET)
    .update(`${SECOND_STEP_HASH_PREFIX[audience]}:${phone}:${code}`)
    .digest("hex");
}

/** AUTH-13: after the password, a 6-digit code by SMS to the account's own mobile. */
async function sendSecondStep(
  context: RequestContext,
  user: SignInUser,
  identifier: string,
  now: Date,
  audience: PortalAudience,
): Promise<SecondStepRequiredDto> {
  const purpose = SECOND_STEP_PURPOSE[audience];
  const phone = user.phone;
  if (!phone) {
    await db.transaction((tx) =>
      audit.record(tx, context, {
        action: "auth.login_failed",
        entityType: "user",
        entityId: user.id,
        actor: null,
        after: { identifier: identifierHint(identifier), reason: "no_phone_for_code" },
      }),
    );
    throw ruleError(
      BUSINESS_RULES.SECOND_STEP_UNAVAILABLE,
      "Your account has no mobile number for the sign-in code; ask the shop to add it",
    );
  }
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const expiresAt = new Date(now.getTime() + SECOND_STEP_TTL_MINUTES * 60_000);
  await db.transaction(async (tx) => {
    const active = await authRepository.lockActiveCode(tx, phone, purpose);
    if (active) await authRepository.consumeCode(tx, active.id, now);
    await authRepository.insertCode(tx, {
      id: newId(),
      phone,
      purpose,
      codeHash: secondStepHash(audience, phone, code),
      expiresAt,
    });
    await audit.record(tx, context, {
      action: "auth.second_step_sent",
      entityType: "user",
      entityId: user.id,
      actor: null,
      after: { phone: maskPhone(phone) },
    });
  });
  await sendSms({
    to: phone,
    template: "otp",
    values: { code, minutes: String(SECOND_STEP_TTL_MINUTES) },
  });
  return {
    twoStep: true,
    phoneHint: maskPhone(phone),
    expiresAt: expiresAt.toISOString(),
    resendAfterSeconds: 60,
  };
}

/** AUTH-13: the second step of a supplier- or investor-portal sign-in. */
export async function verifyLogin(
  context: RequestContext,
  input: { identifier: string; code: string; client: SessionClient; audience: PortalAudience },
): Promise<LoginOutcome> {
  const now = new Date();
  const purpose = SECOND_STEP_PURPOSE[input.audience];
  const user = await PORTAL_ACCOUNT[input.audience](input.identifier);
  const phone = user?.isActive ? user.phone : null;
  const outcome = phone
    ? await db.transaction(async (tx) => {
        const active = await authRepository.lockActiveCode(tx, phone, purpose);
        if (!active || active.expiresAt <= now) {
          if (active) await authRepository.consumeCode(tx, active.id, now);
          return active ? "expired" : "no_code";
        }
        const attempts = await authRepository.countAttempt(tx, active.id);
        const expected = Buffer.from(active.codeHash, "hex");
        const given = Buffer.from(secondStepHash(input.audience, phone, input.code), "hex");
        if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
          if (attempts >= SECOND_STEP_MAX_ATTEMPTS) {
            await authRepository.consumeCode(tx, active.id, now);
          }
          return "wrong_code";
        }
        await authRepository.consumeCode(tx, active.id, now);
        return "ok";
      })
    : "unknown_account";
  if (outcome !== "ok" || !user) {
    await db.transaction((tx) =>
      audit.record(tx, context, {
        action: "auth.login_failed",
        entityType: "user",
        entityId: user?.id ?? null,
        actor: null,
        after: { identifier: identifierHint(input.identifier), reason: `second_step_${outcome}` },
      }),
    );
    throw new AppError("UNAUTHENTICATED", WRONG_CODE);
  }
  return openSession(context, user, input.client, now, null);
}
