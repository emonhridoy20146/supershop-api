import { businessDateOf, type Permission } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { approvalRules, approvalSteps, auditLog } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildRole } from "../../test/builders";
import { expectPgError, withRollback } from "../../test/db";
import { insertTestVariant } from "../inventory/test-helpers";
import { actor, app, scene, type Headers } from "../purchasing/test-support";
import { escalateDue } from "./workflow.service";
import { requireSecondPerson } from "../../test/owner-self-approval";

const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);
const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const patch = (headers: Headers, path: string, body: object = {}) =>
  request(app).patch(`/api/v1${path}`).set(headers).send(body);

beforeEach(() => {
  resetRateLimits();
});

const APPROVER: readonly Permission[] = ["po.view", "po.approve", "supplier.view", "approval.view"];

/** A branch, a buyer who raises POs, two level-1 approvers, a level-2 approver and a rule. */
async function workflowScene(options: { escalateAfterHours?: number } = {}) {
  const base = await scene();
  const { branch, owner } = base;
  // Tests of one file share the database: earlier scenes' rules step aside.
  await db.update(approvalRules).set({ isActive: false });
  // These tests prove full segregation of duties (D-272/D-273 exemptions off).
  await requireSecondPerson(owner.headers);
  const buyerRole = await buildRole(db, {
    permissions: ["po.view", "po.create", "po.approve", "supplier.view", "approval.view"],
  });
  const managers = await buildRole(db, { permissions: [...APPROVER, "delegation.manage"] });
  const directors = await buildRole(db, { permissions: APPROVER });
  const area = await buildRole(db, { permissions: APPROVER });
  const person = (role: typeof managers) =>
    actor({ roles: [role], branchIds: [branch.id] }, branch.id);
  const buyer = await person(buyerRole);
  const m1 = await person(managers);
  const m2 = await person(managers);
  const director = await person(directors);
  const areaManager = await person(area);
  const ruleId = newId();
  const created = await post(owner.headers, "/approvals/rules", {
    id: ruleId,
    name: "Purchase orders over ৳50,000",
    docType: "purchase_order",
    conditions: { minAmountPaisa: 5_000_000 },
    levels: [
      {
        name: "Branch manager",
        approverRoleIds: [managers.id],
        ...(options.escalateAfterHours
          ? { escalateAfterHours: options.escalateAfterHours, escalateToRoleIds: [area.id] }
          : {}),
      },
      { name: "Director", approverRoleIds: [directors.id] },
    ],
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const variant = await insertTestVariant(db, { pricePaisa: 20_000 });
  const order = async (costPaisa: number, qtyMilli = 1000) => {
    const id = newId();
    const res = await post(buyer.headers, "/purchase-orders", {
      id,
      supplierId: base.supplier.id,
      lines: [{ variantId: variant.variantId, qtyMilli, costPaisa }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return id;
  };
  return { ...base, buyer, m1, m2, director, areaManager, managers, directors, ruleId, order };
}

async function requestOf(headers: Headers, refId: string) {
  const res = await get(headers, `/approvals/requests?refId=${refId}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data[0];
}

describe("approval rules and multi-level approval (WFL-01, WFL-03, WFL-04)", () => {
  it("an over-threshold PO needs two approvers; the creator and a repeat approver are refused", async () => {
    const { buyer, m1, m2, director, owner, order } = await workflowScene();

    // ৳60,000: the rule applies. The creator can never approve, even holding po.approve.
    const big = await order(6_000_000);
    const self = await post(buyer.headers, `/purchase-orders/${big}/approve`);
    expect(self.body.error.details.rule).toBe("SELF_APPROVAL");

    // The director cannot jump the queue: level 1 is the branch manager's.
    const early = await post(director.headers, `/purchase-orders/${big}/approve`);
    expect(early.status).toBe(422);
    expect(early.body.error.details.rule).toBe("APPROVAL_NOT_ELIGIBLE");

    const first = await post(m1.headers, `/purchase-orders/${big}/approve`);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data).toMatchObject({ status: "draft", number: null });

    // One person approves at most one level — the owner included.
    const again = await post(m1.headers, `/purchase-orders/${big}/approve`);
    expect(again.body.error.details.rule).toBe("APPROVAL_ALREADY_GIVEN");
    const pending = await requestOf(owner.headers, big);
    expect(pending).toMatchObject({
      status: "pending",
      currentLevel: 2,
      amountPaisa: 6_000_000,
      levels: [
        { level: 1, state: "approved" },
        { level: 2, state: "current" },
      ],
      steps: [{ level: 1, action: "approve", by: { id: m1.user.id }, onBehalfOf: null }],
      requestedBy: { id: buyer.user.id },
    });
    // The inbox: what waits for the caller now.
    expect((await get(director.headers, "/approvals/requests?mine=true")).body.meta.total).toBe(1);
    expect((await get(m2.headers, "/approvals/requests?mine=true")).body.meta.total).toBe(0);
    expect((await get(buyer.headers, "/approvals/requests?mine=true")).body.meta.total).toBe(0);

    const final = await post(director.headers, `/approvals/requests/${pending.id}/approve`, {
      comment: "Agreed with supplier",
    });
    expect(final.status, JSON.stringify(final.body)).toBe(200);
    expect(final.body.data).toMatchObject({ status: "approved", currentLevel: null });
    const po = await get(owner.headers, `/purchase-orders/${big}`);
    expect(po.body.data).toMatchObject({
      status: "approved",
      approvedBy: { id: director.user.id },
    });

    // ৳10,000: no rule applies, one approval as before.
    const small = await order(1_000_000);
    const single = await post(m2.headers, `/purchase-orders/${small}/approve`);
    expect(single.body.data.status).toBe("approved");
    expect(await requestOf(owner.headers, small)).toBeUndefined();

    const actions = (await db.select().from(auditLog).where(eq(auditLog.entityId, pending.id))).map(
      (row) => row.action,
    );
    expect(actions.sort()).toEqual(
      ["approval.approved", "approval.approved", "approval.requested"].sort(),
    );
  });

  it("the steps are append-only", async () => {
    const { m1, order } = await workflowScene();
    const big = await order(6_000_000);
    await post(m1.headers, `/purchase-orders/${big}/approve`).expect(200);
    await withRollback(async (tx) => {
      await expectPgError(tx, "SS001", (savepoint) =>
        savepoint.update(approvalSteps).set({ comment: "changed" }),
      );
      await expectPgError(tx, "SS001", (savepoint) => savepoint.delete(approvalSteps));
    });
  });

  it("a change of the document restarts its approval; a rejection stops it until it changes", async () => {
    const { buyer, m1, m2, director, owner, order } = await workflowScene();
    const big = await order(6_000_000);
    await post(m1.headers, `/purchase-orders/${big}/approve`).expect(200);
    const before = await requestOf(owner.headers, big);

    const edited = await patch(buyer.headers, `/purchase-orders/${big}`, {
      lines: [
        {
          variantId: (await get(owner.headers, `/purchase-orders/${big}`)).body.data.lines[0]
            .variant.id,
          qtyMilli: 1000,
          costPaisa: 7_000_000,
        },
      ],
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    // The director's approval would now cover a different amount: level 1 starts again.
    const after = await post(director.headers, `/purchase-orders/${big}/approve`);
    expect(after.body.error.details.rule).toBe("APPROVAL_NOT_ELIGIBLE");
    expect((await get(owner.headers, `/approvals/requests/${before.id}`)).body.data.status).toBe(
      "cancelled",
    );
    const fresh = await requestOf(owner.headers, big);
    expect(fresh).toMatchObject({ status: "pending", currentLevel: 1, amountPaisa: 7_000_000 });

    const rejected = await post(m2.headers, `/approvals/requests/${fresh.id}/reject`, {
      comment: "Price too high",
    });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    expect(rejected.body.data).toMatchObject({
      status: "rejected",
      levels: [{ state: "rejected" }, { state: "waiting" }],
    });
    const blocked = await post(m1.headers, `/purchase-orders/${big}/approve`);
    expect(blocked.body.error.details.rule).toBe("APPROVAL_STATE");
    // A note does not change what is approved: still blocked, and no new request opens.
    await patch(buyer.headers, `/purchase-orders/${big}`, { notes: "Please hurry" }).expect(200);
    expect(
      (await post(m1.headers, `/purchase-orders/${big}/approve`)).body.error.details.rule,
    ).toBe("APPROVAL_STATE");
    expect((await requestOf(owner.headers, big)).status).toBe("rejected");
    expect((await get(owner.headers, `/purchase-orders/${big}`)).body.data.status).toBe("draft");
  });

  it("delegates approvals to a substitute between two dates (WFL-02)", async () => {
    const { m1, m2, director, buyer, owner, order, branch } = await workflowScene();
    // A cashier-like user with po.approve but no approver role stands in for the director.
    const deputyRole = await buildRole(db, { permissions: APPROVER });
    const deputy = await actor({ roles: [deputyRole], branchIds: [branch.id] }, branch.id);
    const big = await order(6_000_000);
    await post(m1.headers, `/purchase-orders/${big}/approve`).expect(200);
    expect(
      (await post(deputy.headers, `/purchase-orders/${big}/approve`)).body.error.details.rule,
    ).toBe("APPROVAL_NOT_ELIGIBLE");

    const today = businessDateOf(new Date());
    // Delegating someone else's approvals needs approval_rule.manage; the owner may.
    const notMine = await post(m2.headers, "/approvals/delegations", {
      id: newId(),
      fromUserId: director.user.id,
      toUserId: deputy.user.id,
      fromDate: today,
      toDate: today,
    });
    expect(notMine.status).toBe(403);
    const delegation = await post(owner.headers, "/approvals/delegations", {
      id: newId(),
      fromUserId: director.user.id,
      toUserId: deputy.user.id,
      fromDate: today,
      toDate: today,
      docTypes: ["purchase_order"],
      reason: "Annual leave",
    });
    expect(delegation.status, JSON.stringify(delegation.body)).toBe(201);
    const overlap = await post(owner.headers, "/approvals/delegations", {
      id: newId(),
      fromUserId: director.user.id,
      toUserId: m2.user.id,
      fromDate: today,
      toDate: today,
    });
    expect(overlap.body.error.details.rule).toBe("DELEGATION_INVALID");
    // The creator cannot approve through a delegation either.
    const toBuyer = await post(m2.headers, "/approvals/delegations", {
      id: newId(),
      toUserId: buyer.user.id,
      fromDate: today,
      toDate: today,
    });
    expect(toBuyer.status).toBe(201);

    const approved = await post(deputy.headers, `/purchase-orders/${big}/approve`);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.data.status).toBe("approved");
    const done = await requestOf(owner.headers, big);
    expect(done.steps[1]).toMatchObject({
      by: { id: deputy.user.id },
      onBehalfOf: { id: director.user.id },
    });

    // After the delegation ends the deputy is no one's substitute.
    await post(owner.headers, `/approvals/delegations/${delegation.body.data.id}/cancel`).expect(
      200,
    );
    const second = await order(6_000_000);
    await post(m2.headers, `/purchase-orders/${second}/approve`).expect(200);
    expect(
      (await post(deputy.headers, `/purchase-orders/${second}/approve`)).body.error.details.rule,
    ).toBe("APPROVAL_NOT_ELIGIBLE");
    expect(
      (await post(buyer.headers, `/purchase-orders/${second}/approve`)).body.error.details.rule,
    ).toBe("SELF_APPROVAL");
    const mine = await get(director.headers, "/approvals/delegations");
    expect(mine.body.data[0]).toMatchObject({
      to: { id: deputy.user.id },
      docTypes: ["purchase_order"],
    });
  });

  it("escalates a level that waited too long to its escalation roles (WFL-02)", async () => {
    const { m1, areaManager, owner, order } = await workflowScene({ escalateAfterHours: 24 });
    const big = await order(6_000_000);
    expect(
      (await post(areaManager.headers, `/purchase-orders/${big}/approve`)).body.error.details.rule,
    ).toBe("APPROVAL_NOT_ELIGIBLE");
    expect((await escalateDue(new Date())).escalated).toBe(0);
    expect((await escalateDue(new Date(Date.now() + 25 * 3_600_000))).escalated).toBe(1);
    expect((await escalateDue(new Date(Date.now() + 26 * 3_600_000))).escalated).toBe(0);
    const request1 = await requestOf(owner.headers, big);
    expect(request1.levels[0]).toMatchObject({ state: "current", escalated: true });
    expect(request1.steps[0]).toMatchObject({ action: "escalate", by: null });
    await post(areaManager.headers, `/purchase-orders/${big}/approve`).expect(200);
    expect((await requestOf(owner.headers, big)).currentLevel).toBe(2);
    // The branch manager may still approve the next order's level 1 as before.
    const next = await order(6_000_000);
    await post(m1.headers, `/purchase-orders/${next}/approve`).expect(200);
  });

  it("sends a small adjustment that matches a rule for approval anyway", async () => {
    const { owner, branch, managers, m1 } = await workflowScene();
    const keeperRole = await buildRole(db, {
      permissions: ["stock.view", "stock.adjust", "product.view"],
    });
    const keeper = await actor({ roles: [keeperRole], branchIds: [branch.id] }, branch.id);
    const variant = await insertTestVariant(db);
    await post(owner.headers, "/stock/opening", {
      id: newId(),
      lines: [{ variantId: variant.variantId, qtyMilli: 10_000, unitCostPaisa: 100 }],
    }).expect(201);
    await post(owner.headers, "/approvals/rules", {
      id: newId(),
      name: "Big variances",
      docType: "stock_adjustment",
      conditions: { minVarianceBp: 2000 },
      levels: [{ name: "Manager", approverRoleIds: [managers.id] }],
    }).expect(201);
    const id = newId();
    await post(keeper.headers, "/adjustments", {
      id,
      reason: "damage",
      lines: [{ variantId: variant.variantId, qtyMilli: -3000 }],
    }).expect(201);
    const submitted = await post(keeper.headers, `/adjustments/${id}/submit`);
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
    // Worth ৳3.00 (under the threshold) but 30 % of the stock: it waits.
    expect(submitted.body.data).toMatchObject({ status: "pending", requiresApproval: true });
    const pending = await requestOf(owner.headers, id);
    expect(pending).toMatchObject({ docType: "stock_adjustment", status: "pending" });
    const approved = await post(m1.headers, `/approvals/requests/${pending.id}/approve`);
    expect(approved.status, JSON.stringify(approved.body)).toBe(403);
    expect(approved.body.error.details).toMatchObject({ permission: "stock.adjust.approve" });
  });

  it("manages rules behind approval_rule.manage and validates their approvers", async () => {
    const { owner, m1, managers } = await workflowScene();
    const body = {
      id: newId(),
      name: "Any batch",
      docType: "payment_batch",
      levels: [{ name: "Accounts", approverRoleIds: [managers.id] }],
    };
    expect((await post(m1.headers, "/approvals/rules", body)).status).toBe(403);
    const cashier = await buildRole(db, { audience: "customer" });
    const wrong = await post(owner.headers, "/approvals/rules", {
      ...body,
      levels: [{ name: "Accounts", approverRoleIds: [cashier.id] }],
    });
    expect(wrong.status).toBe(400);
    const created = await post(owner.headers, "/approvals/rules", body);
    expect(created.status).toBe(201);
    expect((await post(owner.headers, "/approvals/rules", body)).status).toBe(200);
    const updated = await patch(owner.headers, `/approvals/rules/${body.id}`, {
      ...body,
      id: undefined,
      isActive: false,
      priority: 300,
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body.data).toMatchObject({ isActive: false, priority: 300 });
    const list = await get(owner.headers, "/approvals/rules?docType=payment_batch&active=inactive");
    expect(list.body.data).toHaveLength(1);
  });

  it("reports users who hold conflicting permission pairs (WFL-04)", async () => {
    const { owner, branch } = await workflowScene();
    const both = await buildRole(db, { permissions: ["stock.adjust", "stock.adjust.approve"] });
    const risky = await actor({ roles: [both], branchIds: [branch.id] }, branch.id);
    const report = await get(owner.headers, "/approvals/sod-conflicts");
    expect(report.status).toBe(200);
    const row = report.body.data.find(
      (entry: { user: { id: string } }) => entry.user.id === risky.user.id,
    );
    expect(row.conflicts).toEqual([
      expect.objectContaining({ a: "stock.adjust", b: "stock.adjust.approve" }),
    ]);
    expect(
      report.body.data.some((entry: { user: { id: string } }) => entry.user.id === owner.user.id),
    ).toBe(false);
  });
});
