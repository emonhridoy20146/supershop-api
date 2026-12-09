import { BUSINESS_RULES, idSchema, type Permission } from "@supershop/shared";
import type { Request, RequestHandler, Response } from "express";
import { AppError, forbidden, ruleError } from "../lib/errors";
import type { Actor } from "../lib/request-context";
import { authenticate } from "../modules/auth/session.service";
import { authenticateKey, looksLikeApiKey } from "../modules/platform/api-keys.service";
import { actorFor, assertMayWrite } from "../modules/platform/impersonation.service";
import { backOfficeAllows } from "../modules/auth/network-policy";
import { SESSION_COOKIE } from "../modules/auth/session-tokens";
import { withMeta } from "../lib/route-meta";
import { checkBranchAccess } from "../modules/users/access.service";
import { applyLimiter, sessionLimiter } from "./rate-limit";

interface Credential {
  readonly token: string;
  readonly viaCookie: boolean;
}

/** Bearer token (desktop, Android) first, then the `sid` cookie (browsers). */
export function readCredential(req: Request): Credential | null {
  const header = req.get("authorization");
  if (header) {
    const match = /^Bearer\s+(\S+)$/i.exec(header);
    return match?.[1] ? { token: match[1], viaCookie: false } : null;
  }
  const cookies: unknown = req.cookies;
  const cookie =
    typeof cookies === "object" && cookies !== null && SESSION_COOKIE in cookies
      ? (cookies as Record<string, unknown>)[SESSION_COOKIE]
      : undefined;
  return typeof cookie === "string" && cookie.length > 0
    ? { token: cookie, viaCookie: true }
    : null;
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(SESSION_COOKIE, { path: "/" });
}

/**
 * Authenticates the request: a live session of an active user (docs/06-security.md §2).
 * Accounts that must change their password can only reach routes that opt in.
 */
/**
 * Routes an API key never reaches (D-183): its own session and sign-in, the shop and portals of
 * customers and suppliers, till sync, notifications, and the platform screens that issue keys.
 */
const API_KEY_CLOSED_PREFIXES = [
  "/api/v1/auth",
  "/api/v1/me",
  "/api/v1/store",
  "/api/v1/sync",
  "/api/v1/notifications",
  "/api/v1/push-devices",
  "/api/v1/api-keys",
  "/api/v1/webhook-endpoints",
  "/api/v1/feature-flags",
  "/api/v1/impersonation",
  "/api/v1/edi",
] as const;

function closedToApiKeys(url: string): boolean {
  return API_KEY_CLOSED_PREFIXES.some(
    (prefix) => url === prefix || url.startsWith(`${prefix}/`) || url.startsWith(`${prefix}?`),
  );
}

async function authenticateApiKey(req: Request, token: string): Promise<void> {
  const actor = await authenticateKey(token, req.ip ?? null);
  if (!actor) throw new AppError("UNAUTHENTICATED", "This API key is not valid");
  if (closedToApiKeys(req.originalUrl)) throw forbidden("API keys cannot use this endpoint");
  req.auth = { actor, sessionId: actor.sessionId, terminalId: null, viaCookie: false };
}

/**
 * D-227: the signed-in user behind a public request, if its session is live; never throws and
 * never clears a cookie (public routes stay public). API keys are not people, so they count
 * as no one.
 */
export async function signedInUserId(req: Request): Promise<string | null> {
  const credential = readCredential(req);
  if (!credential || (!credential.viaCookie && looksLikeApiKey(credential.token))) return null;
  const found = await authenticate(credential.token);
  return found?.user.id ?? null;
}

/**
 * `allowPendingPasswordChange`: the account-setup routes (me, sign-out, password, authenticator
 * setup) that stay open while a password change or the authenticator setup is pending.
 */
export function requireAuth(
  options: { allowPendingPasswordChange?: boolean } = {},
): RequestHandler {
  return withMeta<RequestHandler>(
    async (req, res, next) => {
      const credential = readCredential(req);
      if (!credential) throw new AppError("UNAUTHENTICATED", "Sign in to continue");
      if (!credential.viaCookie && looksLikeApiKey(credential.token)) {
        await authenticateApiKey(req, credential.token);
        await applyLimiter(sessionLimiter, req, res);
        next();
        return;
      }

      const found = await authenticate(credential.token);
      if (!found) {
        if (credential.viaCookie) clearSessionCookie(res);
        throw new AppError("UNAUTHENTICATED", "Your session has ended. Sign in again.");
      }
      const { session, user, access } = found;
      const own: Actor = {
        id: user.id,
        type: user.type,
        name: user.name,
        roleKeys: access.roles.map((role) => role.key),
        permissions: access.permissions,
        isOwner: access.isOwner,
        branchIds: access.branchIds,
        sessionId: session.id,
      };
      const viewed = session.impersonationId
        ? await actorFor(session.impersonationId, { id: user.id, name: user.name }, session.id)
        : null;
      if (viewed) assertMayWrite(req.method, req.originalUrl);
      const actor = viewed ?? own;
      req.auth = {
        actor,
        sessionId: session.id,
        terminalId: session.terminalId,
        viaCookie: credential.viaCookie,
      };

      if (user.mustChangePassword && !options.allowPendingPasswordChange) {
        throw forbidden("Change your password to continue", {
          rule: BUSINESS_RULES.PASSWORD_CHANGE_REQUIRED,
        });
      }
      // 06 §12a (D-232): a staff session works only from the back-office allow-list.
      if (user.type === "staff" && !(await backOfficeAllows(req.ip ?? null, session.client))) {
        throw forbidden("This network is not allowed for the back office", {
          rule: BUSINESS_RULES.IP_NOT_ALLOWED,
        });
      }
      // OPS-10 (D-231): a session whose role requires the authenticator may only set it up.
      if (session.totpEnrolmentRequired && !options.allowPendingPasswordChange) {
        throw forbidden("Set up the authenticator app to continue", {
          rule: BUSINESS_RULES.TOTP_ENROLMENT_REQUIRED,
        });
      }
      await applyLimiter(sessionLimiter, req, res);
      next();
    },
    { auth: true },
  );
}

function actorOf(req: Request): Actor {
  const actor = req.auth?.actor;
  if (!actor) throw new AppError("INTERNAL", "requireAuth() must run before this middleware");
  return actor;
}

/** 403 unless the actor holds every listed permission (docs/06-security.md §3, check 1). */
export function requirePermission(...required: [Permission, ...Permission[]]): RequestHandler {
  return withMeta<RequestHandler>(
    (req, _res, next) => {
      const actor = actorOf(req);
      const missing = required.filter((permission) => !actor.permissions.has(permission));
      if (missing.length > 0) {
        next(forbidden("You do not have permission to do this", { missing }));
        return;
      }
      next();
    },
    { allOf: required },
  );
}

/** 403 unless the actor holds at least one of the listed permissions. */
export function requireAnyPermission(...required: [Permission, ...Permission[]]): RequestHandler {
  return withMeta<RequestHandler>(
    (req, _res, next) => {
      const actor = actorOf(req);
      if (!required.some((permission) => actor.permissions.has(permission))) {
        next(forbidden("You do not have permission to do this", { anyOf: required }));
        return;
      }
      next();
    },
    { anyOf: required },
  );
}

/**
 * The acting branch from `X-Branch-Id`, which must be one of the actor's active branches
 * (docs/04-api-conventions.md §2, docs/06-security.md §3 check 2). Sets `req.branchId`.
 */
export function requireBranch(): RequestHandler {
  return withMeta<RequestHandler>(
    async (req, _res, next) => {
      const actor = actorOf(req);
      const header = req.get("x-branch-id");
      if (!header) {
        throw new AppError("VALIDATION_FAILED", "Choose a branch first", [
          { path: "header.x-branch-id", message: "Required" },
        ]);
      }
      if (!idSchema.safeParse(header).success) {
        throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
          { path: "header.x-branch-id", message: "Must be a UUIDv7 id" },
        ]);
      }
      const access = await checkBranchAccess(actor, header);
      if (access === "forbidden") throw forbidden("You do not have access to this branch");
      if (access === "inactive") {
        throw ruleError(BUSINESS_RULES.BRANCH_INACTIVE, "This branch is deactivated");
      }
      req.branchId = header;
      next();
    },
    { branch: true },
  );
}
