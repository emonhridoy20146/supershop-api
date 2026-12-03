import {
  changePasswordBodySchema,
  idParamSchema,
  loginBodySchema,
  loginVerifyBodySchema,
  otpRequestBodySchema,
  otpVerifyBodySchema,
  revokeAllSessionsBodySchema,
  setOwnPinBodySchema,
  type MeDto,
  type SessionClient,
} from "@supershop/shared";
import { Router, type Response } from "express";
import { forbidden } from "../../lib/errors";
import { authedCtx, ctx } from "../../lib/request-context";
import { clearSessionCookie, requireAuth } from "../../middleware/auth";
import {
  credentialCheckLimiter,
  loginAccountLimiter,
  loginIpLimiter,
  otpDailyLimiter,
  otpIpLimiter,
  otpPhoneLimiter,
  otpVerifyIpLimiter,
} from "../../middleware/rate-limit";
import { input, validate } from "../../middleware/validate";
import * as authService from "./auth.service";
import * as customerAuth from "./customer-auth.service";
import { SESSION_COOKIE, sessionCookieOptions } from "./session-tokens";

/**
 * /api/v1/auth — sign-in is public (docs/06-security.md §3); everything else acts only on the
 * caller's own account, so it needs a session but no permission (docs/04 §7).
 */
export const authRouter: Router = Router();

const loginSchemas = { body: loginBodySchema };
authRouter.post(
  "/login",
  loginIpLimiter,
  loginAccountLimiter,
  validate(loginSchemas),
  async (req, res) => {
    const { body } = input(req, loginSchemas);
    // A browser must never receive a bearer token it could leak; it gets the httpOnly cookie.
    if (body.client !== "web" && req.get("origin")) {
      throw forbidden("Bearer tokens are issued to the desktop and mobile apps only");
    }
    const result = await authService.login(ctx(req), body);
    // AUTH-13: a supplier account gets a code by SMS first; no session yet.
    if ("twoStep" in result) {
      res.json({ data: result });
      return;
    }
    sendSession(res, body.client, result);
  },
);

function sendSession(
  res: Response,
  client: SessionClient,
  result: { me: MeDto; token: string; expiresAt: Date },
): void {
  if (client === "web") {
    res.cookie(SESSION_COOKIE, result.token, sessionCookieOptions(result.expiresAt));
    res.json({ data: result.me });
    return;
  }
  res.json({ data: { ...result.me, token: result.token } });
}

// AUTH-13: the second step of a supplier-portal sign-in (public, rate-limited like sign-in).
const verifySchemas = { body: loginVerifyBodySchema };
authRouter.post(
  "/login/verify",
  loginIpLimiter,
  otpVerifyIpLimiter,
  loginAccountLimiter,
  validate(verifySchemas),
  async (req, res) => {
    const { body } = input(req, verifySchemas);
    if (body.client !== "web" && req.get("origin")) {
      throw forbidden("Bearer tokens are issued to the desktop and mobile apps only");
    }
    sendSession(res, body.client, await authService.verifyLogin(ctx(req), body));
  },
);

// AUTH-04: customer sign-in by SMS code (public routes, docs/06 §3).
const otpRequestSchemas = { body: otpRequestBodySchema };
authRouter.post(
  "/otp/request",
  otpIpLimiter,
  otpPhoneLimiter,
  otpDailyLimiter,
  validate(otpRequestSchemas),
  async (req, res) => {
    const { body } = input(req, otpRequestSchemas);
    res.status(202).json({ data: await customerAuth.requestCode(ctx(req), body.phone) });
  },
);

const otpVerifySchemas = { body: otpVerifyBodySchema };
authRouter.post("/otp/verify", otpVerifyIpLimiter, validate(otpVerifySchemas), async (req, res) => {
  const { body } = input(req, otpVerifySchemas);
  if (body.client !== "web" && req.get("origin")) {
    throw forbidden("Bearer tokens are issued to the mobile app only");
  }
  const result = await customerAuth.verifyCode(ctx(req), body);
  if (body.client === "web") {
    res.cookie(SESSION_COOKIE, result.token, sessionCookieOptions(result.expiresAt));
    res.json({ data: result.me });
    return;
  }
  res.json({ data: { ...result.me, token: result.token } });
});

authRouter.post("/logout", requireAuth({ allowPendingPasswordChange: true }), async (req, res) => {
  await authService.logout(authedCtx(req));
  clearSessionCookie(res);
  res.status(204).end();
});

authRouter.get("/me", requireAuth({ allowPendingPasswordChange: true }), async (req, res) => {
  res.json({ data: await authService.me(authedCtx(req)) });
});

authRouter.get("/sessions", requireAuth(), async (req, res) => {
  res.json({ data: await authService.listSessions(authedCtx(req)) });
});

const revokeAllSchemas = { body: revokeAllSessionsBodySchema };
authRouter.post(
  "/sessions/revoke-all",
  requireAuth(),
  validate(revokeAllSchemas),
  async (req, res) => {
    const { body } = input(req, revokeAllSchemas);
    const result = await authService.revokeAllSessions(authedCtx(req), body.keepCurrent);
    if (result.endedCurrent) clearSessionCookie(res);
    res.json({ data: { ended: result.ended } });
  },
);

const revokeSchemas = { params: idParamSchema };
authRouter.post(
  "/sessions/:id/revoke",
  requireAuth(),
  validate(revokeSchemas),
  async (req, res) => {
    const { params } = input(req, revokeSchemas);
    const result = await authService.revokeOwnSession(authedCtx(req), params.id);
    if (result.endedCurrent) clearSessionCookie(res);
    res.status(204).end();
  },
);

const passwordSchemas = { body: changePasswordBodySchema };
authRouter.post(
  "/password",
  requireAuth({ allowPendingPasswordChange: true }),
  credentialCheckLimiter,
  validate(passwordSchemas),
  async (req, res) => {
    const { body } = input(req, passwordSchemas);
    res.json({ data: await authService.changePassword(authedCtx(req), body) });
  },
);

const pinSchemas = { body: setOwnPinBodySchema };
authRouter.post(
  "/pin",
  requireAuth(),
  credentialCheckLimiter,
  validate(pinSchemas),
  async (req, res) => {
    const { body } = input(req, pinSchemas);
    res.json({ data: await authService.changePin(authedCtx(req), body) });
  },
);
