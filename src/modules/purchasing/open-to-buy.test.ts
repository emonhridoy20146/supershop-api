import { businessDateOf } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { auditLog } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch } from "../../test/builders";
import { openStock } from "../inventory/doc-test-helpers";
import { insertTestVariant } from "../inventory/test-helpers";
import { api, app, PURCHASING_PERMISSIONS, scene, staff } from "./test-support";

const BUDGETS = "/api/v1/otb-budgets";
const PLANS = "/api/v1/allocation-plans";

beforeEach(() => {
  resetRateLimits();
});

describe("open-to-buy budgets (PUR-15, D-194)", () => {
  it("tracks spend and holds an approval past the budget unless an overrider confirms it", async () => {
    const { owner, approver, branch, supplier } = await scene();
    const buyer = await staff(branch.id, [...PURCHASING_PERMISSIONS, "otb.manage"]);
    const viewer = await staff(branch.id, ["po.view"]);
    const period = businessDateOf(new Date()).slice(0, 7);
    const rice = await insertTestVariant(db, { name: "OTB rice" });

    const denied = await request(app)
      .post(BUDGETS)
      .set(viewer.headers)
      .send({ id: newId(), period, branchId: branch.id, budgetPaisa: 300_000 });
    expect(denied.status).toBe(403);
    // A company-wide budget needs someone who sees every branch.
    const narrow = await request(app)
      .post(BUDGETS)
      .set(buyer.headers)
      .send({ id: newId(), period: "2099-01", budgetPaisa: 300_000 });
    expect(narrow.status).toBe(403);
    const wide = await request(app)
      .post(BUDGETS)
      .set(owner.headers)
      .send({ id: newId(), period: "2099-01", budgetPaisa: 900_000_00 });
    expect(wide.status, JSON.stringify(wide.body)).toBe(201);
    expect(wide.body.data).toMatchObject({ branch: null, category: null, spentPaisa: 0 });

    const budgetId = newId();
    const created = await request(app)
      .post(BUDGETS)
      .set(buyer.headers)
      .send({ id: budgetId, period, branchId: branch.id, budgetPaisa: 300_000 });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({
      branch: { id: branch.id },
      budgetPaisa: 300_000,
      spentPaisa: 0,
      remainingPaisa: 300_000,
    });
    const again = await request(app)
      .post(BUDGETS)
      .set(buyer.headers)
      .send({ id: newId(), period, branchId: branch.id, budgetPaisa: 100_000 });
    expect(again.status).toBe(409);

    const orderId = newId();
    const order = await api.createOrder(owner.headers, {
      id: orderId,
      supplierId: supplier.id,
      lines: [{ variantId: rice.variantId, qtyMilli: 32_000, costPaisa: 12_500 }],
    });
    expect(order.status, JSON.stringify(order.body)).toBe(201);
    // ৳4,000 against ৳3,000 left: the buyer may not override.
    const held = await request(app)
      .post(`/api/v1/purchase-orders/${orderId}/approve`)
      .set(buyer.headers)
      .send({ acknowledgeWarnings: true });
    expect(held.status).toBe(422);
    expect(held.body.error.details).toMatchObject({
      rule: "OTB_EXCEEDED",
      canOverride: false,
      breaches: [{ budgetId, budgetPaisa: 300_000, spentPaisa: 0, orderPaisa: 400_000 }],
    });
    const unconfirmed = await api.approveOrder(approver.headers, orderId);
    expect(unconfirmed.body.error.details).toMatchObject({
      rule: "OTB_EXCEEDED",
      canOverride: true,
    });
    const approved = await request(app)
      .post(`/api/v1/purchase-orders/${orderId}/approve`)
      .set(approver.headers)
      .send({ acknowledgeWarnings: true });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const [row] = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entityId, orderId), eq(auditLog.action, "purchase_order.approved")));
    expect(row?.after).toMatchObject({ otbBreaches: [{ budgetId, orderPaisa: 400_000 }] });

    const spent = await request(app).get(`${BUDGETS}/${budgetId}`).set(viewer.headers).expect(200);
    expect(spent.body.data).toMatchObject({
      orderedPaisa: 400_000,
      spentPaisa: 400_000,
      remainingPaisa: -100_000,
    });
    const raised = await request(app)
      .patch(`${BUDGETS}/${budgetId}`)
      .set(buyer.headers)
      .send({ budgetPaisa: 500_000, notes: "Eid stock" });
    expect(raised.status, JSON.stringify(raised.body)).toBe(200);
    expect(raised.body.data).toMatchObject({ remainingPaisa: 100_000, notes: "Eid stock" });
    const listed = await request(app)
      .get(`${BUDGETS}?branchId=${branch.id}`)
      .set(viewer.headers)
      .expect(200);
    expect(listed.body.data.map((budget: { id: string }) => budget.id)).toEqual([budgetId]);
  });
});

describe("allocation plans (PUR-15, D-194)", () => {
  it("suggests a split, refuses a short release and releases one transfer per branch", async () => {
    const { owner, branch } = await scene();
    const north = await buildBranch(db);
    const south = await buildBranch(db);
    const viewer = await staff(branch.id, ["po.view"]);
    const soap = await insertTestVariant(db, { name: "Allocation soap" });

    const suggestion = await request(app)
      .get(
        `${PLANS}/suggest?sourceBranchId=${branch.id}&variantId=${soap.variantId}&qtyMilli=9000&branchIds=${north.id},${south.id}`,
      )
      .set(owner.headers);
    expect(suggestion.status, JSON.stringify(suggestion.body)).toBe(200);
    // Nothing sold yet: an even split (this test item may be sold in fractions).
    expect(
      suggestion.body.data.map((row: { branch: { id: string }; qtyMilli: number }) => row.qtyMilli),
    ).toEqual([4500, 4500]);
    const notAllowed = await request(app)
      .get(`${PLANS}/suggest?sourceBranchId=${branch.id}&variantId=${soap.variantId}&qtyMilli=9000`)
      .set(viewer.headers);
    expect(notAllowed.status).toBe(403);

    const toSelf = await request(app)
      .post(PLANS)
      .set(owner.headers)
      .send({
        id: newId(),
        sourceBranchId: branch.id,
        lines: [{ variantId: soap.variantId, toBranchId: branch.id, qtyMilli: 1000 }],
      });
    expect(toSelf.status).toBe(400);
    const id = newId();
    const created = await request(app)
      .post(PLANS)
      .set(owner.headers)
      .send({
        id,
        sourceBranchId: branch.id,
        notes: "Winter push",
        lines: [
          { variantId: soap.variantId, toBranchId: north.id, qtyMilli: 6000 },
          { variantId: soap.variantId, toBranchId: south.id, qtyMilli: 4000 },
        ],
      });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({
      status: "draft",
      lineCount: 2,
      totalQtyMilli: 10_000,
    });

    const short = await request(app).post(`${PLANS}/${id}/release`).set(owner.headers);
    expect(short.status).toBe(422);
    expect(short.body.error.details).toMatchObject({
      rule: "ALLOCATION_SHORT",
      shortages: [{ variantId: soap.variantId, neededMilli: 10_000, onHandMilli: 0 }],
    });
    await openStock(app, owner.headers, [
      { variantId: soap.variantId, qtyMilli: 12_000, unitCostPaisa: 4000 },
    ]);
    const released = await request(app).post(`${PLANS}/${id}/release`).set(owner.headers);
    expect(released.status, JSON.stringify(released.body)).toBe(200);
    expect(released.body.data.status).toBe("released");
    expect(released.body.data.lines[0].variant).toMatchObject({
      id: soap.variantId,
      unitCode: expect.any(String),
      saleType: expect.any(String),
    });
    const transferIds = released.body.data.lines.map(
      (line: { transfer: { id: string; number: string } | null }) => line.transfer?.id,
    );
    expect(new Set(transferIds).size).toBe(2);
    const transfer = await request(app)
      .get(`/api/v1/transfers/${String(transferIds[0])}`)
      .set(owner.headers)
      .expect(200);
    expect(transfer.body.data).toMatchObject({
      status: "requested",
      fromBranch: { id: branch.id },
      toBranch: { id: north.id },
    });
    const late = await request(app)
      .patch(`${PLANS}/${id}`)
      .set(owner.headers)
      .send({ notes: "Too late" });
    expect(late.status).toBe(409);
    const listed = await request(app)
      .get(`${PLANS}?sourceBranchId=${branch.id}&status=released`)
      .set(viewer.headers)
      .expect(200);
    expect(listed.body.data.map((plan: { id: string }) => plan.id)).toEqual([id]);
  });
});
