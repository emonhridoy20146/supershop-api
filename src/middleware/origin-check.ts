import type { RequestHandler } from "express";
import { forbidden } from "../lib/errors";
import { SESSION_COOKIE } from "../modules/auth/session-tokens";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * CSRF defence in addition to `SameSite=Lax` (docs/06-security.md §5): a state-changing request
 * that carries the session cookie must come from an allowed Origin. Bearer-token clients are
 * exempt (browsers cannot attach that header cross-site). A request without a session but with
 * a foreign Origin is also refused, which blocks login CSRF.
 */
export function originCheck(allowedOrigins: readonly string[]): RequestHandler {
  const allowed = new Set(allowedOrigins);
  return (req, _res, next) => {
    if (SAFE_METHODS.has(req.method)) return next();
    if (/^Bearer\s/i.test(req.get("authorization") ?? "")) return next();

    const origin = req.get("origin");
    const cookies: unknown = req.cookies;
    const hasSessionCookie =
      typeof cookies === "object" && cookies !== null && SESSION_COOKIE in cookies;

    if (origin === undefined) {
      if (hasSessionCookie) return next(forbidden("This request is missing its Origin header"));
      return next();
    }
    if (!allowed.has(origin)) return next(forbidden("Requests from this origin are not allowed"));
    next();
  };
}
