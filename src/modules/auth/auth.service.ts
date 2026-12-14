import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import {
  BUSINESS_RULES,
  isBdMobile,
  maskPhone,
  normalizeBdPhone,
  type MeDto,
  type SecondStepMethod,
  type SecondStepRequiredDto,
  type SessionClient,
  type SessionDto,
  type TrustedDeviceDto,
} from "@supershop/shared";
import { env } from "../../config/env";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { AppError, forbidden, notFound, ruleError } from "../../lib/errors";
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
import { getSetting } from "../org/settings.service";
import { findCustomer } from "../customers/customers.repository";
import { sendSms } from "../sms/sms.service";
import { loadAccess } from "../users/access.service";
import * as authRepository from "./auth.repository";
import { assertPasswordFitsAccount } from "./password-policy";
import * as sessionRepository from "./session.repository";
import * as totpRepository from "./totp.repository";
import * as totp from "./totp.service";
import { backOfficeAllows, staffSessionLifetime } from "./network-policy";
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

/**
 * Sign-ins with a second step by SMS: the external portals always (AUTH-13, FRN-05), staff of the
 * roles in `security.staffSecondFactorRoles` (AUTH-03, D-228).
 */
type PortalAudience = "supplier" | "investor";
type SecondStepAudience = PortalAudience | "staff";
const PORTAL_ACCOUNT: Readonly<
  Record<SecondStepAudience, (identifier: string) => ReturnType<typeof findSupplierAccount>>
> = {
  supplier: findSupplierAccount,
  investor: findInvestorAccount,
  staff: findStaffAccount,
};
const SECOND_STEP_PURPOSE: Readonly<
  Record<SecondStepAudience, "supplier_login" | "investor_login" | "staff_second_factor">
> = {
  supplier: "supplier_login",
  investor: "investor_login",
  staff: "staff_second_factor",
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
  const [branches, business, customer, impersonation, ownerMayApproveOwn, smallTeamMode] =
    await Promise.all([
      authRepository.activeBranchesOf(database, access.branchIds),
      businessSummary(),
      user.customerId ? findCustomer(database, user.customerId) : undefined,
      bannerOf(sessionId),
      access.isOwner ? getSetting("security.ownerMayApproveOwn", undefined, database) : false,
      user.type === "staff" ? getSetting("security.smallTeamMode", undefined, database) : false,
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
      totpEnabled: user.totpEnabledAt !== null,
      totpEnrolmentRequired: session.totpEnrolmentRequired,
      lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
    },
    business,
    roles: access.roles,
    permissions: [...access.permissions].sort(),
    isOwner: access.isOwner,
    // D-272/D-273: the owner in person, or anyone in small-team mode (never while viewed as).
    mayApproveOwn:
      impersonation === null && ((access.isOwner && ownerMayApproveOwn) || smallTeamMode),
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
    impersonation,
  };
}

export interface LoginOutcome {
  readonly me: MeDto;
  readonly token: string;
  readonly expiresAt: Date;
  /** AUTH-03: a device remembered after the code, for the client to keep and send back. */
  readonly trustedDevice?: { readonly token: string; readonly expiresAt: Date };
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
    /** AUTH-03: a remembered-device token (body for apps, cookie for the browser). */
    deviceToken?: string | undefined;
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
  // AUTH-03, OPS-10: a second step unless this device was remembered — the authenticator when
  // set up, otherwise an SMS code; a role that requires the authenticator then has to set it up.
  await assertNetworkAllowed(context, user, input.client);
  const plan = await secondFactorPlan(user);
  const rehashed = secretNeedsRehash(passwordHash) ? await hashSecret(input.password) : null;
  if (plan.enrolled || plan.smsRequired || plan.totpRequired) {
    const device = input.deviceToken
      ? await authRepository.findTrustedDevice(db, user.id, deviceHash(input.deviceToken), now)
      : undefined;
    if (!device) {
      // Not set up yet: the SMS code proves the account's own mobile before the app can be set
      // up, so a password alone never enrols someone else's authenticator.
      return plan.enrolled
        ? authenticatorStep(user, now)
        : sendSecondStep(context, user, input.identifier, now, "staff");
    }
    await db.transaction((tx) => authRepository.touchTrustedDevice(tx, device.id, now));
  }
  return openSession(
    context,
    user,
    input.client,
    now,
    rehashed,
    plan.totpRequired && !plan.enrolled,
  );
}

interface SecondFactorPlan {
  /** AUTH-03: a role must confirm by SMS. */
  readonly smsRequired: boolean;
  /** OPS-10: a role must use the authenticator. */
  readonly totpRequired: boolean;
  /** OPS-10: the authenticator is set up. */
  readonly enrolled: boolean;
}

/** AUTH-03, OPS-10: what a staff sign-in must prove after the password. */
async function secondFactorPlan(user: SignInUser): Promise<SecondFactorPlan> {
  if (user.type !== "staff") return { smsRequired: false, totpRequired: false, enrolled: false };
  const smsRoles: readonly string[] = await getSetting("security.staffSecondFactorRoles");
  const access = await loadAccess(user);
  const roleKeys = access.roles.map((role) => role.key);
  return {
    smsRequired: roleKeys.some((key) => smsRoles.includes(key)),
    totpRequired: await totp.totpRequiredFor(roleKeys),
    enrolled: user.totpEnabledAt !== null,
  };
}

/** OPS-10: the authenticator step — a challenge to answer, and no SMS until asked for. */
async function authenticatorStep(user: SignInUser, now: Date): Promise<SecondStepRequiredDto> {
  const [challenge, smsFallback, rememberDeviceDays] = await Promise.all([
    totp.createChallenge(user.id, now),
    getSetting("security.smsSecondFactorFallback"),
    getSetting("security.trustedDeviceDays"),
  ]);
  const methods: SecondStepMethod[] = ["totp", "recovery_code"];
  return {
    twoStep: true,
    phoneHint: null,
    expiresAt: challenge.expiresAt.toISOString(),
    resendAfterSeconds: 0,
    rememberDeviceDays,
    methods: smsFallback && user.phone ? [...methods, "sms"] : methods,
    challenge: challenge.token,
  };
}

/** OPS-10: the authenticator is not at hand — the sign-in code by SMS instead (if allowed). */
export async function requestSmsCode(
  context: RequestContext,
  input: { identifier: string; challenge: string },
): Promise<SecondStepRequiredDto> {
  const now = new Date();
  const [user, smsFallback] = await Promise.all([
    findStaffAccount(input.identifier),
    getSetting("security.smsSecondFactorFallback"),
  ]);
  const challenge = await totpRepository.findLiveChallenge(
    db,
    totp.challengeHash(input.challenge),
    now,
  );
  if (!user?.isActive || !challenge || challenge.userId !== user.id) {
    throw new AppError("UNAUTHENTICATED", WRONG_CODE);
  }
  if (!smsFallback) {
    throw ruleError(
      BUSINESS_RULES.SECOND_STEP_UNAVAILABLE,
      "Use the authenticator app or a recovery code",
    );
  }
  const sent = await sendSecondStep(context, user, input.identifier, now, "staff");
  return { ...sent, challenge: input.challenge };
}

/** AUTH-03: the stored form of a remembered-device token (the token itself is never stored). */
function deviceHash(token: string): string {
  return createHmac("sha256", env.SESSION_SECRET).update(`trusted-device:${token}`).digest("hex");
}

const TRUSTED_DEVICE_TOKEN_BYTES = 32;
const DAY_MS = 86_400_000;

/** AUTH-03: remembers the device the code was entered on; returns the token for the client. */
async function trustDevice(
  context: RequestContext,
  actor: { readonly id: string; readonly roleKeys: readonly string[] },
  now: Date,
): Promise<LoginOutcome["trustedDevice"]> {
  const userId = actor.id;
  const days = await getSetting("security.trustedDeviceDays");
  if (days === 0) return undefined;
  const token = randomBytes(TRUSTED_DEVICE_TOKEN_BYTES).toString("base64url");
  const expiresAt = new Date(now.getTime() + days * DAY_MS);
  await db.transaction(async (tx) => {
    const id = newId();
    await authRepository.insertTrustedDevice(tx, {
      id,
      userId,
      deviceHash: deviceHash(token),
      expiresAt,
    });
    await audit.record(tx, context, {
      action: "auth.device_trusted",
      entityType: "user",
      entityId: userId,
      actor,
      after: { trustedDeviceId: id, expiresAt: expiresAt.toISOString() },
    });
  });
  return { token, expiresAt };
}

/** AUTH-03: the caller's remembered devices. */
export async function trustedDevices(context: AuthedContext): Promise<TrustedDeviceDto[]> {
  const rows = await authRepository.listTrustedDevices(db, context.actor.id, new Date());
  return rows.map((row) => ({
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt.toISOString(),
  }));
}

/** AUTH-03: forgets every device the caller asked to be remembered (audited). */
export async function forgetTrustedDevices(context: AuthedContext): Promise<{ forgotten: number }> {
  const forgotten = await db.transaction((tx) =>
    clearDevices(tx, context, context.actor.id, "asked"),
  );
  return { forgotten };
}

async function clearDevices(
  tx: Tx,
  context: RequestContext,
  userId: string,
  reason: "asked" | "password_changed" | "signed_out_everywhere",
): Promise<number> {
  const forgotten = await authRepository.clearTrustedDevices(tx, userId, new Date());
  if (forgotten > 0) {
    await audit.record(tx, context, {
      action: "auth.trusted_devices_cleared",
      entityType: "user",
      entityId: userId,
      after: { forgotten, reason },
    });
  }
  return forgotten;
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
    await clearDevices(tx, context, context.actor.id, "signed_out_everywhere");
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
    await clearDevices(tx, context, user.id, "password_changed");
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

/**
 * 06 §12a (D-232): staff sign in only from the back-office allow-list (when it is on for this
 * kind of session); a refusal is audited and says nothing about the account.
 */
async function assertNetworkAllowed(
  context: RequestContext,
  user: SignInUser,
  client: SessionClient,
): Promise<void> {
  if (user.type !== "staff" || (await backOfficeAllows(context.ip, client))) return;
  await db.transaction((tx) =>
    audit.record(tx, context, {
      action: "auth.login_blocked",
      entityType: "user",
      entityId: user.id,
      actor: null,
      after: { reason: "ip_not_allowed", client },
    }),
  );
  throw forbidden("Sign-in is not allowed from this network", {
    rule: BUSINESS_RULES.IP_NOT_ALLOWED,
  });
}

/** Opens a session for a user who has proved who they are. */
async function openSession(
  context: RequestContext,
  user: SignInUser,
  client: SessionClient,
  now: Date,
  rehashed: string | null,
  totpEnrolmentRequired = false,
): Promise<LoginOutcome> {
  await assertNetworkAllowed(context, user, client);
  const token = newSessionToken();
  const roleKeys = (await loadAccess(user)).roles.map((role) => role.key);
  const lifetime =
    user.type === "staff" ? await staffSessionLifetime(roleKeys) : SESSION_LIFETIMES[user.type];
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
      totpEnrolmentRequired,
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

const SECOND_STEP_HASH_PREFIX: Readonly<Record<SecondStepAudience, string>> = {
  supplier: "supplier-login",
  investor: "investor-login",
  staff: "staff-login",
};

function secondStepHash(audience: SecondStepAudience, phone: string, code: string): string {
  return createHmac("sha256", env.SESSION_SECRET)
    .update(`${SECOND_STEP_HASH_PREFIX[audience]}:${phone}:${code}`)
    .digest("hex");
}

/** AUTH-13, AUTH-03: after the password, a 6-digit code by SMS to the account's own mobile. */
async function sendSecondStep(
  context: RequestContext,
  user: SignInUser,
  identifier: string,
  now: Date,
  audience: SecondStepAudience,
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
    rememberDeviceDays: audience === "staff" ? await getSetting("security.trustedDeviceDays") : 0,
    methods: ["sms"],
    challenge: null,
  };
}

/** AUTH-13, AUTH-03: the second step of a portal or staff sign-in. */
export async function verifyLogin(
  context: RequestContext,
  input: {
    identifier: string;
    code: string;
    client: SessionClient;
    audience: SecondStepAudience;
    rememberDevice: boolean;
    method?: SecondStepMethod | undefined;
    challenge?: string | undefined;
  },
): Promise<LoginOutcome> {
  const now = new Date();
  if (input.method === "totp" || input.method === "recovery_code") {
    return verifyAuthenticator(context, { ...input, method: input.method }, now);
  }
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
  const challenge = input.challenge;
  if (challenge) {
    await db.transaction(async (tx) => {
      const live = await totpRepository.lockChallenge(tx, totp.challengeHash(challenge), now);
      if (live?.userId === user.id) await totpRepository.consumeChallenge(tx, live.id, now);
    });
  }
  const plan = await secondFactorPlan(user);
  return finishSecondStep(context, user, input, now, plan.totpRequired && !plan.enrolled);
}

async function finishSecondStep(
  context: RequestContext,
  user: SignInUser,
  input: { client: SessionClient; audience: SecondStepAudience; rememberDevice: boolean },
  now: Date,
  totpEnrolmentRequired: boolean,
): Promise<LoginOutcome> {
  const opened = await openSession(context, user, input.client, now, null, totpEnrolmentRequired);
  const remember = input.audience === "staff" && input.rememberDevice;
  const actor = { id: user.id, roleKeys: opened.me.roles.map((role) => role.key) };
  const trustedDevice = remember ? await trustDevice(context, actor, now) : undefined;
  return trustedDevice ? { ...opened, trustedDevice } : opened;
}

/** OPS-10: the second step answered with the authenticator's code or a recovery code. */
async function verifyAuthenticator(
  context: RequestContext,
  input: {
    identifier: string;
    code: string;
    client: SessionClient;
    audience: SecondStepAudience;
    rememberDevice: boolean;
    method: "totp" | "recovery_code";
    challenge?: string | undefined;
  },
  now: Date,
): Promise<LoginOutcome> {
  const user = input.audience === "staff" ? await findStaffAccount(input.identifier) : undefined;
  const token = input.challenge;
  const outcome =
    user?.isActive && token
      ? await db.transaction(async (tx) => {
          const challenge = await totpRepository.lockChallenge(tx, totp.challengeHash(token), now);
          if (!challenge || challenge.userId !== user.id) return "no_challenge";
          if (challenge.attempts > totp.CHALLENGE_MAX_ATTEMPTS) {
            await totpRepository.consumeChallenge(tx, challenge.id, now);
            return "too_many_attempts";
          }
          const accepted =
            input.method === "totp"
              ? await totp.acceptTotp(tx, user, input.code, now)
              : await totp.acceptRecoveryCode(tx, user.id, input.code, now);
          if (!accepted) return "wrong_code";
          await totpRepository.consumeChallenge(tx, challenge.id, now);
          if (input.method === "recovery_code") {
            await audit.record(tx, context, {
              action: "auth.recovery_code_used",
              entityType: "user",
              entityId: user.id,
              actor: null,
              after: { left: await totpRepository.recoveryCodesLeft(tx, user.id) },
            });
          }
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
        after: {
          identifier: identifierHint(input.identifier),
          reason: `${input.method}_${outcome}`,
        },
      }),
    );
    throw new AppError("UNAUTHENTICATED", WRONG_CODE);
  }
  return finishSecondStep(context, user, input, now, false);
}
