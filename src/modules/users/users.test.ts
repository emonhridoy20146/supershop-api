import { eq } from "drizzle-orm";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, sessions, users } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import {
  buildBranch,
  buildRole,
  buildSession,
  buildUser,
  systemRole,
  TEST_PASSWORD,
  uniquePhone,
  uniqueUsername,
} from "../../test/builders";
import { cookieHeaders, TEST_ORIGIN } from "../../test/http";
import { lastCodeTo } from "../../test/sms";

const app = createApp();

beforeEach(() => {
  resetRateLimits();
});

async function actor(options: Parameters<typeof buildUser>[1] = {}) {
  const built = await buildUser(db, options);
  const { token } = await buildSession(db, built.user.id);
  return { ...built, headers: cookieHeaders(token) };
}

async function asOwner() {
  return actor({ roles: ["owner"] });
}

async function sessionCount(userId: string) {
  const rows = await db.select().from(sessions).where(eq(sessions.userId, userId));
  return rows.filter((row) => row.revokedAt === null).length;
}

describe("POST /users", () => {
  it("creates a staff user with a one-time temporary password that must be changed", async () => {
    const owner = await asOwner();
    const branch = await buildBranch(db);
    const manager = await systemRole(db, "manager");
    const id = newId();
    const username = uniqueUsername();
    const phone = uniquePhone();
    const res = await request(app)
      .post("/api/v1/users")
      .set(owner.headers)
      .send({
        id,
        name: "Nasrin Akter",
        username,
        phone,
        roleIds: [manager.id],
        branchIds: [branch.id],
      });

    expect(res.status).toBe(201);
    expect(res.body.data.user).toMatchObject({
      id,
      name: "Nasrin Akter",
      username,
      mustChangePassword: true,
      isOwner: false,
      roles: [{ id: manager.id, key: "manager" }],
      branches: [{ id: branch.id, code: branch.code }],
    });
    const temporary = res.body.data.temporaryPassword as string;
    expect(temporary).toMatch(/^[\w-]{20}$/);

    // A manager confirms the sign-in with a code by SMS (AUTH-03), then must change the password.
    const first = await request(app)
      .post("/api/v1/auth/login")
      .set("Origin", TEST_ORIGIN)
      .send({ identifier: username, password: temporary });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data.twoStep).toBe(true);
    const signIn = await request(app)
      .post("/api/v1/auth/login/verify")
      .set("Origin", TEST_ORIGIN)
      .send({ identifier: username, code: lastCodeTo(phone), audience: "staff" });
    expect(signIn.status, JSON.stringify(signIn.body)).toBe(200);
    expect(signIn.body.data.user.mustChangePassword).toBe(true);

    const [audit] = await db.select().from(auditLog).where(eq(auditLog.entityId, id));
    expect(audit).toMatchObject({ action: "user.created", actorId: owner.user.id });
    expect(JSON.stringify(audit)).not.toContain(temporary);
  });

  it("is idempotent on the id and refuses a different payload with the same id", async () => {
    const owner = await asOwner();
    const cashier = await systemRole(db, "cashier");
    const branch = await buildBranch(db);
    const body = {
      id: newId(),
      name: "Rafi",
      phone: uniquePhone(),
      roleIds: [cashier.id],
      branchIds: [branch.id],
    };
    expect((await request(app).post("/api/v1/users").set(owner.headers).send(body)).status).toBe(
      201,
    );
    const again = await request(app).post("/api/v1/users").set(owner.headers).send(body);
    expect(again.status).toBe(200);
    expect(again.body.data.temporaryPassword).toBeUndefined();
    const different = await request(app)
      .post("/api/v1/users")
      .set(owner.headers)
      .send({ ...body, name: "Someone else" });
    expect(different.status).toBe(409);
    expect(different.body.error.details.reason).toBe("ID_MISMATCH");
  });

  it("refuses identifiers already in use", async () => {
    const owner = await asOwner();
    const { user: existing } = await buildUser(db);
    const cashier = await systemRole(db, "cashier");
    const branch = await buildBranch(db);
    const base = { name: "Copy", roleIds: [cashier.id], branchIds: [branch.id] };
    const phone = await request(app)
      .post("/api/v1/users")
      .set(owner.headers)
      .send({ ...base, id: newId(), phone: existing.phone });
    expect(phone.status).toBe(409);
    expect(phone.body.error.details).toMatchObject({ reason: "DUPLICATE", field: "phone" });
    const username = await request(app)
      .post("/api/v1/users")
      .set(owner.headers)
      .send({ ...base, id: newId(), username: existing.username?.toUpperCase() });
    expect(username.body.error.details).toMatchObject({ reason: "DUPLICATE", field: "username" });
  });

  it("stops a manager from handing out access they do not have", async () => {
    const branch = await buildBranch(db);
    const hiring = await buildRole(db, { permissions: ["user.view", "user.create", "pos.access"] });
    const manager = await actor({ roles: [hiring], branchIds: [branch.id] });
    const owner = await systemRole(db, "owner");
    const powerful = await buildRole(db, { permissions: ["settings.view", "settings.update"] });
    const cashierLike = await buildRole(db, { permissions: ["pos.access"] });
    const create = (roleIds: string[], branchIds = [branch.id]) =>
      request(app)
        .post("/api/v1/users")
        .set(manager.headers)
        .send({ id: newId(), name: "New", username: uniqueUsername(), roleIds, branchIds });

    const ownerAttempt = await create([owner.id]);
    expect(ownerAttempt.status).toBe(422);
    expect(ownerAttempt.body.error.details.rule).toBe("PRIVILEGE_ESCALATION");
    const powerAttempt = await create([powerful.id]);
    expect(powerAttempt.body.error.details).toMatchObject({
      rule: "PRIVILEGE_ESCALATION",
      missing: ["settings.update", "settings.view"],
    });
    const otherBranch = await buildBranch(db);
    expect((await create([cashierLike.id], [otherBranch.id])).status).toBe(403);
    expect((await create([cashierLike.id])).status).toBe(201);
  });

  it("requires a branch for non-owners and refuses archived or external roles", async () => {
    const owner = await asOwner();
    const cashier = await systemRole(db, "cashier");
    const archived = await buildRole(db, { isActive: false });
    const supplier = await systemRole(db, "supplier");
    const branch = await buildBranch(db);
    const create = (roleIds: string[], branchIds: string[]) =>
      request(app)
        .post("/api/v1/users")
        .set(owner.headers)
        .send({ id: newId(), name: "New", username: uniqueUsername(), roleIds, branchIds });
    const noBranch = await create([cashier.id], []);
    expect(noBranch.body.error.details.rule).toBe("BRANCH_REQUIRED");
    expect((await create([archived.id], [branch.id])).body.error.details.rule).toBe(
      "ROLE_INACTIVE",
    );
    expect((await create([supplier.id], [branch.id])).status).toBe(400);
  });

  it("is forbidden without user.create", async () => {
    const cashier = await actor({ roles: ["cashier"] });
    const res = await request(app).post("/api/v1/users").set(cashier.headers).send({});
    expect(res.status).toBe(403);
  });
});

describe("GET /users", () => {
  it("shows owners everyone and branch-scoped viewers only users of their branches", async () => {
    const owner = await asOwner();
    const branchA = await buildBranch(db);
    const branchB = await buildBranch(db);
    const viewerRole = await buildRole(db, { permissions: ["user.view"] });
    const viewer = await actor({ roles: [viewerRole], branchIds: [branchA.id] });
    const inA = await buildUser(db, { name: "Alpha Cashier", branchIds: [branchA.id] });
    const inB = await buildUser(db, { name: "Bravo Cashier", branchIds: [branchB.id] });

    const ownerList = await request(app).get("/api/v1/users?pageSize=100").set(owner.headers);
    const ownerIds = ownerList.body.data.map((row: { id: string }) => row.id);
    expect(ownerIds).toEqual(expect.arrayContaining([owner.user.id, inA.user.id, inB.user.id]));

    const scoped = await request(app).get("/api/v1/users?pageSize=100").set(viewer.headers);
    const scopedIds = scoped.body.data.map((row: { id: string }) => row.id);
    expect(scopedIds).toContain(inA.user.id);
    expect(scopedIds).not.toContain(inB.user.id);
    expect(scopedIds).not.toContain(owner.user.id);

    expect(
      (await request(app).get(`/api/v1/users/${inB.user.id}`).set(viewer.headers)).status,
    ).toBe(404);
    expect(
      (await request(app).get(`/api/v1/users/${owner.user.id}`).set(viewer.headers)).status,
    ).toBe(404);
  });

  it("filters by search, status and role, with paging metadata", async () => {
    const owner = await asOwner();
    const special = await buildRole(db, { permissions: ["stock.view"] });
    const target = await buildUser(db, { name: "Zubair Rahman", roles: [special] });
    await buildUser(db, { name: "Zubair Inactive", isActive: false });

    const byName = await request(app).get("/api/v1/users?q=zubair").set(owner.headers);
    expect(byName.body.data.map((row: { name: string }) => row.name)).toEqual(["Zubair Rahman"]);
    const all = await request(app).get("/api/v1/users?q=zubair&status=all").set(owner.headers);
    expect(all.body.meta.total).toBe(2);
    const byRole = await request(app).get(`/api/v1/users?roleId=${special.id}`).set(owner.headers);
    expect(byRole.body.data.map((row: { id: string }) => row.id)).toEqual([target.user.id]);
    const byPhone = await request(app)
      .get(`/api/v1/users?q=${target.user.phone?.slice(-6)}`)
      .set(owner.headers);
    expect(byPhone.body.data[0]?.id).toBe(target.user.id);
  });
});

describe("PATCH /users/:id", () => {
  it("updates details, audits the change, and refuses stale edits", async () => {
    const owner = await asOwner();
    const { user } = await buildUser(db);
    const res = await request(app).patch(`/api/v1/users/${user.id}`).set(owner.headers).send({
      name: "Renamed",
      email: "Renamed@Example.com",
      ifUnmodifiedSince: user.updatedAt.toISOString(),
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ name: "Renamed", email: "renamed@example.com" });

    const stale = await request(app)
      .patch(`/api/v1/users/${user.id}`)
      .set(owner.headers)
      .send({ name: "Again", ifUnmodifiedSince: user.updatedAt.toISOString() });
    expect(stale.status).toBe(409);
    expect(stale.body.error.details.reason).toBe("STALE");

    const noLogin = await request(app)
      .patch(`/api/v1/users/${user.id}`)
      .set(owner.headers)
      .send({ phone: null, username: null });
    expect(noLogin.status).toBe(400);
    const audits = await db.select().from(auditLog).where(eq(auditLog.entityId, user.id));
    expect(audits.map((row) => row.action)).toEqual(["user.updated"]);
  });
});

describe("roles and branches of a user", () => {
  it("replaces roles, ends the user's sessions, and never lets anyone change their own", async () => {
    const owner = await asOwner();
    const target = await buildUser(db, { roles: ["cashier"] });
    await buildSession(db, target.user.id);
    const inventory = await systemRole(db, "inventory");
    const res = await request(app)
      .put(`/api/v1/users/${target.user.id}/roles`)
      .set(owner.headers)
      .send({ roleIds: [inventory.id] });
    expect(res.status).toBe(200);
    expect(res.body.data.roles.map((role: { key: string }) => role.key)).toEqual(["inventory"]);
    expect(await sessionCount(target.user.id)).toBe(0);

    const self = await request(app)
      .put(`/api/v1/users/${owner.user.id}/roles`)
      .set(owner.headers)
      .send({ roleIds: [inventory.id] });
    expect(self.body.error.details.rule).toBe("SELF_CHANGE");
  });

  it("stops a manager removing a role with access they lack", async () => {
    const branch = await buildBranch(db);
    const managerRole = await buildRole(db, {
      permissions: ["user.view", "user.update", "pos.access"],
    });
    const manager = await actor({ roles: [managerRole], branchIds: [branch.id] });
    const powerful = await buildRole(db, { permissions: ["settings.view", "settings.update"] });
    const cashierLike = await buildRole(db, { permissions: ["pos.access"] });
    const target = await buildUser(db, { roles: [powerful], branchIds: [branch.id] });
    const res = await request(app)
      .put(`/api/v1/users/${target.user.id}/roles`)
      .set(manager.headers)
      .send({ roleIds: [cashierLike.id] });
    expect(res.body.error.details.rule).toBe("PRIVILEGE_ESCALATION");
  });

  it("assigns branches within the actor's scope and keeps at least one", async () => {
    const owner = await asOwner();
    const extra = await buildBranch(db);
    const target = await buildUser(db);
    const res = await request(app)
      .put(`/api/v1/users/${target.user.id}/branches`)
      .set(owner.headers)
      .send({ branchIds: [...target.branchIds, extra.id] });
    expect(res.status).toBe(200);
    expect(res.body.data.branches).toHaveLength(2);
    const none = await request(app)
      .put(`/api/v1/users/${target.user.id}/branches`)
      .set(owner.headers)
      .send({ branchIds: [] });
    expect(none.body.error.details.rule).toBe("BRANCH_REQUIRED");
  });
});

describe("deactivation, password reset and PIN", () => {
  it("deactivation ends sessions and blocks sign-in until reactivated", async () => {
    const owner = await asOwner();
    const target = await buildUser(db);
    await buildSession(db, target.user.id);
    const res = await request(app)
      .post(`/api/v1/users/${target.user.id}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Left the company" });
    expect(res.body.data.isActive).toBe(false);
    expect(await sessionCount(target.user.id)).toBe(0);
    const signIn = () =>
      request(app)
        .post("/api/v1/auth/login")
        .set("Origin", TEST_ORIGIN)
        .send({ identifier: target.user.username, password: TEST_PASSWORD });
    expect((await signIn()).status).toBe(401);
    const [audit] = await db.select().from(auditLog).where(eq(auditLog.action, "user.deactivated"));
    expect(audit?.reason).toBe("Left the company");

    await request(app).post(`/api/v1/users/${target.user.id}/activate`).set(owner.headers);
    expect((await signIn()).status).toBe(200);

    const self = await request(app)
      .post(`/api/v1/users/${owner.user.id}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Testing" });
    expect(self.body.error.details.rule).toBe("SELF_CHANGE");
  });

  it("password reset issues a temporary password and ends every session", async () => {
    const owner = await asOwner();
    const target = await buildUser(db);
    await buildSession(db, target.user.id);
    const res = await request(app)
      .post(`/api/v1/users/${target.user.id}/reset-password`)
      .set(owner.headers)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.data.endedSessions).toBe(1);
    const signIn = await request(app)
      .post("/api/v1/auth/login")
      .set("Origin", TEST_ORIGIN)
      .send({ identifier: target.user.username, password: res.body.data.temporaryPassword });
    expect(signIn.body.data.user.mustChangePassword).toBe(true);
  });

  it("sets a PIN that passes the PIN policy", async () => {
    const owner = await asOwner();
    const target = await buildUser(db);
    const weak = await request(app)
      .post(`/api/v1/users/${target.user.id}/pin`)
      .set(owner.headers)
      .send({ pin: "1234" });
    expect(weak.status).toBe(400);
    const ok = await request(app)
      .post(`/api/v1/users/${target.user.id}/pin`)
      .set(owner.headers)
      .send({ pin: "2580" });
    expect(ok.body.data.hasPin).toBe(true);
    const [stored] = await db.select().from(users).where(eq(users.id, target.user.id));
    expect(stored?.pinHash).toMatch(/^\$argon2id\$/);
  });

  it("lets users set their own PIN after confirming the password", async () => {
    const me = await actor();
    const res = await request(app)
      .post("/api/v1/auth/pin")
      .set(me.headers)
      .send({ currentPassword: TEST_PASSWORD, pin: "73915" });
    expect(res.status).toBe(200);
    const wrong = await request(app)
      .post("/api/v1/auth/pin")
      .set(me.headers)
      .send({ currentPassword: "not it at all", pin: "73915" });
    expect(wrong.body.error.details.rule).toBe("CURRENT_PASSWORD_INVALID");
  });

  it("lists and ends another user's sessions with user.sessions.manage", async () => {
    const owner = await asOwner();
    const target = await buildUser(db);
    await buildSession(db, target.user.id);
    await buildSession(db, target.user.id, { client: "desktop" });
    const list = await request(app)
      .get(`/api/v1/users/${target.user.id}/sessions`)
      .set(owner.headers);
    expect(list.body.data).toHaveLength(2);
    const ended = await request(app)
      .post(`/api/v1/users/${target.user.id}/sessions/revoke-all`)
      .set(owner.headers);
    expect(ended.body.data).toEqual({ ended: 2 });
    const manager = await actor({ roles: ["manager"] });
    expect(
      (await request(app).get(`/api/v1/users/${target.user.id}/sessions`).set(manager.headers))
        .status,
    ).toBe(403);
  });
});

describe("credentials of users with more access (docs/06 §3: no privilege escalation)", () => {
  async function scene() {
    const [branchA, branchB] = await Promise.all([buildBranch(db), buildBranch(db)]);
    const admin = await actor({ roles: ["system_admin"], branchIds: [branchA.id] });
    const manager = await buildUser(db, { roles: ["manager"], branchIds: [branchA.id] });
    const cashier = await buildUser(db, { roles: ["cashier"], branchIds: [branchA.id] });
    const widerCashier = await buildUser(db, {
      roles: ["cashier"],
      branchIds: [branchA.id, branchB.id],
    });
    return { admin, manager, cashier, widerCashier };
  }

  it("refuses a password reset, PIN or sign-in identifier change on a user holding sensitive access the actor lacks", async () => {
    const { admin, manager } = await scene();
    const before = await db.select().from(users).where(eq(users.id, manager.user.id));

    const reset = await request(app)
      .post(`/api/v1/users/${manager.user.id}/reset-password`)
      .set(admin.headers)
      .send({});
    expect(reset.status).toBe(422);
    expect(reset.body.error.details.rule).toBe("PRIVILEGE_ESCALATION");

    const pin = await request(app)
      .post(`/api/v1/users/${manager.user.id}/pin`)
      .set(admin.headers)
      .send({ pin: "4821" });
    expect(pin.status).toBe(422);

    const identifier = await request(app)
      .patch(`/api/v1/users/${manager.user.id}`)
      .set(admin.headers)
      .send({ username: uniqueUsername() });
    expect(identifier.status).toBe(422);

    expect(await db.select().from(users).where(eq(users.id, manager.user.id))).toEqual(before);

    const rename = await request(app)
      .patch(`/api/v1/users/${manager.user.id}`)
      .set(admin.headers)
      .send({ name: "Renamed Manager" });
    expect(rename.status).toBe(200);
  });

  it("refuses the same on a user who also works in branches outside the actor's scope", async () => {
    const { admin, widerCashier } = await scene();
    const reset = await request(app)
      .post(`/api/v1/users/${widerCashier.user.id}/reset-password`)
      .set(admin.headers)
      .send({});
    expect(reset.status).toBe(403);
  });

  it("still lets an administrator reset a cashier of their own branch", async () => {
    const { admin, cashier } = await scene();
    const reset = await request(app)
      .post(`/api/v1/users/${cashier.user.id}/reset-password`)
      .set(admin.headers)
      .send({});
    expect(reset.status).toBe(200);
    expect(reset.body.data.temporaryPassword).toEqual(expect.any(String));
  });
});

describe("the last owner under concurrency", () => {
  it("never lets two owners deactivate each other at the same moment", async () => {
    for (let round = 0; round < 5; round += 1) {
      await db.update(users).set({ isActive: false });
      const [first, second] = await Promise.all([asOwner(), asOwner()]);
      const deactivate = (by: typeof first, target: typeof first) =>
        request(app)
          .post(`/api/v1/users/${target.user.id}/deactivate`)
          .set(by.headers)
          .send({ reason: "Race" });
      const results = await Promise.all([deactivate(first, second), deactivate(second, first)]);
      const active = await db.select().from(users).where(eq(users.isActive, true));
      expect(active.length, `round ${round}: ${results.map((r) => r.status).join(",")}`).toBe(1);
    }
  });
});
