import { DEFAULT_ROLE_PERMISSIONS, STAFF_PERMISSIONS } from "@supershop/shared";
import { desc, eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, rolePermissions } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildRole, buildSession, buildUser, systemRole } from "../../test/builders";
import { cookieHeaders } from "../../test/http";

const app = createApp();

async function actor(options: Parameters<typeof buildUser>[1] = {}) {
  const built = await buildUser(db, options);
  const { token } = await buildSession(db, built.user.id);
  return { ...built, headers: cookieHeaders(token) };
}

describe("GET /roles", () => {
  it("lists roles with counts; the owner role is locked with every staff permission", async () => {
    const owner = await actor({ roles: ["owner"] });
    await systemRole(db, "cashier");
    const res = await request(app).get("/api/v1/roles").set(owner.headers);
    expect(res.status).toBe(200);
    const ownerRole = res.body.data.find((role: { key: string }) => role.key === "owner");
    expect(ownerRole).toMatchObject({ locked: true, isSystem: true, userCount: 1 });
    expect(ownerRole.permissionCount).toBe(STAFF_PERMISSIONS.length);

    const detail = await request(app).get(`/api/v1/roles/${ownerRole.id}`).set(owner.headers);
    expect(detail.body.data.permissions).toHaveLength(STAFF_PERMISSIONS.length);
  });

  it("shows system defaults for the matrix diff", async () => {
    const owner = await actor({ roles: ["owner"] });
    const cashier = await systemRole(db, "cashier");
    const res = await request(app).get(`/api/v1/roles/${cashier.id}`).set(owner.headers);
    expect(res.body.data.defaultPermissions).toEqual([...DEFAULT_ROLE_PERMISSIONS.cashier].sort());
  });
});

describe("POST /roles", () => {
  it("creates a custom role, adding the permissions its choices require", async () => {
    const owner = await actor({ roles: ["owner"] });
    const id = newId();
    const res = await request(app)
      .post("/api/v1/roles")
      .set(owner.headers)
      .send({ id, name: "Catalogue importer", permissions: ["product.import"] });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      id,
      key: "custom_catalogue_importer",
      isSystem: false,
      locked: false,
    });
    expect(res.body.data.permissions).toEqual([
      "product.create",
      "product.import",
      "product.update",
      "product.view",
    ]);

    const again = await request(app)
      .post("/api/v1/roles")
      .set(owner.headers)
      .send({ id, name: "Catalogue importer", permissions: ["product.import"] });
    expect(again.status).toBe(200);
    const sameName = await request(app)
      .post("/api/v1/roles")
      .set(owner.headers)
      .send({ id: newId(), name: "CATALOGUE IMPORTER", permissions: [] });
    expect(sameName.body.error.details).toMatchObject({ reason: "DUPLICATE", field: "name" });
  });

  it("refuses permissions for suppliers or customers on a staff role", async () => {
    const owner = await actor({ roles: ["owner"] });
    const res = await request(app)
      .post("/api/v1/roles")
      .set(owner.headers)
      .send({ id: newId(), name: "Mixed", permissions: ["supplier_portal.access"] });
    expect(res.status).toBe(422);
  });

  it("stops a role manager from granting what they do not hold", async () => {
    const delegate = await buildRole(db, {
      permissions: ["role.view", "role.manage", "stock.view"],
    });
    const manager = await actor({ roles: [delegate] });
    const res = await request(app)
      .post("/api/v1/roles")
      .set(manager.headers)
      .send({ id: newId(), name: "Too strong", permissions: ["settings.update"] });
    expect(res.body.error.details).toMatchObject({ rule: "PRIVILEGE_ESCALATION" });
    const fine = await request(app)
      .post("/api/v1/roles")
      .set(manager.headers)
      .send({ id: newId(), name: "Stock viewer", permissions: ["stock.view"] });
    expect(fine.status).toBe(201);
  });

  it("is forbidden without role.manage", async () => {
    const manager = await actor({ roles: ["manager"] });
    const res = await request(app).post("/api/v1/roles").set(manager.headers).send({});
    expect(res.status).toBe(403);
  });
});

describe("discount limits (D-159, Q-PR4)", () => {
  it("shows a system role's seeded limits and lets only an owner change a role's limits", async () => {
    const owner = await actor({ roles: ["owner"] });
    const cashier = await systemRole(db, "cashier");
    const seeded = await request(app).get(`/api/v1/roles/${cashier.id}`).set(owner.headers);
    expect(seeded.body.data.defaultDiscountLimits).toEqual({
      maxLineDiscountBp: 500,
      maxBillDiscountBp: 200,
      maxLineDiscountPaisa: null,
      maxBillDiscountPaisa: null,
    });

    const custom = await buildRole(db, { permissions: ["stock.view"] });
    const limits = {
      maxLineDiscountBp: 750,
      maxBillDiscountBp: 300,
      maxLineDiscountPaisa: 50_000,
      maxBillDiscountPaisa: null,
    };
    const set = await request(app)
      .put(`/api/v1/roles/${custom.id}/discount-limits`)
      .set(owner.headers)
      .send(limits);
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body.data).toMatchObject({ discountLimits: limits, defaultDiscountLimits: null });
    const [entry] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.entityId, custom.id))
      .orderBy(desc(auditLog.seq))
      .limit(1);
    expect(entry).toMatchObject({ action: "role.discount_limits_changed" });

    const tooHigh = await request(app)
      .put(`/api/v1/roles/${custom.id}/discount-limits`)
      .set(owner.headers)
      .send({ ...limits, maxLineDiscountBp: 10_001 });
    expect(tooHigh.status).toBe(400);
    // A role manager who is not an owner cannot widen discounts.
    const delegate = await buildRole(db, { permissions: ["role.view", "role.manage"] });
    const manager = await actor({ roles: [delegate] });
    const refused = await request(app)
      .put(`/api/v1/roles/${custom.id}/discount-limits`)
      .set(manager.headers)
      .send(limits);
    expect(refused.body.error.details.rule).toBe("PRIVILEGE_ESCALATION");
    const ownerRole = await systemRole(db, "owner");
    const locked = await request(app)
      .put(`/api/v1/roles/${ownerRole.id}/discount-limits`)
      .set(owner.headers)
      .send(limits);
    expect(locked.body.error.details.rule).toBe("ROLE_LOCKED");
  });
});

describe("editing roles", () => {
  it("never edits the owner role", async () => {
    const owner = await actor({ roles: ["owner"] });
    const ownerRole = await systemRole(db, "owner");
    const rename = await request(app)
      .patch(`/api/v1/roles/${ownerRole.id}`)
      .set(owner.headers)
      .send({ name: "Boss" });
    expect(rename.body.error.details.rule).toBe("ROLE_LOCKED");
    const matrix = await request(app)
      .put(`/api/v1/roles/${ownerRole.id}/permissions`)
      .set(owner.headers)
      .send({ permissions: [] });
    expect(matrix.body.error.details.rule).toBe("ROLE_LOCKED");
  });

  it("changes the matrix, audits added and removed permissions, and applies at once", async () => {
    const owner = await actor({ roles: ["owner"] });
    const role = await buildRole(db, { permissions: ["stock.view"] });
    const holder = await actor({ roles: [role] });
    expect((await request(app).get("/api/v1/users").set(holder.headers)).status).toBe(403);

    const res = await request(app)
      .put(`/api/v1/roles/${role.id}/permissions`)
      .set(owner.headers)
      .send({ permissions: ["user.view"], ifUnmodifiedSince: role.updatedAt.toISOString() });
    expect(res.status).toBe(200);
    expect(res.body.data.permissions).toEqual(["user.view"]);
    expect((await request(app).get("/api/v1/users").set(holder.headers)).status).toBe(200);

    const [entry] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "role.permissions_changed"));
    expect(entry?.after).toMatchObject({ added: ["user.view"], removed: ["stock.view"] });

    const stale = await request(app)
      .put(`/api/v1/roles/${role.id}/permissions`)
      .set(owner.headers)
      .send({ permissions: [], ifUnmodifiedSince: role.updatedAt.toISOString() });
    expect(stale.body.error.details.reason).toBe("STALE");
  });

  it("resets a system role to its defaults", async () => {
    const owner = await actor({ roles: ["owner"] });
    const cashier = await systemRole(db, "cashier");
    await db.delete(rolePermissions).where(eq(rolePermissions.roleId, cashier.id));
    const res = await request(app).post(`/api/v1/roles/${cashier.id}/reset`).set(owner.headers);
    expect(res.body.data.permissions).toEqual([...DEFAULT_ROLE_PERMISSIONS.cashier].sort());
    const custom = await buildRole(db);
    const notSystem = await request(app)
      .post(`/api/v1/roles/${custom.id}/reset`)
      .set(owner.headers);
    expect(notSystem.body.error.details.rule).toBe("ROLE_LOCKED");
  });

  it("archives only unused custom roles, and restores them", async () => {
    const owner = await actor({ roles: ["owner"] });
    const used = await buildRole(db);
    await buildUser(db, { roles: [used] });
    const inUse = await request(app).post(`/api/v1/roles/${used.id}/archive`).set(owner.headers);
    expect(inUse.body.error.details).toMatchObject({ rule: "ROLE_IN_USE", users: 1 });

    const unused = await buildRole(db);
    const archived = await request(app)
      .post(`/api/v1/roles/${unused.id}/archive`)
      .set(owner.headers);
    expect(archived.body.data.isActive).toBe(false);
    const restored = await request(app)
      .post(`/api/v1/roles/${unused.id}/restore`)
      .set(owner.headers);
    expect(restored.body.data.isActive).toBe(true);

    const system = await systemRole(db, "delivery");
    const locked = await request(app).post(`/api/v1/roles/${system.id}/archive`).set(owner.headers);
    expect(locked.body.error.details.rule).toBe("ROLE_LOCKED");
  });
});
