import { and, eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { auditLog } from "../../db/schema";
import { newId } from "../../lib/ids";
import { setOwnerMayApproveOwn } from "../../test/owner-self-approval";
import { insertTestVariant } from "../inventory/test-helpers";
import {
  api,
  app,
  PURCHASING_PERMISSIONS,
  scene,
  staff,
  type Headers,
} from "../purchasing/test-support";

/** D-272 (owner decision 2026-12-14): the owner may approve documents they created. */

async function draftOrder(headers: Headers, supplierId: string) {
  const rice = await insertTestVariant(db, { name: "Miniket rice" });
  const id = newId();
  const created = await api.createOrder(headers, {
    id,
    supplierId,
    lines: [{ variantId: rice.variantId, qtyMilli: 10_000, costPaisa: 12_000 }],
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return id;
}

async function selfApprovalRows(entityId: string) {
  return db
    .select()
    .from(auditLog)
    .where(and(eq(auditLog.action, "approval.self"), eq(auditLog.entityId, entityId)));
}

const me = (headers: Headers) => request(app).get("/api/v1/auth/me").set(headers);

describe("owner self-approval (D-272, WFL-04)", () => {
  it("lets the owner approve their own purchase order, recorded as a self-approval", async () => {
    const { owner, supplier } = await scene();
    expect((await me(owner.headers)).body.data.mayApproveOwn).toBe(true);
    const id = await draftOrder(owner.headers, supplier.id);

    const approved = await api.approveOrder(owner.headers, id);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.data.status).toBe("approved");

    const [row] = await selfApprovalRows(id);
    expect(row).toMatchObject({
      actorId: owner.user.id,
      entityType: "purchase_order",
      after: { rule: "SELF_APPROVAL", setting: "security.ownerMayApproveOwn" },
    });
    const listed = await request(app).get("/api/v1/approvals/self-approvals").set(owner.headers);
    expect(listed.status).toBe(200);
    expect(listed.body.data).toEqual([
      expect.objectContaining({
        entityType: "purchase_order",
        entityId: id,
        rule: "SELF_APPROVAL",
        user: { id: owner.user.id, name: owner.user.name },
      }),
    ]);
  });

  it("still refuses anyone else who approves what they created", async () => {
    const { branch, supplier } = await scene();
    const buyer = await staff(branch.id, PURCHASING_PERMISSIONS);
    expect((await me(buyer.headers)).body.data.mayApproveOwn).toBe(false);
    const id = await draftOrder(buyer.headers, supplier.id);

    const self = await api.approveOrder(buyer.headers, id);
    expect(self.status).toBe(422);
    expect(self.body.error.details.rule).toBe("SELF_APPROVAL");
    expect(await selfApprovalRows(id)).toHaveLength(0);
  });

  it("refuses the owner too while the setting is off, and only the owner changes it", async () => {
    const { owner, branch, supplier } = await scene();
    const admin = await staff(branch.id, ["settings.view", "settings.update"]);
    const byAdmin = await request(app)
      .put("/api/v1/settings/security.ownerMayApproveOwn")
      .set(admin.headers)
      .send({ value: false });
    expect(byAdmin.status).toBe(403);

    await setOwnerMayApproveOwn(owner.headers, false);
    expect((await me(owner.headers)).body.data.mayApproveOwn).toBe(false);
    const changed = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "setting.changed"), eq(auditLog.actorId, owner.user.id)));
    expect(changed.at(-1)?.after).toEqual({ key: "security.ownerMayApproveOwn", value: false });

    const id = await draftOrder(owner.headers, supplier.id);
    const self = await api.approveOrder(owner.headers, id);
    expect(self.status).toBe(422);
    expect(self.body.error.details.rule).toBe("SELF_APPROVAL");
    expect(await selfApprovalRows(id)).toHaveLength(0);
  });
});
