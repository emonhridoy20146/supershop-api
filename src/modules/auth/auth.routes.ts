import {
  changePasswordBodySchema,
  idParamSchema,
  loginBodySchema,
  loginSmsCodeBodySchema,
  loginVerifyBodySchema,
  recoveryCodesBodySchema,
  totpConfirmBodySchema,
  totpDisableBodySchema,
  totpStartBodySchema,
  otpRequestBodySchema,
  otpVerifyBodySchema,
  revokeAllSessionsBodySchema,
  setOwnPinBodySchema,
  type SessionClient,
} from "@supershop/shared";
import { Router, type Request, type Response } from "express";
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
import * as totp from "./totp.service";
import {
  SESSION_COOKIE,
  sessionCookieOptions,
  TRUSTED_DEVICE_COOKIE,
  TRUSTED_DEVICE_COOKIE_PATH,
  trustedDeviceCookieOptions,
} from "./session-tokens";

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
    const deviceToken = body.deviceToken ?? (body.client === "web" ? deviceCookie(req) : undefined);
    const result = await authService.login(ctx(req), { ...body, deviceToken });
    // AUTH-13: a supplier account gets a code by SMS first; no session yet.
    if ("twoStep" in result) {
      res.json({ data: result });
      return;
    }
    sendSession(res, body.client, result);
  },
);

/** AUTH-03: the browser's remembered-device cookie, if any. */
function deviceCookie(req: Request): string | undefined {
  const cookies: unknown = req.cookies;
  const value =
    typeof cookies === "object" && cookies !== null && TRUSTED_DEVICE_COOKIE in cookies
      ? (cookies as Record<string, unknown>)[TRUSTED_DEVICE_COOKIE]
      : undefined;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function clearDeviceCookie(res: Response): void {
  res.clearCookie(TRUSTED_DEVICE_COOKIE, { path: TRUSTED_DEVICE_COOKIE_PATH });
}

/**
 * The browser gets httpOnly cookies (session, and a remembered device); the apps get the session
 * token and the device token (AUTH-03) in the body, to keep in their secure storage.
 */
function sendSession(res: Response, client: SessionClient, result: authService.LoginOutcome): void {
  const device = result.trustedDevice;
  if (client === "web") {
    res.cookie(SESSION_COOKIE, result.token, sessionCookieOptions(result.expiresAt));
    if (device) {
      res.cookie(TRUSTED_DEVICE_COOKIE, device.token, trustedDeviceCookieOptions(device.expiresAt));
    }
    res.json({ data: result.me });
    return;
  }
  const deviceFields = device
    ? { deviceToken: device.token, deviceExpiresAt: device.expiresAt.toISOString() }
    : {};
  res.json({ data: { ...result.me, token: result.token, ...deviceFields } });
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

// OPS-10: the authenticator is not at hand — the staff sign-in code by SMS (public, rule 23).
const smsCodeSchemas = { body: loginSmsCodeBodySchema };
authRouter.post(
  "/login/sms-code",
  loginIpLimiter,
  otpIpLimiter,
  loginAccountLimiter,
  validate(smsCodeSchemas),
  async (req, res) => {
    const { body } = input(req, smsCodeSchemas);
    res.json({ data: await authService.requestSmsCode(ctx(req), body) });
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
    clearDeviceCookie(res);
    res.json({ data: { ended: result.ended } });
  },
);

/** AUTH-03: the caller's remembered devices, and forgetting them all. */
authRouter.get("/trusted-devices", requireAuth(), async (req, res) => {
  res.json({ data: await authService.trustedDevices(authedCtx(req)) });
});

authRouter.delete("/trusted-devices", requireAuth(), async (req, res) => {
  const result = await authService.forgetTrustedDevices(authedCtx(req));
  clearDeviceCookie(res);
  res.json({ data: result });
});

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
    const result = await authService.changePassword(authedCtx(req), body);
    clearDeviceCookie(res);
    res.json({ data: result });
  },
);

/**
 * OPS-10 (D-231): the caller's authenticator app and recovery codes. Reachable from a session
 * that may only set the authenticator up.
 */
const setupAuth = requireAuth({ allowPendingPasswordChange: true });

authRouter.get("/second-factor", setupAuth, async (req, res) => {
  res.json({ data: await totp.status(authedCtx(req)) });
});

const totpStartSchemas = { body: totpStartBodySchema };
authRouter.post(
  "/second-factor/totp/start",
  setupAuth,
  credentialCheckLimiter,
  validate(totpStartSchemas),
  async (req, res) => {
    const { body } = input(req, totpStartSchemas);
    res.json({ data: await totp.startEnrolment(authedCtx(req), body.password) });
  },
);

const totpConfirmSchemas = { body: totpConfirmBodySchema };
authRouter.post(
  "/second-factor/totp/confirm",
  setupAuth,
  credentialCheckLimiter,
  validate(totpConfirmSchemas),
  async (req, res) => {
    const { body } = input(req, totpConfirmSchemas);
    res.json({ data: await totp.confirmEnrolment(authedCtx(req), body.code) });
  },
);

const recoverySchemas = { body: recoveryCodesBodySchema };
authRouter.post(
  "/second-factor/recovery-codes",
  requireAuth(),
  credentialCheckLimiter,
  validate(recoverySchemas),
  async (req, res) => {
    const { body } = input(req, recoverySchemas);
    res.json({ data: await totp.regenerateRecoveryCodes(authedCtx(req), body.code) });
  },
);

const totpDisableSchemas = { body: totpDisableBodySchema };
authRouter.post(
  "/second-factor/totp/disable",
  requireAuth(),
  credentialCheckLimiter,
  validate(totpDisableSchemas),
  async (req, res) => {
    const { body } = input(req, totpDisableSchemas);
    res.json({ data: await totp.disable(authedCtx(req), body) });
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
