import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { adjustmentItems, adjustments, auditLog, business, settings } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildBusiness } from "../../test/builders";
import {
  actor,
  branchScene,
  costOf,
  expectLevelsMatchMovements,
  movementsOf,
  onHand,
  openStock,
  type Headers,
} from "./doc-test-helpers";
import { insertTestVariant } from "./test-helpers";
import { setOwnerMayApproveOwn } from "../../test/owner-self-approval";

const app = createApp();

function draft(headers: Headers, reason: string, lines: object[], id = newId()) {
  return request(app).post("/api/v1/adjustments").set(headers).send({ id, reason, lines });
}

const act = (id: string, action: string, headers: Headers, body: object = {}) =>
  request(app).post(`/api/v1/adjustments/${id}/${action}`).set(headers).send(body);

/** A branch with one SKU: 20 pieces at 100.00. */
async function stocked() {
  const scene = await branchScene();
  const { variantId } = await insertTestVariant(db);
  await openStock(app, scene.owner.headers, [
    { variantId, qtyMilli: 20_000, unitCostPaisa: 10_000 },
  ]);
  return { ...scene, variantId };
}

describe("draft adjustments (INV-05)", () => {
  it("creates a draft once per id, without a number, and lets it be edited and deleted", async () => {
    const { keeper, manager, branch, variantId, location } = await stocked();
    const id = newId();
    const lines = [{ variantId, qtyMilli: -2000, note: "Broken jar" }];
    const created = await draft(keeper.headers, "damage", lines, id);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      id,
      number: null,
      status: "draft",
      reason: "damage",
      requiresApproval: false,
      branch: { id: branch.id },
      ref: null,
      createdBy: { id: keeper.id },
      lines: [
        {
          lineNo: 1,
          qtyMilli: -2000,
          location: { code: "FLOOR" },
          batch: null,
          note: "Broken jar",
        },
      ],
    });
    // The keeper has no cost.view; the manager sees the estimate at average cost.
    expect(created.body.data).not.toHaveProperty("valuePaisa");
    expect(created.body.data.lines[0]).not.toHaveProperty("unitCostPaisa");
    const seen = await request(app).get(`/api/v1/adjustments/${id}`).set(manager.headers);
    expect(seen.body.data).toMatchObject({
      valuePaisa: 20_000,
      lines: [{ unitCostPaisa: 10_000, valuePaisa: 20_000 }],
    });
    const again = await draft(keeper.headers, "damage", lines, id);
    expect(again.status).toBe(200);
    expect(await db.$count(adjustmentItems, eq(adjustmentItems.adjustmentId, id))).toBe(1);
    expect(await onHand(variantId, branch.id)).toBe(20_000);

    const updated = await request(app)
      .patch(`/api/v1/adjustments/${id}`)
      .set(keeper.headers)
      .send({
        notes: "Shelf collapsed",
        lines: [
          { variantId, qtyMilli: -1000 },
          { variantId, locationId: location("BACK"), qtyMilli: -3000 },
        ],
      });
    expect(updated.status).toBe(200);
    expect(updated.body.data).toMatchObject({
      notes: "Shelf collapsed",
      lines: [
        { lineNo: 1, qtyMilli: -1000 },
        { lineNo: 2, qtyMilli: -3000, location: { code: "BACK" } },
      ],
    });
    // A reason that only takes stock out cannot be swapped under lines, or lines under it.
    const wrongWay = await request(app)
      .patch(`/api/v1/adjustments/${id}`)
      .set(keeper.headers)
      .send({ reason: "found" });
    expect(wrongWay.status).toBe(400);
    const stale = await request(app)
      .patch(`/api/v1/adjustments/${id}`)
      .set(keeper.headers)
      .send({ notes: "Late edit", ifUnmodifiedSince: created.body.data.updatedAt });
    expect(stale.status).toBe(409);
    expect(stale.body.error.details.reason).toBe("STALE");

    const removed = await request(app).delete(`/api/v1/adjustments/${id}`).set(keeper.headers);
    expect(removed.status).toBe(204);
    expect((await request(app).get(`/api/v1/adjustments/${id}`).set(keeper.headers)).status).toBe(
      404,
    );
    expect(await db.$count(adjustments, eq(adjustments.id, id))).toBe(0);
    const audits = await db.select().from(auditLog).where(eq(auditLog.entityId, id));
    expect(audits.map((row) => row.action).sort()).toEqual([
      "adjustment.created",
      "adjustment.deleted",
      "adjustment.updated",
    ]);
    expect(await movementsOf("adjustment", id)).toHaveLength(0);
  });

  it("is forbidden without stock.adjust, hidden from other branches, and checks its lines", async () => {
    const { keeper, branch, variantId } = await stocked();
    const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    const lines = [{ variantId, qtyMilli: -1000 }];
    expect((await draft(cashier.headers, "damage", lines)).status).toBe(403);
    expect((await request(app).get("/api/v1/adjustments").set(cashier.headers)).status).toBe(403);
    expect((await act(newId(), "approve", keeper.headers)).status).toBe(403);

    const created = await draft(keeper.headers, "damage", lines);
    const id = created.body.data.id as string;
    const elsewhere = await branchScene();
    for (const response of [
      await request(app).get(`/api/v1/adjustments/${id}`).set(elsewhere.manager.headers),
      await act(id, "submit", elsewhere.manager.headers),
      await request(app).delete(`/api/v1/adjustments/${id}`).set(elsewhere.manager.headers),
    ]) {
      expect(response.status).toBe(404);
    }
    const theirs = await request(app).get("/api/v1/adjustments").set(elsewhere.manager.headers);
    expect(theirs.body.data).toEqual([]);
    const mine = await request(app)
      .get("/api/v1/adjustments?status=draft&reason=damage")
      .set(keeper.headers);
    expect(mine.body.data.map((row: { id: string }) => row.id)).toEqual([id]);

    // Direction follows the reason; pieces are whole; the batch must be the SKU's own.
    expect((await draft(keeper.headers, "damage", [{ variantId, qtyMilli: 1000 }])).status).toBe(
      400,
    );
    expect((await draft(keeper.headers, "found", [{ variantId, qtyMilli: -1000 }])).status).toBe(
      400,
    );
    expect((await draft(keeper.headers, "transit_loss", lines)).status).toBe(400);
    const fraction = await draft(keeper.headers, "damage", [{ variantId, qtyMilli: -500 }]);
    expect(fraction.body.error.details.rule).toBe("QTY_NOT_WHOLE");
    const batch = await draft(keeper.headers, "damage", [
      { variantId, batchId: newId(), qtyMilli: -1000 },
    ]);
    expect(batch.status).toBe(404);
  });
});

describe("submission, approval and posting", () => {
  it("posts at once below the threshold, at the average cost", async () => {
    const { keeper, manager, branch, variantId } = await stocked();
    const created = await draft(keeper.headers, "own_use", [{ variantId, qtyMilli: -3000 }]);
    const id = created.body.data.id as string;
    const submitted = await act(id, "submit", keeper.headers);
    expect(submitted.status).toBe(200);
    expect(submitted.body.data).toMatchObject({
      status: "posted",
      requiresApproval: false,
      submittedBy: { id: keeper.id },
      approvedBy: null,
    });
    expect(submitted.body.data.number).toMatch(/^ADJ/);
    expect(await costOf(variantId, branch.id)).toMatchObject({
      onHandMilli: 17_000,
      avgCostPaisa: 10_000,
    });
    const movements = await movementsOf("adjustment", id);
    expect(movements.map((row) => [row.type, row.qtyMilli, row.unitCostPaisa])).toEqual([
      ["adjustment", -3000, 10_000],
    ]);
    const seen = await request(app).get(`/api/v1/adjustments/${id}`).set(manager.headers);
    expect(seen.body.data).toMatchObject({
      valuePaisa: 30_000,
      lines: [{ unitCostPaisa: 10_000, valuePaisa: 30_000 }],
    });
    const listed = await request(app)
      .get("/api/v1/adjustments?sort=-number&q=ADJ&from=2020-01-01&to=2100-01-01&status=posted")
      .set(keeper.headers);
    expect(listed.body.data.map((row: { id: string }) => row.id)).toEqual([id]);
    // Posted documents are immutable.
    expect(
      (
        await request(app)
          .patch(`/api/v1/adjustments/${id}`)
          .set(keeper.headers)
          .send({ notes: "x" })
      ).status,
    ).toBe(409);
    expect(
      (await request(app).delete(`/api/v1/adjustments/${id}`).set(keeper.headers)).status,
    ).toBe(409);
    expect((await act(id, "submit", keeper.headers)).status).toBe(409);
    expect(await db.$count(adjustments, eq(adjustments.id, id))).toBe(1);
    const audits = await db.select().from(auditLog).where(eq(auditLog.entityId, id));
    expect(audits.map((row) => row.action).sort()).toEqual([
      "adjustment.created",
      "adjustment.posted",
    ]);
    await expectLevelsMatchMovements(variantId);
  });

  it("waits for a second person above the threshold; the creator never approves (the owner only when allowed)", async () => {
    const { keeper, manager, owner, branch, variantId } = await stocked();
    // Default threshold ৳5,000: exactly ৳5,000 posts at once, one piece more waits.
    const atLimit = await draft(keeper.headers, "damage", [{ variantId, qtyMilli: -5000 }]);
    expect((await act(atLimit.body.data.id, "submit", keeper.headers)).body.data.status).toBe(
      "posted",
    );
    expect(await onHand(variantId, branch.id)).toBe(15_000);
    // A lower limit for this branch: ৳300.
    await db.insert(settings).values({
      id: newId(),
      scope: "branch",
      key: "inventory.adjustmentApprovalThresholdPaisa",
      branchId: branch.id,
      value: 30_000,
    });

    const created = await draft(owner.headers, "damage", [{ variantId, qtyMilli: -4000 }]);
    const id = created.body.data.id as string;
    const submitted = await act(id, "submit", keeper.headers);
    expect(submitted.body.data).toMatchObject({
      status: "pending",
      requiresApproval: true,
    });
    expect(submitted.body.data).not.toHaveProperty("valuePaisa");
    expect(submitted.body.data.number).toMatch(/^ADJ/);
    expect(await onHand(variantId, branch.id)).toBe(15_000);
    expect(await movementsOf("adjustment", id)).toHaveLength(0);

    // The owner wrote it, the keeper submitted it: neither may approve.
    // D-272: with the owner's exemption switched off, the owner is a maker like anyone else.
    await setOwnerMayApproveOwn(owner.headers, false);
    const byOwner = await act(id, "approve", owner.headers);
    expect(byOwner.status).toBe(422);
    expect(byOwner.body.error.details.rule).toBe("SELF_APPROVAL");
    expect((await act(id, "approve", keeper.headers)).status).toBe(403);
    const submitter = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
    const second = await draft(keeper.headers, "damage", [{ variantId, qtyMilli: -4000 }]);
    await act(second.body.data.id, "submit", submitter.headers);
    const bySubmitter = await act(second.body.data.id, "approve", submitter.headers);
    expect(bySubmitter.body.error.details.rule).toBe("SELF_APPROVAL");
    expect(await onHand(variantId, branch.id)).toBe(15_000);

    const approved = await act(id, "approve", manager.headers, { note: "Seen the breakage" });
    expect(approved.status).toBe(200);
    expect(approved.body.data).toMatchObject({
      status: "posted",
      valuePaisa: 40_000,
      approvedBy: { id: manager.id },
      approvalNote: "Seen the breakage",
    });
    expect(await onHand(variantId, branch.id)).toBe(11_000);
    expect(await movementsOf("adjustment", id)).toHaveLength(1);
    expect((await act(id, "approve", manager.headers)).status).toBe(409);
    expect((await act(id, "reject", manager.headers, { reason: "Late" })).status).toBe(409);
    const [audit] = (await db.select().from(auditLog).where(eq(auditLog.entityId, id))).filter(
      (row) => row.action === "adjustment.posted",
    );
    expect(audit).toMatchObject({ actorId: manager.id, branchId: branch.id });
    await expectLevelsMatchMovements(variantId);
  });

  it("always sends theft to approval, and a rejection leaves stock untouched", async () => {
    const { keeper, manager, branch, variantId } = await stocked();
    const created = await draft(keeper.headers, "theft", [{ variantId, qtyMilli: -1000 }]);
    const id = created.body.data.id as string;
    const submitted = await act(id, "submit", keeper.headers);
    expect(submitted.body.data).toMatchObject({ status: "pending", requiresApproval: true });
    expect((await act(id, "reject", manager.headers, {})).status).toBe(400);
    const rejected = await act(id, "reject", manager.headers, { reason: "Miscounted, not stolen" });
    expect(rejected.body.data).toMatchObject({
      status: "rejected",
      rejectedBy: { id: manager.id },
      rejectReason: "Miscounted, not stolen",
    });
    expect(await onHand(variantId, branch.id)).toBe(20_000);
    expect(await movementsOf("adjustment", id)).toHaveLength(0);
    expect((await act(id, "approve", manager.headers)).status).toBe(409);
    // A rejected adjustment keeps its number and cannot be deleted.
    expect(
      (await request(app).delete(`/api/v1/adjustments/${id}`).set(keeper.headers)).status,
    ).toBe(409);
    await expectLevelsMatchMovements(variantId);
  });

  it("brings found stock in at the average cost and never takes more than there is", async () => {
    const { keeper, branch, variantId, location } = await stocked();
    const found = await draft(keeper.headers, "found", [
      { variantId, locationId: location("BACK"), qtyMilli: 2000 },
    ]);
    const posted = await act(found.body.data.id, "submit", keeper.headers);
    expect(posted.body.data.status).toBe("posted");
    expect(await costOf(variantId, branch.id)).toMatchObject({
      onHandMilli: 22_000,
      avgCostPaisa: 10_000,
    });

    // Either direction under "other"; the value is the sum of both sides (2 + 1 pieces).
    const mixed = await draft(keeper.headers, "other", [
      { variantId, qtyMilli: -2000 },
      { variantId, locationId: location("BACK"), qtyMilli: 1000 },
    ]);
    await act(mixed.body.data.id, "submit", keeper.headers);
    const [row] = await db.select().from(adjustments).where(eq(adjustments.id, mixed.body.data.id));
    expect(row).toMatchObject({ status: "posted", valuePaisa: 30_000 });
    expect(await onHand(variantId, branch.id)).toBe(21_000);

    const tooMuch = await draft(keeper.headers, "sample", [
      { variantId, locationId: location("BACK"), qtyMilli: -4000 },
    ]);
    const refused = await act(tooMuch.body.data.id, "submit", keeper.headers);
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.rule).toBe("NEGATIVE_STOCK");
    // Nothing of the failed submission stayed: still a draft without a number.
    const [after] = await db
      .select()
      .from(adjustments)
      .where(eq(adjustments.id, tooMuch.body.data.id));
    expect(after).toMatchObject({ status: "draft", number: null });
    expect(await onHand(variantId, branch.id)).toBe(21_000);
    await expectLevelsMatchMovements(variantId);
  });

  it("writes expired batches off as expiry, but not as a sample", async () => {
    const { keeper, owner, branch } = await branchScene();
    const { variantId } = await insertTestVariant(db, { trackExpiry: true });
    await openStock(app, owner.headers, [
      { variantId, qtyMilli: 5000, unitCostPaisa: 1000, batchNo: "OLD", expiryDate: "2026-01-31" },
    ]);
    const sample = await draft(keeper.headers, "sample", [{ variantId, qtyMilli: -1000 }]);
    const refused = await act(sample.body.data.id, "submit", keeper.headers);
    expect(refused.body.error.details.rule).toBe("BATCH_EXPIRED");
    const expiry = await draft(keeper.headers, "expiry", [{ variantId, qtyMilli: -5000 }]);
    const posted = await act(expiry.body.data.id, "submit", keeper.headers);
    expect(posted.body.data.status).toBe("posted");
    expect(await onHand(variantId, branch.id)).toBe(0);
    // Found stock of a dated SKU must name its batch.
    const found = await draft(keeper.headers, "found", [{ variantId, qtyMilli: 1000 }]);
    expect(found.body.error.details.rule).toBe("EXPIRY_REQUIRED");
    await expectLevelsMatchMovements(variantId);
  });

  it("posts nothing into a closed period", async () => {
    const { keeper, branch, variantId } = await stocked();
    const created = await draft(keeper.headers, "damage", [{ variantId, qtyMilli: -1000 }]);
    const row = await buildBusiness(db);
    await db.update(business).set({ periodLockDate: "2999-12-31" }).where(eq(business.id, row.id));
    try {
      const refused = await act(created.body.data.id, "submit", keeper.headers);
      expect(refused.status).toBe(422);
      expect(refused.body.error.details.rule).toBe("PERIOD_LOCKED");
      const blocked = await draft(keeper.headers, "damage", [{ variantId, qtyMilli: -1000 }]);
      expect(blocked.body.error.details.rule).toBe("PERIOD_LOCKED");
    } finally {
      await db.update(business).set({ periodLockDate: null }).where(eq(business.id, row.id));
    }
    expect(await onHand(variantId, branch.id)).toBe(20_000);
    const [after] = await db
      .select()
      .from(adjustments)
      .where(eq(adjustments.id, created.body.data.id));
    expect(after).toMatchObject({ status: "draft", number: null });
  });
});
