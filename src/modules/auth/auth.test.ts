import { and, asc, eq } from "drizzle-orm";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, sessions, users } from "../../db/schema";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch, buildSession, buildUser, TEST_PASSWORD } from "../../test/builders";
import { bearerHeaders, cookieHeaders, TEST_ORIGIN } from "../../test/http";
import { lastCodeTo } from "../../test/sms";
import { devOutbox } from "../sms/provider";

const app = createApp();

beforeEach(() => {
  resetRateLimits();
});

function login(
  body: Record<string, unknown>,
  headers: Record<string, string> = { Origin: TEST_ORIGIN },
) {
  return request(app).post("/api/v1/auth/login").set(headers).send(body);
}

function sidFrom(res: request.Response): string {
  const header = res.headers["set-cookie"];
  const cookies = Array.isArray(header) ? header : [String(header)];
  const sid = cookies.find((cookie) => cookie.startsWith("sid="));
  return sid?.slice(4).split(";")[0] ?? "";
}

async function auditActions(entityId: string) {
  const rows = await db
    .select({ action: auditLog.action, after: auditLog.after, actorId: auditLog.actorId })
    .from(auditLog)
    .where(eq(auditLog.entityId, entityId))
    .orderBy(asc(auditLog.seq));
  return rows;
}

describe("POST /auth/login", () => {
  it("signs a web user in with an httpOnly cookie and returns the profile", async () => {
    // A supervisor signs in with the password alone (no role that needs the SMS code, AUTH-03).
    const { user, branchIds } = await buildUser(db, { roles: ["supervisor"] });
    const res = await login({ identifier: user.username ?? "", password: TEST_PASSWORD });

    expect(res.status).toBe(200);
    const cookie = String(res.headers["set-cookie"]);
    expect(cookie).toMatch(/sid=[\w-]{43};/);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Path=/");
    expect(res.body.data.token).toBeUndefined();
    expect(res.body.data.user).toMatchObject({
      id: user.id,
      mustChangePassword: false,
      hasPin: false,
    });
    expect(res.body.data.roles.map((role: { key: string }) => role.key)).toEqual(["supervisor"]);
    expect(res.body.data.permissions).toContain("sale.void");
    expect(res.body.data.branches.map((branch: { id: string }) => branch.id)).toEqual(branchIds);
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|pinHash|tokenHash/);

    const [session] = await db.select().from(sessions).where(eq(sessions.userId, user.id));
    expect(session).toMatchObject({ client: "web", idleTimeoutMinutes: 720, revokedAt: null });
    const [stored] = await db.select().from(users).where(eq(users.id, user.id));
    expect(stored?.lastLoginAt).not.toBeNull();
    const audits = await auditActions(session?.id ?? "");
    expect(audits).toEqual([{ action: "auth.login", after: { client: "web" }, actorId: user.id }]);
  });

  it("accepts the phone number in any common form", async () => {
    const { user } = await buildUser(db, { phone: "01755512345" });
    for (const identifier of ["01755512345", "+880 1755-512345", "8801755512345"]) {
      const res = await login({ identifier, password: TEST_PASSWORD });
      expect(res.status, identifier).toBe(200);
      expect(res.body.data.user.id).toBe(user.id);
    }
  });

  it("gives desktop and mobile apps a bearer token, never to a browser", async () => {
    const { user } = await buildUser(db);
    const res = await login(
      { identifier: user.username ?? "", password: TEST_PASSWORD, client: "desktop" },
      {},
    );
    expect(res.status).toBe(200);
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(res.body.data.token).toMatch(/^[\w-]{43}$/);
    const me = await request(app).get("/api/v1/auth/me").set(bearerHeaders(res.body.data.token));
    expect(me.body.data.session.client).toBe("desktop");

    const fromBrowser = await login({
      identifier: user.username ?? "",
      password: TEST_PASSWORD,
      client: "mobile",
    });
    expect(fromBrowser.status).toBe(403);
  });

  it("answers the same way for a wrong password, an unknown account and a deactivated one", async () => {
    const { user } = await buildUser(db);
    const { user: inactive } = await buildUser(db, { isActive: false });
    const answers = await Promise.all([
      login({ identifier: user.username ?? "", password: "wrong password!" }),
      login({ identifier: "nobody-here", password: TEST_PASSWORD }),
      login({ identifier: inactive.username ?? "", password: TEST_PASSWORD }),
    ]);
    for (const res of answers) {
      expect(res.status).toBe(401);
      expect(res.body.error).toMatchObject({
        code: "UNAUTHENTICATED",
        message: "The phone number, username or password is incorrect",
      });
      expect(res.headers["set-cookie"]).toBeUndefined();
    }
  });

  it("audits failures without storing what was typed", async () => {
    const { user } = await buildUser(db);
    await login({ identifier: user.username ?? "", password: "secret-attempt-123" });
    await login({ identifier: "01899999999", password: "another-secret-456" });

    const failures = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "auth.login_failed"));
    const known = failures.find((row) => row.entityId === user.id);
    expect(known?.after).toMatchObject({ reason: "wrong_password" });
    const unknown = failures.find(
      (row) => row.entityId === null && JSON.stringify(row.after).includes("0189****999"),
    );
    expect(unknown?.after).toEqual({ identifier: "0189****999", reason: "unknown_account" });
    const everything = JSON.stringify(failures);
    expect(everything).not.toContain("secret-attempt-123");
    expect(everything).not.toContain("another-secret-456");
  });

  it("locks the account for 15 minutes after five failures, then lets it in again", async () => {
    const { user } = await buildUser(db);
    const identifier = user.username ?? "";
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect((await login({ identifier, password: `wrong ${attempt} password` })).status).toBe(401);
    }
    resetRateLimits(); // isolate the database lockout from the per-account rate limit
    // With the limiter window gone, a locked account must answer exactly like an unknown one,
    // or the difference would reveal that the account exists (docs/06-security.md §1).
    const blocked = await login({ identifier, password: TEST_PASSWORD });
    const unknown = await login({ identifier: "nobody-here", password: TEST_PASSWORD });
    expect(blocked.status).toBe(401);
    expect(blocked.body.error).toMatchObject({
      code: unknown.body.error.code,
      message: unknown.body.error.message,
    });

    const [locked] = await db.select().from(users).where(eq(users.id, user.id));
    expect(locked?.lockedUntil?.getTime()).toBeGreaterThan(Date.now() + 14 * 60_000);
    expect((await auditActions(user.id)).map((row) => row.action)).toEqual([
      "auth.login_failed",
      "auth.login_failed",
      "auth.login_failed",
      "auth.login_failed",
      "auth.login_failed",
      "auth.locked",
      "auth.login_blocked",
    ]);

    await db
      .update(users)
      .set({ lockedUntil: new Date(Date.now() - 1000) })
      .where(eq(users.id, user.id));
    expect((await login({ identifier, password: TEST_PASSWORD })).status).toBe(200);
    const [unlocked] = await db.select().from(users).where(eq(users.id, user.id));
    expect(unlocked).toMatchObject({ failedLogins: 0, lockedUntil: null });
  });

  it("rate-limits failed attempts per account, existing or not", async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(
        (await login({ identifier: "ghost-account", password: "nope nope nope" })).status,
      ).toBe(401);
    }
    const limited = await login({ identifier: "ghost-account", password: "nope nope nope" });
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe("RATE_LIMITED");
  });

  it("rate-limits failed attempts per network address", async () => {
    const { user } = await buildUser(db);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await login({ identifier: `someone-${attempt}`, password: "nope nope nope" });
    }
    const limited = await login({ identifier: user.username ?? "", password: TEST_PASSWORD });
    expect(limited.status).toBe(429);
  });

  it("validates the request", async () => {
    const res = await login({ identifier: "", password: "" });
    expect(res.status).toBe(400);
    expect(res.body.error.details.map((issue: { path: string }) => issue.path).sort()).toEqual([
      "identifier",
      "password",
    ]);
  });
});

describe("GET /auth/me", () => {
  it("lists every active branch for an owner", async () => {
    const { user } = await buildUser(db, { roles: ["owner"] });
    const active = await buildBranch(db);
    const closed = await buildBranch(db, { isActive: false });
    const { token } = await buildSession(db, user.id);
    const res = await request(app).get("/api/v1/auth/me").set(cookieHeaders(token));
    expect(res.status).toBe(200);
    expect(res.body.data.isOwner).toBe(true);
    const ids = res.body.data.branches.map((branch: { id: string }) => branch.id);
    expect(ids).toContain(active.id);
    expect(ids).not.toContain(closed.id);
  });
});

describe("POST /auth/logout", () => {
  it("ends the session, clears the cookie and audits it", async () => {
    const { user } = await buildUser(db);
    const signedIn = await login({ identifier: user.username ?? "", password: TEST_PASSWORD });
    const token = sidFrom(signedIn);
    const res = await request(app).post("/api/v1/auth/logout").set(cookieHeaders(token));
    expect(res.status).toBe(204);
    expect(String(res.headers["set-cookie"])).toContain("sid=;");
    expect((await request(app).get("/api/v1/auth/me").set(cookieHeaders(token))).status).toBe(401);
    const [session] = await db.select().from(sessions).where(eq(sessions.userId, user.id));
    expect(session?.revokedReason).toBe("logout");
    expect((await auditActions(session?.id ?? "")).map((row) => row.action)).toEqual([
      "auth.login",
      "auth.logout",
    ]);
  });
});

describe("sessions (AUTH-06)", () => {
  it("lists live sessions and marks the current one", async () => {
    const { user } = await buildUser(db);
    const current = await buildSession(db, user.id);
    const other = await buildSession(db, user.id, { client: "desktop" });
    await buildSession(db, user.id, { revokedAt: new Date(), revokedReason: "logout" });
    const res = await request(app).get("/api/v1/auth/sessions").set(cookieHeaders(current.token));
    expect(res.status).toBe(200);
    const listed = res.body.data.map((row: { id: string; current: boolean }) => [
      row.id,
      row.current,
    ]);
    expect(listed).toHaveLength(2);
    expect(listed).toContainEqual([current.session.id, true]);
    expect(listed).toContainEqual([other.session.id, false]);
  });

  it("ends another own session; another user's session is not found", async () => {
    const { user } = await buildUser(db);
    const { user: stranger } = await buildUser(db);
    const mine = await buildSession(db, user.id);
    const second = await buildSession(db, user.id);
    const theirs = await buildSession(db, stranger.id);

    const ended = await request(app)
      .post(`/api/v1/auth/sessions/${second.session.id}/revoke`)
      .set(cookieHeaders(mine.token));
    expect(ended.status).toBe(204);
    expect(
      (await request(app).get("/api/v1/auth/me").set(cookieHeaders(second.token))).status,
    ).toBe(401);
    expect((await request(app).get("/api/v1/auth/me").set(cookieHeaders(mine.token))).status).toBe(
      200,
    );

    const foreign = await request(app)
      .post(`/api/v1/auth/sessions/${theirs.session.id}/revoke`)
      .set(cookieHeaders(mine.token));
    expect(foreign.status).toBe(404);
    expect(
      (await request(app).get("/api/v1/auth/me").set(cookieHeaders(theirs.token))).status,
    ).toBe(200);
  });

  it("signs out everywhere, keeping the current session by default", async () => {
    const { user } = await buildUser(db);
    const current = await buildSession(db, user.id);
    const others = [await buildSession(db, user.id), await buildSession(db, user.id)];
    const res = await request(app)
      .post("/api/v1/auth/sessions/revoke-all")
      .set(cookieHeaders(current.token))
      .send({});
    expect(res.body.data).toEqual({ ended: 2 });
    for (const { token } of others) {
      expect((await request(app).get("/api/v1/auth/me").set(cookieHeaders(token))).status).toBe(
        401,
      );
    }
    expect(
      (await request(app).get("/api/v1/auth/me").set(cookieHeaders(current.token))).status,
    ).toBe(200);

    const all = await request(app)
      .post("/api/v1/auth/sessions/revoke-all")
      .set(cookieHeaders(current.token))
      .send({ keepCurrent: false });
    expect(all.body.data).toEqual({ ended: 1 });
    expect(
      (await request(app).get("/api/v1/auth/me").set(cookieHeaders(current.token))).status,
    ).toBe(401);
  });
});

describe("POST /auth/password", () => {
  it("changes the password and ends every other session (AUTH-06)", async () => {
    const { user } = await buildUser(db);
    const current = await buildSession(db, user.id);
    const other = await buildSession(db, user.id);
    const res = await request(app)
      .post("/api/v1/auth/password")
      .set(cookieHeaders(current.token))
      .send({ currentPassword: TEST_PASSWORD, newPassword: "a brand new passphrase" });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ endedSessions: 1 });
    expect((await request(app).get("/api/v1/auth/me").set(cookieHeaders(other.token))).status).toBe(
      401,
    );
    expect(
      (await request(app).get("/api/v1/auth/me").set(cookieHeaders(current.token))).status,
    ).toBe(200);

    const identifier = user.username ?? "";
    expect((await login({ identifier, password: TEST_PASSWORD })).status).toBe(401);
    expect((await login({ identifier, password: "a brand new passphrase" })).status).toBe(200);
    const audits = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entityId, user.id), eq(auditLog.action, "auth.password_changed")));
    expect(audits).toHaveLength(1);
  });

  it("rejects a wrong current password, the same password, and personal details", async () => {
    const { user } = await buildUser(db, { name: "Karim Hossain", username: "karim.h" });
    const { token } = await buildSession(db, user.id);
    const change = (body: object) =>
      request(app).post("/api/v1/auth/password").set(cookieHeaders(token)).send(body);

    const wrong = await change({
      currentPassword: "not my password",
      newPassword: "fine long passphrase",
    });
    expect(wrong.status).toBe(422);
    expect(wrong.body.error.details).toMatchObject({
      rule: "CURRENT_PASSWORD_INVALID",
      field: "currentPassword",
    });

    const same = await change({ currentPassword: TEST_PASSWORD, newPassword: TEST_PASSWORD });
    expect(same.body.error.details.rule).toBe("PASSWORD_POLICY");

    const personal = await change({
      currentPassword: TEST_PASSWORD,
      newPassword: "hossain-is-the-best",
    });
    expect(personal.status).toBe(422);
    expect(personal.body.error.details).toMatchObject({
      rule: "PASSWORD_POLICY",
      field: "newPassword",
    });

    const weak = await change({ currentPassword: TEST_PASSWORD, newPassword: "1234567890" });
    expect(weak.status).toBe(400);
    expect(weak.body.error.details[0].path).toBe("newPassword");
  });

  it("is the only thing an account with a pending password change can do", async () => {
    const { user } = await buildUser(db, { mustChangePassword: true });
    const signedIn = await login({ identifier: user.username ?? "", password: TEST_PASSWORD });
    expect(signedIn.body.data.user.mustChangePassword).toBe(true);
    const token = sidFrom(signedIn);
    expect((await request(app).get("/api/v1/auth/sessions").set(cookieHeaders(token))).status).toBe(
      403,
    );

    const changed = await request(app)
      .post("/api/v1/auth/password")
      .set(cookieHeaders(token))
      .send({ currentPassword: TEST_PASSWORD, newPassword: "my own new passphrase" });
    expect(changed.status).toBe(200);
    expect((await request(app).get("/api/v1/auth/sessions").set(cookieHeaders(token))).status).toBe(
      200,
    );
  });

  it("limits wrong current-password attempts", async () => {
    const { user } = await buildUser(db);
    const { token } = await buildSession(db, user.id);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await request(app)
        .post("/api/v1/auth/password")
        .set(cookieHeaders(token))
        .send({ currentPassword: "guess guess guess", newPassword: "fine long passphrase" });
    }
    const limited = await request(app)
      .post("/api/v1/auth/password")
      .set(cookieHeaders(token))
      .send({ currentPassword: TEST_PASSWORD, newPassword: "fine long passphrase" });
    expect(limited.status).toBe(429);
  });
});

describe("audit chain", () => {
  it("links every row to the previous one with a gapless sequence", async () => {
    const rows = await db.select().from(auditLog).orderBy(asc(auditLog.seq));
    expect(rows.length).toBeGreaterThan(5);
    rows.forEach((row, index) => {
      expect(row.seq).toBe(index + 1);
      if (index > 0) expect(row.prevHash).toBe(rows[index - 1]?.hash);
    });
    expect(rows[0]?.prevHash).toBe("0".repeat(64));
  });
});

// Owners and managers must also set the authenticator up (OPS-10, D-231; totp.test.ts), so the
// remembered-device cases use the roles that confirm by SMS only.
describe("SMS second factor for owners and managers (AUTH-03, D-228)", () => {
  const verify = (
    body: Record<string, unknown>,
    headers: Record<string, string> = { Origin: TEST_ORIGIN },
  ) =>
    request(app)
      .post("/api/v1/auth/login/verify")
      .set(headers)
      .send({ audience: "staff", ...body });
  const cookieOf = (res: request.Response, name: string) => {
    const header = res.headers["set-cookie"];
    const cookies = Array.isArray(header) ? header : [String(header)];
    return cookies.find((cookie) => cookie.startsWith(`${name}=`));
  };
  const sentTo = (phone: string) => devOutbox().filter((message) => message.to === phone).length;

  it("asks a manager for a code by SMS, then remembers the browser for 30 days", async () => {
    const { user } = await buildUser(db, { roles: ["manager"] });
    const phone = user.phone ?? "";
    const identifier = user.username ?? "";

    const first = await login({ identifier, password: TEST_PASSWORD });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data).toMatchObject({ twoStep: true, rememberDeviceDays: 30 });
    expect(first.body.data.phoneHint).not.toContain(phone);
    expect(first.headers["set-cookie"]).toBeUndefined();
    expect(await db.select().from(sessions).where(eq(sessions.userId, user.id))).toEqual([]);

    const code = lastCodeTo(phone);
    const wrong = await verify({ identifier, code: code === "000000" ? "111111" : "000000" });
    expect(wrong.status).toBe(401);
    // The wrong guess used one attempt; the right code still works.
    const ok = await verify({ identifier, code, rememberDevice: true });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data.user.id).toBe(user.id);
    expect(ok.body.data.deviceToken).toBeUndefined();
    const device = cookieOf(ok, "tdv") ?? "";
    expect(device).toContain("HttpOnly");
    expect(device).toContain("SameSite=Strict");
    expect(device).toContain("Path=/api/v1/auth");
    expect(cookieOf(ok, "sid")).toBeDefined();

    // With the remembered browser, the password alone signs in; no code is sent.
    const before = sentTo(phone);
    const deviceCookie = device.split(";")[0] ?? "";
    const again = await login(
      { identifier, password: TEST_PASSWORD },
      { Origin: TEST_ORIGIN, Cookie: deviceCookie },
    );
    expect(again.status).toBe(200);
    expect(again.body.data.twoStep).toBeUndefined();
    expect(again.body.data.user.id).toBe(user.id);
    expect(sentTo(phone)).toBe(before);
    // The cookie is bound to its user: another manager still gets a code.
    const other = await buildUser(db, { roles: ["manager"] });
    const theirs = await login(
      { identifier: other.user.username ?? "", password: TEST_PASSWORD },
      { Origin: TEST_ORIGIN, Cookie: deviceCookie },
    );
    expect(theirs.body.data.twoStep).toBe(true);

    const actions = (await auditActions(user.id)).map((row) => row.action);
    expect(actions).toEqual(
      expect.arrayContaining(["auth.second_step_sent", "auth.login_failed", "auth.device_trusted"]),
    );
    // Neither the code nor the device token is ever stored or audited.
    const deviceToken = deviceCookie.slice("tdv=".length);
    const audited = JSON.stringify(await auditActions(user.id));
    expect(audited).not.toContain(deviceToken);
    expect(audited).not.toContain(code);
  });

  it("gives the apps a device token, lists and forgets remembered devices", async () => {
    const { user } = await buildUser(db, { roles: ["area_manager"] });
    const identifier = user.username ?? "";
    const desktop = { identifier, password: TEST_PASSWORD, client: "desktop" };
    const first = await login(desktop, {});
    expect(first.body.data.twoStep).toBe(true);
    const ok = await verify(
      { identifier, code: lastCodeTo(user.phone ?? ""), client: "desktop", rememberDevice: true },
      {},
    );
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const deviceToken = ok.body.data.deviceToken as string;
    expect(deviceToken).toHaveLength(43);
    expect(ok.body.data.deviceExpiresAt).toBeDefined();
    const token = ok.body.data.token as string;

    const remembered = await login({ ...desktop, deviceToken }, {});
    expect(remembered.status).toBe(200);
    expect(remembered.body.data.token).toBeDefined();
    // A made-up token is no device at all.
    const madeUp = await login({ ...desktop, deviceToken: "x".repeat(43) }, {});
    expect(madeUp.body.data.twoStep).toBe(true);

    const listed = await request(app).get("/api/v1/auth/trusted-devices").set(bearerHeaders(token));
    expect(listed.status).toBe(200);
    expect(listed.body.data).toHaveLength(1);
    expect(listed.body.data[0].lastUsedAt).not.toBeNull();
    expect(JSON.stringify(listed.body)).not.toContain(deviceToken);
    const forgot = await request(app)
      .delete("/api/v1/auth/trusted-devices")
      .set(bearerHeaders(token));
    expect(forgot.body.data).toEqual({ forgotten: 1 });
    expect((await login({ ...desktop, deviceToken }, {})).body.data.twoStep).toBe(true);
  });

  it("forgets remembered devices when the password changes or on sign out everywhere", async () => {
    const { user } = await buildUser(db, { roles: ["system_admin"] });
    const identifier = user.username ?? "";
    const remember = async () => {
      await login({ identifier, password: TEST_PASSWORD, client: "mobile" }, {});
      const ok = await verify(
        { identifier, code: lastCodeTo(user.phone ?? ""), client: "mobile", rememberDevice: true },
        {},
      );
      return { token: ok.body.data.token as string, device: ok.body.data.deviceToken as string };
    };
    const one = await remember();
    await request(app)
      .post("/api/v1/auth/sessions/revoke-all")
      .set(bearerHeaders(one.token))
      .send({})
      .expect(200);
    const afterSignOut = await login(
      { identifier, password: TEST_PASSWORD, client: "mobile", deviceToken: one.device },
      {},
    );
    expect(afterSignOut.body.data.twoStep).toBe(true);
    expect((await auditActions(user.id)).map((row) => row.after)).toEqual(
      expect.arrayContaining([{ forgotten: 1, reason: "signed_out_everywhere" }]),
    );
    const two = await remember();
    const newPassword = "Kingfisher-river-2026";
    const changed = await request(app)
      .post("/api/v1/auth/password")
      .set(bearerHeaders(two.token))
      .send({ currentPassword: TEST_PASSWORD, newPassword });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    const afterChange = await login(
      { identifier, password: newPassword, client: "mobile", deviceToken: two.device },
      {},
    );
    expect(afterChange.body.data.twoStep).toBe(true);
    expect((await auditActions(user.id)).map((row) => row.after)).toEqual(
      expect.arrayContaining([{ forgotten: 1, reason: "password_changed" }]),
    );
  });

  it("refuses a manager without a mobile number and never asks a supervisor", async () => {
    const { user } = await buildUser(db, { roles: ["manager"], phone: null });
    const refused = await login({ identifier: user.username ?? "", password: TEST_PASSWORD });
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.rule).toBe("SECOND_STEP_UNAVAILABLE");
    expect(await db.select().from(sessions).where(eq(sessions.userId, user.id))).toEqual([]);
    // A supervisor's roles need no code.
    const supervisor = await buildUser(db, { roles: ["supervisor"] });
    const signedIn = await login({
      identifier: supervisor.user.username ?? "",
      password: TEST_PASSWORD,
    });
    expect(signedIn.body.data.twoStep).toBeUndefined();
  });
});
