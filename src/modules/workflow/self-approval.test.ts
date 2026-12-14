import { and, eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { approvalRules, auditLog } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildRole, TEST_PIN } from "../../test/builders";
import {
  requireSecondPerson,
  setOwnerMayApproveOwn,
  setSmallTeamMode,
} from "../../test/owner-self-approval";
import { insertTestVariant } from "../inventory/test-helpers";
import {
  actor,
  api,
  app,
  PURCHASING_PERMISSIONS,
  scene,
  staff,
  type Headers,
} from "../purchasing/test-support";

/**
 * Owner decisions 2026-12-14: the owner may approve documents they created (D-272), and in
 * small-team mode so may anyone who holds the approve permission (D-273). Each is recorded.
 */

async function draftOrder(headers: Headers, supplierId: string, costPaisa = 12_000) {
  const rice = await insertTestVariant(db, { name: "Miniket rice" });
  const id = newId();
  const created = await api.createOrder(headers, {
    id,
    supplierId,
    lines: [{ variantId: rice.variantId, qtyMilli: 10_000, costPaisa }],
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
      after: { rule: "SELF_APPROVAL", basis: "owner", setting: "security.ownerMayApproveOwn" },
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

  it("refuses the owner too with both exemptions off, and only the owner changes them", async () => {
    const { owner, branch, supplier } = await scene();
    const admin = await staff(branch.id, ["settings.view", "settings.update"]);
    for (const key of ["security.ownerMayApproveOwn", "security.smallTeamMode"]) {
      const byAdmin = await request(app)
        .put(`/api/v1/settings/${key}`)
        .set(admin.headers)
        .send({ value: false });
      expect(byAdmin.status).toBe(403);
    }

    await requireSecondPerson(owner.headers);
    expect((await me(owner.headers)).body.data.mayApproveOwn).toBe(false);
    const changed = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "setting.changed"), eq(auditLog.actorId, owner.user.id)));
    expect(changed.map((row) => row.after)).toEqual(
      expect.arrayContaining([
        { key: "security.ownerMayApproveOwn", value: false },
        { key: "security.smallTeamMode", value: false },
      ]),
    );

    const id = await draftOrder(owner.headers, supplier.id);
    const self = await api.approveOrder(owner.headers, id);
    expect(self.status).toBe(422);
    expect(self.body.error.details.rule).toBe("SELF_APPROVAL");
    expect(await selfApprovalRows(id)).toHaveLength(0);
  });

  it("lets the owner give a POS approval with their own PIN, recorded", async () => {
    const { owner, branch } = await scene();
    await setOwnerMayApproveOwn(owner.headers, true);
    const boss = await actor({ roles: ["owner"], pin: TEST_PIN }, branch.id);
    const id = newId();
    const approval = await request(app).post("/api/v1/overrides").set(boss.headers).send({
      id,
      type: "credit_limit",
      approverId: boss.user.id,
      pin: TEST_PIN,
      reason: "Regular customer, pays Friday",
    });
    expect(approval.status, JSON.stringify(approval.body)).toBe(201);
    const [row] = await selfApprovalRows(id);
    expect(row).toMatchObject({ entityType: "override", after: { basis: "owner" } });
  });
});

describe("small-team mode (D-273)", () => {
  it("lets a permission holder approve their own order, recorded", async () => {
    const { owner, branch, supplier } = await scene();
    await setSmallTeamMode(owner.headers, true);
    const lead = await staff(branch.id, PURCHASING_PERMISSIONS);
    expect((await me(lead.headers)).body.data.mayApproveOwn).toBe(true);
    const id = await draftOrder(lead.headers, supplier.id);

    const approved = await api.approveOrder(lead.headers, id);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const [row] = await selfApprovalRows(id);
    expect(row).toMatchObject({
      actorId: lead.user.id,
      after: { basis: "small_team", setting: "security.smallTeamMode" },
    });
  });

  it("refuses the maker once the mode is off", async () => {
    const { owner, branch, supplier } = await scene();
    await setSmallTeamMode(owner.headers, false);
    const buyer = await staff(branch.id, PURCHASING_PERMISSIONS);
    expect((await me(buyer.headers)).body.data.mayApproveOwn).toBe(false);
    const id = await draftOrder(buyer.headers, supplier.id);

    const self = await api.approveOrder(buyer.headers, id);
    expect(self.status).toBe(422);
    expect(self.body.error.details.rule).toBe("SELF_APPROVAL");
    expect(await selfApprovalRows(id)).toHaveLength(0);
    // The owner keeps their own exemption.
    await setOwnerMayApproveOwn(owner.headers, true);
  });

  it("gives nobody a permission: without po.approve the maker is refused in both modes", async () => {
    const { owner, branch, supplier } = await scene();
    const clerk = await staff(
      branch.id,
      PURCHASING_PERMISSIONS.filter((permission) => permission !== "po.approve"),
    );
    for (const mode of [true, false]) {
      await setSmallTeamMode(owner.headers, mode);
      const id = await draftOrder(clerk.headers, supplier.id);
      expect((await api.approveOrder(clerk.headers, id)).status).toBe(403);
      expect(await selfApprovalRows(id)).toHaveLength(0);
    }
  });

  it("sends a level whose role nobody holds to the owner instead of letting it wait", async () => {
    const { owner, branch, supplier } = await scene();
    await setSmallTeamMode(owner.headers, true);
    await db.update(approvalRules).set({ isActive: false });
    const accountants = await buildRole(db, { permissions: ["po.view", "po.approve"] });
    const rule = await request(app)
      .post("/api/v1/approvals/rules")
      .set(owner.headers)
      .send({
        id: newId(),
        name: "Orders over ৳1,000",
        docType: "purchase_order",
        conditions: { minAmountPaisa: 100_000 },
        levels: [{ name: "Accounts", approverRoleIds: [accountants.id] }],
      });
    expect(rule.status, JSON.stringify(rule.body)).toBe(201);
    const lead = await staff(branch.id, [...PURCHASING_PERMISSIONS, "approval.view"]);
    const id = await draftOrder(lead.headers, supplier.id);

    // The lead may approve their own order, but the level is the accountants' — nobody's.
    const byLead = await api.approveOrder(lead.headers, id);
    expect(byLead.body.error.details.rule).toBe("APPROVAL_NOT_ELIGIBLE");
    const pending = await request(app)
      .get(`/api/v1/approvals/requests?refId=${id}`)
      .set(owner.headers);
    expect(pending.body.data[0]).toMatchObject({ ownerApprovesLevel: true, canDecide: true });

    const byOwner = await api.approveOrder(owner.headers, id);
    expect(byOwner.status, JSON.stringify(byOwner.body)).toBe(200);
    expect(byOwner.body.data.status).toBe("approved");
  });
});
