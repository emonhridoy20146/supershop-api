import { eq } from "drizzle-orm";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { sessions } from "../../db/schema";
import { ipAllowed } from "../../lib/ip-ranges";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch, buildUser, TEST_PASSWORD } from "../../test/builders";
import { TEST_ORIGIN } from "../../test/http";
import { lastCodeTo } from "../../test/sms";
import { actor } from "../inventory/doc-test-helpers";
import { policyAllows, staffSessionLifetime } from "./network-policy";

const app = createApp();

beforeEach(() => resetRateLimits());

describe("back-office allow-list (06 §12a, D-232)", () => {
  it("matches addresses and CIDR ranges of both families", () => {
    const ranges = ["203.0.113.7", "10.20.0.0/16", "2001:db8::/32"];
    expect(ipAllowed("203.0.113.7", ranges)).toBe(true);
    expect(ipAllowed("203.0.113.8", ranges)).toBe(false);
    expect(ipAllowed("10.20.255.1", ranges)).toBe(true);
    expect(ipAllowed("10.21.0.1", ranges)).toBe(false);
    expect(ipAllowed("::ffff:10.20.3.4", ranges)).toBe(true);
    expect(ipAllowed("2001:db8:1::5", ranges)).toBe(true);
    expect(ipAllowed("2001:db9::5", ranges)).toBe(false);
    expect(ipAllowed(null, ranges)).toBe(false);
    expect(ipAllowed("not-an-ip", ranges)).toBe(false);
  });

  it("applies only when on, and only to the listed kinds of session", () => {
    const policy = { enabled: true, ranges: ["10.0.0.0/8"], clients: ["web" as const] };
    expect(policyAllows(policy, "192.0.2.1", "web")).toBe(false);
    expect(policyAllows(policy, "10.1.2.3", "web")).toBe(true);
    expect(policyAllows(policy, "192.0.2.1", "desktop")).toBe(true);
    expect(policyAllows({ ...policy, enabled: false }, "192.0.2.1", "web")).toBe(true);
  });

  it("refuses a list that would shut out the network saving it", async () => {
    const branch = await buildBranch(db);
    const owner = await actor({ roles: ["owner"] }, branch.id);
    const res = await request(app)
      .put("/api/v1/settings/security.backOfficeIpAllowList")
      .set(owner.headers)
      .send({ value: { enabled: true, ranges: ["198.51.100.0/24"], clients: ["web"] } });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error.details.rule).toBe("IP_ALLOWLIST_LOCKOUT");
    const empty = await request(app)
      .put("/api/v1/settings/security.backOfficeIpAllowList")
      .set(owner.headers)
      .send({ value: { enabled: true, ranges: [], clients: ["web"] } });
    expect(empty.status).toBe(400);
  });
});

describe("per-role session lifetimes (06 §12a, D-232)", () => {
  it("shortens privileged roles and keeps the staff default for others", async () => {
    expect(await staffSessionLifetime(["cashier"])).toEqual({
      idleMinutes: 720,
      absoluteMinutes: 10_080,
    });
    expect(await staffSessionLifetime(["cashier", "accountant"])).toEqual({
      idleMinutes: 240,
      absoluteMinutes: 4320,
    });
  });

  it("opens a system administrator's session with the shorter lifetime", async () => {
    const { user } = await buildUser(db, { roles: ["system_admin"] });
    const identifier = user.username ?? "";
    await request(app)
      .post("/api/v1/auth/login")
      .set({ Origin: TEST_ORIGIN })
      .send({ identifier, password: TEST_PASSWORD })
      .expect(200);
    const res = await request(app)
      .post("/api/v1/auth/login/verify")
      .set({ Origin: TEST_ORIGIN })
      .send({ identifier, code: lastCodeTo(user.phone ?? ""), audience: "staff" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [session] = await db.select().from(sessions).where(eq(sessions.userId, user.id));
    expect(session?.idleTimeoutMinutes).toBe(240);
    const hours =
      ((session?.expiresAt.getTime() ?? 0) - (session?.createdAt.getTime() ?? 0)) / 3_600_000;
    expect(Math.round(hours)).toBe(72);
  });
});
