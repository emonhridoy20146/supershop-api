import { eq } from "drizzle-orm";
import { Router } from "express";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createApp } from "../app";
import { db } from "../db/client";
import { rolePermissions, sessions, users } from "../db/schema";
import { authedCtx } from "../lib/request-context";
import { buildBranch, buildRole, buildSession, buildUser } from "../test/builders";
import { bearerHeaders, cookieHeaders, TEST_ORIGIN } from "../test/http";
import { requireAnyPermission, requireAuth, requireBranch, requirePermission } from "./auth";
import { resetRateLimits } from "./rate-limit";
import { input, validate } from "./validate";

const itemSchemas = {
  body: z.strictObject({ name: z.string().min(2), qty: z.int() }),
  query: z.strictObject({ page: z.coerce.number().int().min(1).default(1) }),
};

const probe = Router();
probe.post("/validated", validate(itemSchemas), (req, res) => {
  res.json({ data: input(req, itemSchemas) });
});
probe.get("/me", requireAuth(), (req, res) => {
  const context = authedCtx(req);
  res.json({
    data: {
      requestId: context.requestId,
      actorId: context.actor.id,
      roleKeys: context.actor.roleKeys,
      permissions: [...context.actor.permissions],
      branchIds: context.actor.branchIds === "all" ? "all" : [...context.actor.branchIds],
      isOwner: context.actor.isOwner,
    },
  });
});
probe.post("/change", requireAuth(), (_req, res) => {
  res.json({ data: { changed: true } });
});
probe.get("/pending-ok", requireAuth({ allowPendingPasswordChange: true }), (_req, res) => {
  res.json({ data: { ok: true } });
});
probe.get("/settings", requireAuth(), requirePermission("settings.update"), (_req, res) => {
  res.json({ data: { ok: true } });
});
probe.get(
  "/any",
  requireAuth(),
  requireAnyPermission("settings.update", "pos.access"),
  (_req, res) => {
    res.json({ data: { ok: true } });
  },
);
probe.get("/branch", requireAuth(), requireBranch(), (req, res) => {
  res.json({ data: { branchId: req.branchId } });
});

const app = createApp({ mount: (application) => application.use("/test", probe) });

beforeEach(() => {
  resetRateLimits();
});

describe("validate()", () => {
  it("passes parsed and coerced input to the handler", async () => {
    const res = await request(app).post("/test/validated?page=2").send({ name: "Rice", qty: 3 });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      params: undefined,
      query: { page: 2 },
      body: { name: "Rice", qty: 3 },
    });
  });

  it("reports every problem at once with field paths", async () => {
    const res = await request(app).post("/test/validated?page=0").send({ name: "R", qty: 1.5 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
    const paths = res.body.error.details.map((issue: { path: string }) => issue.path).sort();
    expect(paths).toEqual(["name", "qty", "query.page"]);
  });

  it("rejects unknown keys (mass assignment)", async () => {
    const res = await request(app)
      .post("/test/validated")
      .send({ name: "Rice", qty: 1, isAdmin: true });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body.error.details)).toContain("isAdmin");
  });

  it("answers malformed JSON with the error envelope", async () => {
    const res = await request(app)
      .post("/test/validated")
      .set("Content-Type", "application/json")
      .send("{bad json");
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: "VALIDATION_FAILED" });
    expect(res.body.error.requestId).toBeTruthy();
  });
});

describe("requireAuth()", () => {
  it("rejects requests without a session", async () => {
    const res = await request(app).get("/test/me");
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHENTICATED");
  });

  it("rejects malformed and unknown tokens", async () => {
    expect((await request(app).get("/test/me").set(bearerHeaders("short"))).status).toBe(401);
    const unknown = "A".repeat(43);
    expect((await request(app).get("/test/me").set(bearerHeaders(unknown))).status).toBe(401);
  });

  it("accepts a cookie session and a bearer session, exposing the actor", async () => {
    const { user, branchIds } = await buildUser(db, { roles: ["cashier"] });
    const { token } = await buildSession(db, user.id);
    for (const headers of [cookieHeaders(token), bearerHeaders(token)]) {
      const res = await request(app).get("/test/me").set(headers);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        actorId: user.id,
        roleKeys: ["cashier"],
        isOwner: false,
      });
      expect(res.body.data.branchIds).toEqual(branchIds);
      expect(res.body.data.permissions).toContain("pos.access");
      expect(res.body.data.requestId).toBe(res.headers["x-request-id"]);
    }
  });

  it("gives owners every branch", async () => {
    const { user } = await buildUser(db, { roles: ["owner"] });
    const { token } = await buildSession(db, user.id);
    const res = await request(app).get("/test/me").set(cookieHeaders(token));
    expect(res.body.data).toMatchObject({ isOwner: true, branchIds: "all" });
  });

  it("rejects revoked, expired and idle sessions and clears the cookie", async () => {
    const { user } = await buildUser(db);
    const revoked = await buildSession(db, user.id, {
      revokedAt: new Date(),
      revokedReason: "logout",
    });
    const expired = await buildSession(db, user.id, { expiresAt: new Date(Date.now() - 1000) });
    const idle = await buildSession(db, user.id, {
      lastSeenAt: new Date(Date.now() - 13 * 60 * 60 * 1000),
      idleTimeoutMinutes: 12 * 60,
    });
    for (const { token } of [revoked, expired, idle]) {
      const res = await request(app).get("/test/me").set(cookieHeaders(token));
      expect(res.status).toBe(401);
      expect(String(res.headers["set-cookie"])).toContain("sid=;");
    }
  });

  it("rejects sessions of deactivated users", async () => {
    const { user } = await buildUser(db, { isActive: false });
    const { token } = await buildSession(db, user.id);
    expect((await request(app).get("/test/me").set(cookieHeaders(token))).status).toBe(401);
  });

  it("keeps an account that must change its password out of other routes", async () => {
    const { user } = await buildUser(db, { mustChangePassword: true });
    const { token } = await buildSession(db, user.id);
    const blocked = await request(app).get("/test/me").set(cookieHeaders(token));
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.details.rule).toBe("PASSWORD_CHANGE_REQUIRED");
    expect((await request(app).get("/test/pending-ok").set(cookieHeaders(token))).status).toBe(200);
  });

  it("refreshes last_seen_at at most once a minute", async () => {
    const { user } = await buildUser(db);
    const old = new Date(Date.now() - 5 * 60 * 1000);
    const { token, session } = await buildSession(db, user.id, { lastSeenAt: old });
    await request(app).get("/test/me").set(cookieHeaders(token));
    const [touched] = await db.select().from(sessions).where(eq(sessions.id, session.id));
    expect(touched?.lastSeenAt.getTime()).toBeGreaterThan(old.getTime());
  });

  it("applies permission changes on the very next request", async () => {
    const role = await buildRole(db, { permissions: ["stock.view"] });
    const { user } = await buildUser(db, { roles: [role] });
    const { token } = await buildSession(db, user.id);
    expect((await request(app).get("/test/settings").set(cookieHeaders(token))).status).toBe(403);

    await db.insert(rolePermissions).values([
      { roleId: role.id, permission: "settings.view" },
      { roleId: role.id, permission: "settings.update" },
    ]);
    expect((await request(app).get("/test/settings").set(cookieHeaders(token))).status).toBe(200);

    await db.delete(rolePermissions).where(eq(rolePermissions.roleId, role.id));
    expect((await request(app).get("/test/settings").set(cookieHeaders(token))).status).toBe(403);
  });

  it("ignores archived roles", async () => {
    const role = await buildRole(db, {
      permissions: ["settings.view", "settings.update"],
      isActive: false,
    });
    const { user } = await buildUser(db, { roles: [role] });
    const { token } = await buildSession(db, user.id);
    expect((await request(app).get("/test/settings").set(cookieHeaders(token))).status).toBe(403);
  });

  it("limits each session to 600 requests a minute", async () => {
    const { user } = await buildUser(db);
    const { token } = await buildSession(db, user.id);
    const headers = bearerHeaders(token);
    for (let index = 0; index < 600; index += 1) {
      const res = await request(app).get("/test/pending-ok").set(headers);
      expect(res.status).toBe(200);
    }
    const limited = await request(app).get("/test/pending-ok").set(headers);
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe("RATE_LIMITED");
    expect(limited.headers["retry-after"]).toBeTruthy();
  });
});

describe("requirePermission() / requireAnyPermission()", () => {
  it("answers 403 naming the missing permission", async () => {
    const { user } = await buildUser(db, { roles: ["cashier"] });
    const { token } = await buildSession(db, user.id);
    const res = await request(app).get("/test/settings").set(cookieHeaders(token));
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({
      code: "FORBIDDEN",
      details: { missing: ["settings.update"] },
    });
    expect((await request(app).get("/test/any").set(cookieHeaders(token))).status).toBe(200);
  });

  it("lets the owner through everything", async () => {
    const { user } = await buildUser(db, { roles: ["owner"] });
    const { token } = await buildSession(db, user.id);
    expect((await request(app).get("/test/settings").set(cookieHeaders(token))).status).toBe(200);
  });
});

describe("requireBranch()", () => {
  it("requires a valid X-Branch-Id", async () => {
    const { user } = await buildUser(db);
    const { token } = await buildSession(db, user.id);
    const missing = await request(app).get("/test/branch").set(cookieHeaders(token));
    expect(missing.status).toBe(400);
    expect(missing.body.error.details[0].path).toBe("header.x-branch-id");
    const invalid = await request(app).get("/test/branch").set(cookieHeaders(token, "nope"));
    expect(invalid.status).toBe(400);
  });

  it("allows the user's own branches only", async () => {
    const { user, branchIds } = await buildUser(db);
    const other = await buildBranch(db);
    const { token } = await buildSession(db, user.id);
    const own = await request(app).get("/test/branch").set(cookieHeaders(token, branchIds[0]));
    expect(own.status).toBe(200);
    expect(own.body.data.branchId).toBe(branchIds[0]);
    expect(
      (await request(app).get("/test/branch").set(cookieHeaders(token, other.id))).status,
    ).toBe(403);
  });

  it("lets owners act in any active branch, never a deactivated or unknown one", async () => {
    const { user } = await buildUser(db, { roles: ["owner"] });
    const active = await buildBranch(db);
    const inactive = await buildBranch(db, { isActive: false });
    const { token } = await buildSession(db, user.id);
    expect(
      (await request(app).get("/test/branch").set(cookieHeaders(token, active.id))).status,
    ).toBe(200);
    const closed = await request(app).get("/test/branch").set(cookieHeaders(token, inactive.id));
    expect(closed.status).toBe(422);
    expect(closed.body.error.details.rule).toBe("BRANCH_INACTIVE");
    const unknown = "01890a5d-ac96-774b-bcce-b302099a8057";
    expect((await request(app).get("/test/branch").set(cookieHeaders(token, unknown))).status).toBe(
      403,
    );
  });
});

describe("Origin check (CSRF)", () => {
  it("refuses cookie requests that change state without an allowed Origin", async () => {
    const { user } = await buildUser(db);
    const { token } = await buildSession(db, user.id);
    const noOrigin = await request(app).post("/test/change").set("Cookie", `sid=${token}`);
    expect(noOrigin.status).toBe(403);
    const foreign = await request(app)
      .post("/test/change")
      .set("Cookie", `sid=${token}`)
      .set("Origin", "https://evil.example");
    expect(foreign.status).toBe(403);
    const allowed = await request(app).post("/test/change").set(cookieHeaders(token));
    expect(allowed.status).toBe(200);
  });

  it("does not apply to reads or to bearer-token clients", async () => {
    const { user } = await buildUser(db);
    const { token } = await buildSession(db, user.id);
    expect((await request(app).get("/test/me").set("Cookie", `sid=${token}`)).status).toBe(200);
    expect((await request(app).post("/test/change").set(bearerHeaders(token))).status).toBe(200);
  });

  it("refuses a foreign Origin even without a session (login CSRF)", async () => {
    const foreign = await request(app).post("/test/change").set("Origin", "https://evil.example");
    expect(foreign.status).toBe(403);
    const plain = await request(app).post("/test/change").set("Origin", TEST_ORIGIN);
    expect(plain.status).toBe(401);
  });
});

describe("deactivation", () => {
  it("ends access immediately for an existing session", async () => {
    const { user } = await buildUser(db);
    const { token } = await buildSession(db, user.id);
    expect((await request(app).get("/test/me").set(cookieHeaders(token))).status).toBe(200);
    await db.update(users).set({ isActive: false }).where(eq(users.id, user.id));
    expect((await request(app).get("/test/me").set(cookieHeaders(token))).status).toBe(401);
  });
});
