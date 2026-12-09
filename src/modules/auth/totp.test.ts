import { and, eq } from "drizzle-orm";
import { authenticator } from "otplib";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, sessions, users } from "../../db/schema";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildSession, buildUser, TEST_PASSWORD } from "../../test/builders";
import { cookieHeaders, TEST_ORIGIN } from "../../test/http";
import { lastCodeTo } from "../../test/sms";
import { devOutbox } from "../sms/provider";

const app = createApp();
const STEP_MS = 30_000;

beforeEach(() => resetRateLimits());

const post = (url: string, body: Record<string, unknown>, headers: Record<string, string>) =>
  request(app).post(url).set(headers).send(body);
const login = (identifier: string) =>
  post("/api/v1/auth/login", { identifier, password: TEST_PASSWORD }, { Origin: TEST_ORIGIN });
const verify = (body: Record<string, unknown>) =>
  post("/api/v1/auth/login/verify", { audience: "staff", ...body }, { Origin: TEST_ORIGIN });

/** The code the app shows `steps` 30-second steps from now. */
const codeAt = (secret: string, steps: number) =>
  authenticator.clone({ epoch: Date.now() + steps * STEP_MS }).generate(secret);

function sidOf(res: request.Response): string {
  const header = res.headers["set-cookie"];
  const cookies = Array.isArray(header) ? header : [String(header)];
  return (
    cookies
      .find((cookie) => cookie.startsWith("sid="))
      ?.slice(4)
      .split(";")[0] ?? ""
  );
}

async function actionsOf(userId: string) {
  return (
    await db.select({ action: auditLog.action }).from(auditLog).where(eq(auditLog.entityId, userId))
  ).map((row) => row.action);
}

/** Sets the authenticator up from a session; returns the secret and the recovery codes. */
async function enrol(headers: Record<string, string>) {
  const started = await post(
    "/api/v1/auth/second-factor/totp/start",
    { password: TEST_PASSWORD },
    headers,
  );
  expect(started.status, JSON.stringify(started.body)).toBe(200);
  const secret: string = started.body.data.secret;
  expect(started.body.data.otpauthUrl).toContain("otpauth://totp/");
  const confirmed = await post(
    "/api/v1/auth/second-factor/totp/confirm",
    { code: codeAt(secret, 0) },
    headers,
  );
  expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
  return { secret, codes: confirmed.body.data.codes as string[] };
}

describe("authenticator app sign-in (OPS-10, D-231)", () => {
  it("an accountant sets the app up at the first sign-in, then signs in with it", async () => {
    const { user } = await buildUser(db, { roles: ["accountant"] });
    const identifier = user.username ?? "";
    const phone = user.phone ?? "";

    // Not set up yet: the password and an SMS code open a session that may only set it up.
    const first = await login(identifier);
    expect(first.body.data).toMatchObject({ twoStep: true, methods: ["sms"], challenge: null });
    const opened = await verify({ identifier, code: lastCodeTo(phone) });
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    expect(opened.body.data.user).toMatchObject({
      totpEnabled: false,
      totpEnrolmentRequired: true,
    });
    const headers = cookieHeaders(sidOf(opened));
    const blocked = await request(app).get("/api/v1/accounts").set(headers);
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.details.rule).toBe("TOTP_ENROLMENT_REQUIRED");

    const wrongPassword = await post(
      "/api/v1/auth/second-factor/totp/start",
      { password: "not-the-password-1" },
      headers,
    );
    expect(wrongPassword.status).toBe(422);
    const { secret, codes } = await enrol(headers);
    expect(codes).toHaveLength(10);
    expect(codes[0]).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    const status = await request(app).get("/api/v1/auth/second-factor").set(headers);
    expect(status.body.data).toMatchObject({
      totpEnabled: true,
      required: true,
      enrolmentPending: false,
      recoveryCodesLeft: 10,
    });
    expect((await request(app).get("/api/v1/accounts").set(headers)).status).toBe(200);

    // Set up: the password answers with a challenge and no SMS is sent.
    const sent = devOutbox().filter((message) => message.to === phone).length;
    const second = await login(identifier);
    expect(second.body.data).toMatchObject({ twoStep: true, phoneHint: null });
    expect(second.body.data.methods).toEqual(["totp", "recovery_code", "sms"]);
    expect(devOutbox().filter((message) => message.to === phone)).toHaveLength(sent);
    const nextCode = codeAt(secret, 1);
    const withApp = await verify({
      identifier,
      code: nextCode,
      method: "totp",
      challenge: second.body.data.challenge,
    });
    expect(withApp.status, JSON.stringify(withApp.body)).toBe(200);
    expect(withApp.body.data.user.totpEnrolmentRequired).toBe(false);

    // A code works once; a recovery code works once.
    const third = await login(identifier);
    const challenge = third.body.data.challenge;
    const replay = await verify({ identifier, code: nextCode, method: "totp", challenge });
    expect(replay.status).toBe(401);
    const recovery = codes[3] ?? "";
    const withRecovery = await verify({
      identifier,
      code: recovery.toLowerCase(),
      method: "recovery_code",
      challenge,
    });
    expect(withRecovery.status, JSON.stringify(withRecovery.body)).toBe(200);
    const fourth = await login(identifier);
    const reused = await verify({
      identifier,
      code: recovery,
      method: "recovery_code",
      challenge: fourth.body.data.challenge,
    });
    expect(reused.status).toBe(401);

    // The SMS code stands in when the app is not at hand.
    const fallback = await post(
      "/api/v1/auth/login/sms-code",
      { identifier, challenge: fourth.body.data.challenge },
      { Origin: TEST_ORIGIN },
    );
    expect(fallback.status, JSON.stringify(fallback.body)).toBe(200);
    expect(fallback.body.data.phoneHint).not.toBeNull();
    const bySms = await verify({
      identifier,
      code: lastCodeTo(phone),
      challenge: fourth.body.data.challenge,
    });
    expect(bySms.status, JSON.stringify(bySms.body)).toBe(200);

    const actions = await actionsOf(user.id);
    expect(actions).toEqual(
      expect.arrayContaining([
        "auth.totp_enrolled",
        "auth.recovery_code_used",
        "auth.login_failed",
      ]),
    );
    const stored = await db.select().from(users).where(eq(users.id, user.id));
    expect(stored[0]?.totpSecretEnc).not.toContain(secret);
    expect(
      JSON.stringify(await db.select().from(auditLog).where(eq(auditLog.entityId, user.id))),
    ).not.toContain(secret);
  });

  it("ends a challenge after five wrong codes", async () => {
    const { user } = await buildUser(db, { roles: ["supervisor"] });
    const { token } = await buildSession(db, user.id);
    const { secret } = await enrol(cookieHeaders(token));
    const identifier = user.username ?? "";
    const started = await login(identifier);
    const challenge = started.body.data.challenge;
    expect(started.body.data.methods).toContain("totp");
    const wrong = codeAt(secret, 1) === "000000" ? "111111" : "000000";
    const attempts = await [1, 2, 3, 4, 5].reduce<Promise<number[]>>(async (previous) => {
      const statuses = await previous;
      const res = await verify({ identifier, code: wrong, method: "totp", challenge });
      return [...statuses, res.status];
    }, Promise.resolve([]));
    expect(attempts).toEqual([401, 401, 401, 401, 401]);
    // The sign-in limiter would refuse a sixth try anyway; the challenge itself is spent too.
    resetRateLimits();
    const late = await verify({ identifier, code: codeAt(secret, 1), method: "totp", challenge });
    expect(late.status).toBe(401);
  });

  it("switches off only when no role needs it; an administrator clears a lost one", async () => {
    const { user: supervisor } = await buildUser(db, { roles: ["supervisor"] });
    const own = cookieHeaders((await buildSession(db, supervisor.id)).token);
    const { secret } = await enrol(own);
    const off = await post(
      "/api/v1/auth/second-factor/totp/disable",
      { password: TEST_PASSWORD, code: codeAt(secret, 1) },
      own,
    );
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect(off.body.data.totpEnabled).toBe(false);

    const { user: accountant } = await buildUser(db, { roles: ["accountant"] });
    const theirs = cookieHeaders((await buildSession(db, accountant.id)).token);
    const enrolled = await enrol(theirs);
    const refused = await post(
      "/api/v1/auth/second-factor/totp/disable",
      { password: TEST_PASSWORD, code: codeAt(enrolled.secret, 1) },
      theirs,
    );
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.rule).toBe("TOTP_REQUIRED");

    const { user: owner } = await buildUser(db, { roles: ["owner"] });
    const admin = cookieHeaders((await buildSession(db, owner.id)).token);
    const reset = await post(
      `/api/v1/users/${accountant.id}/second-factor/reset`,
      { reason: "Lost phone" },
      admin,
    );
    expect(reset.status, JSON.stringify(reset.body)).toBe(200);
    expect(reset.body.data.endedSessions).toBeGreaterThan(0);
    const [cleared] = await db.select().from(users).where(eq(users.id, accountant.id));
    expect(cleared?.totpEnabledAt).toBeNull();
    const live = await db
      .select()
      .from(sessions)
      .where(and(eq(sessions.userId, accountant.id), eq(sessions.totpEnrolmentRequired, false)));
    expect(live.every((session) => session.revokedAt !== null)).toBe(true);
    expect(await actionsOf(accountant.id)).toContain("auth.totp_reset");
    const self = await post(
      `/api/v1/users/${owner.id}/second-factor/reset`,
      { reason: "Mine" },
      admin,
    );
    expect(self.status).toBe(422);
  });
});
