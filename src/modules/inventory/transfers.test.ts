import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { adjustments, auditLog, stockBatches, transfers } from "../../db/schema";
import { newId } from "../../lib/ids";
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
import { requireSecondPerson } from "../../test/owner-self-approval";

const app = createApp();

async function twoBranches() {
  const a = await branchScene();
  const b = await branchScene();
  return { a, b };
}

function requestTransfer(
  headers: Headers,
  fromBranchId: string,
  toBranchId: string,
  lines: { variantId: string; qtyMilli: number }[],
  id = newId(),
) {
  return request(app)
    .post("/api/v1/transfers")
    .set(headers)
    .send({ id, fromBranchId, toBranchId, lines });
}

interface Line {
  id: string;
  variant: { id: string };
}
const itemOf = (body: { data: { lines: Line[] } }, variantId: string) => {
  const line = body.data.lines.find((candidate) => candidate.variant.id === variantId);
  if (!line) throw new Error("line not found");
  return line.id;
};

const post = (path: string, headers: Headers, body: object = {}) =>
  request(app).post(`/api/v1/transfers/${path}`).set(headers).send(body);

describe("transfer requests (INV-04)", () => {
  it("numbers a request at creation, once per id, from either branch", async () => {
    const { a, b } = await twoBranches();
    const { variantId } = await insertTestVariant(db);
    const id = newId();
    const lines = [{ variantId, qtyMilli: 5000 }];
    // The receiving branch asks for stock.
    const created = await requestTransfer(b.keeper.headers, a.branch.id, b.branch.id, lines, id);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      id,
      status: "requested",
      fromBranch: { id: a.branch.id },
      toBranch: { id: b.branch.id },
      requestedBy: { id: b.keeper.id },
      shortageAdjustment: null,
      lines: [{ lineNo: 1, requestedMilli: 5000, dispatchedMilli: null, shortageMilli: 0 }],
    });
    expect(created.body.data.number).toMatch(/^TR/);
    const again = await requestTransfer(b.keeper.headers, a.branch.id, b.branch.id, lines, id);
    expect(again.status).toBe(200);
    expect(again.body.data.number).toBe(created.body.data.number);
    expect(await db.$count(transfers, eq(transfers.id, id))).toBe(1);
    const [audit] = await db.select().from(auditLog).where(eq(auditLog.entityId, id));
    expect(audit).toMatchObject({ action: "transfer.requested" });

    // The sending branch may push stock too; an outsider may not, nor reuse the id.
    expect((await requestTransfer(a.keeper.headers, a.branch.id, b.branch.id, lines)).status).toBe(
      201,
    );
    const c = await branchScene();
    expect((await requestTransfer(c.keeper.headers, a.branch.id, b.branch.id, lines)).status).toBe(
      403,
    );
    expect(
      (await requestTransfer(c.keeper.headers, c.branch.id, b.branch.id, lines, id)).status,
    ).toBe(409);
  });

  it("is forbidden without the transfer permissions and refuses bad requests", async () => {
    const { a, b } = await twoBranches();
    const { variantId } = await insertTestVariant(db);
    const cashier = await actor({ roles: ["cashier"], branchIds: [a.branch.id] }, a.branch.id);
    const lines = [{ variantId, qtyMilli: 1000 }];
    expect((await requestTransfer(cashier.headers, a.branch.id, b.branch.id, lines)).status).toBe(
      403,
    );
    expect((await request(app).get("/api/v1/transfers").set(cashier.headers)).status).toBe(403);
    expect((await post(`${newId()}/dispatch`, cashier.headers, { lines: [] })).status).toBe(403);

    const same = await requestTransfer(a.keeper.headers, a.branch.id, a.branch.id, lines);
    expect(same.status).toBe(400);
    const fraction = await requestTransfer(a.keeper.headers, a.branch.id, b.branch.id, [
      { variantId, qtyMilli: 1500 },
    ]);
    expect(fraction.body.error.details.rule).toBe("QTY_NOT_WHOLE");
    const unknown = await requestTransfer(a.keeper.headers, a.branch.id, b.branch.id, [
      { variantId: newId(), qtyMilli: 1000 },
    ]);
    expect(unknown.status).toBe(404);
  });

  it("shows a transfer only to its two branches; only the sender dispatches, only the receiver receives", async () => {
    const { a, b } = await twoBranches();
    const c = await branchScene();
    const { variantId } = await insertTestVariant(db);
    await openStock(app, a.owner.headers, [{ variantId, qtyMilli: 10_000, unitCostPaisa: 1000 }]);
    const created = await requestTransfer(a.keeper.headers, a.branch.id, b.branch.id, [
      { variantId, qtyMilli: 4000 },
    ]);
    const id = created.body.data.id as string;
    const itemId = itemOf(created.body, variantId);
    const dispatchBody = { lines: [{ itemId, qtyMilli: 4000 }] };
    const receiveBody = { lines: [{ itemId, receivedMilli: 4000 }] };

    // Branch C sees nothing and can do nothing.
    expect((await request(app).get(`/api/v1/transfers/${id}`).set(c.keeper.headers)).status).toBe(
      404,
    );
    const listC = await request(app).get("/api/v1/transfers").set(c.keeper.headers);
    expect(listC.body.data).toEqual([]);
    expect((await post(`${id}/dispatch`, c.keeper.headers, dispatchBody)).status).toBe(404);
    expect((await post(`${id}/cancel`, c.keeper.headers, { reason: "No" })).status).toBe(404);
    expect(
      (await request(app).get(`/api/v1/transfers?branchId=${a.branch.id}`).set(c.keeper.headers))
        .status,
    ).toBe(403);

    // Direction is relative to the branch asked about.
    const out = await request(app).get("/api/v1/transfers?direction=out").set(a.keeper.headers);
    expect(out.body.data.map((row: { id: string }) => row.id)).toEqual([id]);
    expect(out.body.meta.total).toBe(1);
    const dated = await request(app)
      .get("/api/v1/transfers?from=2020-01-01&to=2100-01-01&sort=number&q=TR")
      .set(a.keeper.headers);
    expect(dated.body.data.map((row: { id: string }) => row.id)).toEqual([id]);
    const before = await request(app).get("/api/v1/transfers?to=2020-01-01").set(a.keeper.headers);
    expect(before.body.data).toEqual([]);
    const incomingAtA = await request(app)
      .get("/api/v1/transfers?direction=in")
      .set(a.keeper.headers);
    expect(incomingAtA.body.data).toEqual([]);
    const incomingAtB = await request(app)
      .get("/api/v1/transfers?direction=in&status=requested")
      .set(b.keeper.headers);
    expect(incomingAtB.body.data.map((row: { id: string }) => row.id)).toEqual([id]);

    // The receiver cannot dispatch; the sender cannot receive.
    expect((await post(`${id}/dispatch`, b.keeper.headers, dispatchBody)).status).toBe(403);
    expect((await post(`${id}/receive`, b.keeper.headers, receiveBody)).status).toBe(409);
    const dispatched = await post(`${id}/dispatch`, a.keeper.headers, dispatchBody);
    expect(dispatched.status).toBe(200);
    expect(dispatched.body.data.status).toBe("dispatched");
    expect((await post(`${id}/receive`, a.keeper.headers, receiveBody)).status).toBe(403);
    expect((await post(`${id}/receive`, c.keeper.headers, receiveBody)).status).toBe(404);
    expect((await post(`${id}/dispatch`, a.keeper.headers, dispatchBody)).status).toBe(409);
    expect((await post(`${id}/cancel`, a.keeper.headers, { reason: "Late" })).status).toBe(409);
    const received = await post(`${id}/receive`, b.keeper.headers, receiveBody);
    expect(received.status).toBe(200);
    expect(received.body.data).toMatchObject({ status: "received", shortageAdjustment: null });
    expect(await onHand(variantId, a.branch.id)).toBe(6000);
    expect(await onHand(variantId, b.branch.id)).toBe(4000);
    await expectLevelsMatchMovements(variantId);
  });
});

describe("dispatch and receipt (docs/07 §7.6)", () => {
  it("carries the sender's cost into the receiver's weighted average and hides cost without cost.view", async () => {
    const { a, b } = await twoBranches();
    const { variantId } = await insertTestVariant(db);
    await openStock(app, a.owner.headers, [{ variantId, qtyMilli: 20_000, unitCostPaisa: 10_000 }]);
    await openStock(app, b.owner.headers, [{ variantId, qtyMilli: 10_000, unitCostPaisa: 20_000 }]);
    const created = await requestTransfer(b.keeper.headers, a.branch.id, b.branch.id, [
      { variantId, qtyMilli: 12_000 },
    ]);
    const id = created.body.data.id as string;
    const itemId = itemOf(created.body, variantId);

    // 10 of the 12 requested actually leave.
    const dispatched = await post(`${id}/dispatch`, a.manager.headers, {
      lines: [{ itemId, qtyMilli: 10_000 }],
    });
    expect(dispatched.body.data).toMatchObject({
      status: "dispatched",
      valuePaisa: 100_000,
      dispatchedBy: { id: a.manager.id },
      lines: [{ requestedMilli: 12_000, dispatchedMilli: 10_000, unitCostPaisa: 10_000 }],
    });
    expect(await onHand(variantId, a.branch.id)).toBe(10_000);
    // In transit: gone from the sender, not yet at the receiver.
    expect(await onHand(variantId, b.branch.id)).toBe(10_000);
    const out = await movementsOf("transfer", id);
    expect(out.map((row) => [row.type, row.qtyMilli, row.unitCostPaisa])).toEqual([
      ["transfer_out", -10_000, 10_000],
    ]);

    const hidden = await request(app).get(`/api/v1/transfers/${id}`).set(b.keeper.headers);
    expect(hidden.body.data).not.toHaveProperty("valuePaisa");
    expect(hidden.body.data.lines[0]).not.toHaveProperty("unitCostPaisa");

    const received = await post(`${id}/receive`, b.keeper.headers, {
      lines: [{ itemId, receivedMilli: 10_000 }],
      note: "All good",
    });
    expect(received.status).toBe(200);
    // (10 × 200.00 + 10 × 100.00) ÷ 20 = 150.00; the sender's average is untouched.
    expect(await costOf(variantId, b.branch.id)).toMatchObject({
      onHandMilli: 20_000,
      avgCostPaisa: 15_000,
    });
    expect(await costOf(variantId, a.branch.id)).toMatchObject({
      onHandMilli: 10_000,
      avgCostPaisa: 10_000,
    });
    const all = await movementsOf("transfer", id);
    expect(all.find((row) => row.type === "transfer_in")).toMatchObject({
      branchId: b.branch.id,
      qtyMilli: 10_000,
      unitCostPaisa: 10_000,
    });
    const audits = await db.select().from(auditLog).where(eq(auditLog.entityId, id));
    expect(audits.map((row) => row.action).sort()).toEqual([
      "transfer.dispatched",
      "transfer.received",
      "transfer.requested",
    ]);
    await expectLevelsMatchMovements(variantId);
  });

  it("takes batches first-expiry-first-out and recreates them at the receiver", async () => {
    const { a, b } = await twoBranches();
    const { variantId } = await insertTestVariant(db, { trackExpiry: true, saleType: "weight" });
    await openStock(app, a.owner.headers, [
      {
        variantId,
        qtyMilli: 3000,
        unitCostPaisa: 5000,
        batchNo: "LATE",
        expiryDate: "2028-06-30",
        mrpPaisa: 9000,
      },
      {
        variantId,
        qtyMilli: 2000,
        unitCostPaisa: 5000,
        batchNo: "EARLY",
        expiryDate: "2028-01-31",
        mrpPaisa: 8000,
      },
    ]);
    const created = await requestTransfer(a.keeper.headers, a.branch.id, b.branch.id, [
      { variantId, qtyMilli: 3500 },
    ]);
    const id = created.body.data.id as string;
    const itemId = itemOf(created.body, variantId);
    const dispatched = await post(`${id}/dispatch`, a.keeper.headers, {
      lines: [{ itemId, qtyMilli: 3500 }],
    });
    expect(dispatched.body.data.lines[0].batches).toEqual([
      {
        batch: expect.objectContaining({ batchNo: "EARLY", expiryDate: "2028-01-31" }),
        qtyMilli: 2000,
      },
      {
        batch: expect.objectContaining({ batchNo: "LATE", expiryDate: "2028-06-30" }),
        qtyMilli: 1500,
      },
    ]);
    await post(`${id}/receive`, b.keeper.headers, {
      lines: [{ itemId, receivedMilli: 3500 }],
    });
    const stock = await request(app)
      .get(`/api/v1/stock/variants/${variantId}`)
      .set(b.owner.headers);
    expect(stock.body.data.batches).toMatchObject([
      {
        batchNo: "EARLY",
        expiryDate: "2028-01-31",
        mrpPaisa: 8000,
        onHandMilli: 2000,
        source: "transfer",
      },
      {
        batchNo: "LATE",
        expiryDate: "2028-06-30",
        mrpPaisa: 9000,
        onHandMilli: 1500,
        source: "transfer",
      },
    ]);
    const atReceiver = await db
      .select()
      .from(stockBatches)
      .where(eq(stockBatches.branchId, b.branch.id));
    expect(atReceiver.every((batch) => batch.costPaisa === 5000)).toBe(true);
    await expectLevelsMatchMovements(variantId);
  });

  it("refuses to dispatch nothing, more than requested or more than is in stock, and cancels only requests", async () => {
    const { a, b } = await twoBranches();
    const first = await insertTestVariant(db);
    const second = await insertTestVariant(db);
    await openStock(app, a.owner.headers, [
      { variantId: first.variantId, qtyMilli: 2000, unitCostPaisa: 1000 },
    ]);
    const created = await requestTransfer(a.keeper.headers, a.branch.id, b.branch.id, [
      { variantId: first.variantId, qtyMilli: 3000 },
      { variantId: second.variantId, qtyMilli: 1000 },
    ]);
    const id = created.body.data.id as string;
    const one = itemOf(created.body, first.variantId);
    const two = itemOf(created.body, second.variantId);
    const dispatch = (lines: object[]) => post(`${id}/dispatch`, a.keeper.headers, { lines });

    const nothing = await dispatch([
      { itemId: one, qtyMilli: 0 },
      { itemId: two, qtyMilli: 0 },
    ]);
    expect(nothing.status).toBe(400);
    expect((await dispatch([{ itemId: one, qtyMilli: 1000 }])).status).toBe(400);
    const tooMuch = await dispatch([
      { itemId: one, qtyMilli: 4000 },
      { itemId: two, qtyMilli: 0 },
    ]);
    expect(tooMuch.status).toBe(400);
    const stranger = await dispatch([
      { itemId: newId(), qtyMilli: 1000 },
      { itemId: two, qtyMilli: 0 },
    ]);
    expect(stranger.status).toBe(400);
    const short = await dispatch([
      { itemId: one, qtyMilli: 3000 },
      { itemId: two, qtyMilli: 0 },
    ]);
    expect(short.status).toBe(422);
    expect(short.body.error.details.rule).toBe("NEGATIVE_STOCK");
    expect(await onHand(first.variantId, a.branch.id)).toBe(2000);
    expect(await movementsOf("transfer", id)).toHaveLength(0);

    // A zero line simply does not travel.
    const partial = await dispatch([
      { itemId: one, qtyMilli: 2000 },
      { itemId: two, qtyMilli: 0 },
    ]);
    expect(
      partial.body.data.lines.map((line: { dispatchedMilli: number }) => line.dispatchedMilli),
    ).toEqual([2000, 0]);
    const over = await post(`${id}/receive`, b.keeper.headers, {
      lines: [{ itemId: one, receivedMilli: 2500 }],
    });
    expect(over.status).toBe(400);
    const received = await post(`${id}/receive`, b.keeper.headers, {
      lines: [{ itemId: one, receivedMilli: 2000 }],
    });
    expect(received.body.data.status).toBe("received");

    const other = await requestTransfer(b.keeper.headers, a.branch.id, b.branch.id, [
      { variantId: first.variantId, qtyMilli: 1000 },
    ]);
    const cancelled = await post(`${other.body.data.id}/cancel`, b.keeper.headers, {
      reason: "Not needed",
    });
    expect(cancelled.body.data).toMatchObject({
      status: "cancelled",
      cancelReason: "Not needed",
      cancelledBy: { id: b.keeper.id },
    });
    expect(
      (await post(`${other.body.data.id}/cancel`, b.keeper.headers, { reason: "Again" })).status,
    ).toBe(409);
    await expectLevelsMatchMovements(first.variantId, second.variantId);
  });
});

describe("a transfer received short", () => {
  it("raises one pending transit-loss adjustment at the receiver; approval writes the loss off once", async () => {
    const { a, b } = await twoBranches();
    const plain = await insertTestVariant(db);
    const dated = await insertTestVariant(db, { trackExpiry: true });
    await openStock(app, a.owner.headers, [
      { variantId: plain.variantId, qtyMilli: 20_000, unitCostPaisa: 4000 },
      {
        variantId: dated.variantId,
        qtyMilli: 4000,
        unitCostPaisa: 2500,
        batchNo: "B-OLD",
        expiryDate: "2028-02-28",
      },
      {
        variantId: dated.variantId,
        qtyMilli: 6000,
        unitCostPaisa: 2500,
        batchNo: "B-NEW",
        expiryDate: "2028-09-30",
      },
    ]);
    const created = await requestTransfer(b.keeper.headers, a.branch.id, b.branch.id, [
      { variantId: plain.variantId, qtyMilli: 10_000 },
      { variantId: dated.variantId, qtyMilli: 6000 },
    ]);
    const id = created.body.data.id as string;
    const plainItem = itemOf(created.body, plain.variantId);
    const datedItem = itemOf(created.body, dated.variantId);
    await post(`${id}/dispatch`, a.keeper.headers, {
      lines: [
        { itemId: plainItem, qtyMilli: 10_000 },
        { itemId: datedItem, qtyMilli: 6000 },
      ],
    });

    // 7 of 10 and 3 of 6 arrive.
    const received = await post(`${id}/receive`, b.keeper.headers, {
      lines: [
        { itemId: plainItem, receivedMilli: 7000 },
        { itemId: datedItem, receivedMilli: 3000 },
      ],
      note: "Carton torn",
    });
    expect(received.status).toBe(200);
    expect(received.body.data).toMatchObject({
      status: "received",
      shortageAdjustment: { status: "pending" },
      lines: [
        { dispatchedMilli: 10_000, receivedMilli: 7000, shortageMilli: 3000 },
        { dispatchedMilli: 6000, receivedMilli: 3000, shortageMilli: 3000 },
      ],
    });
    const adjustmentId = received.body.data.shortageAdjustment.id as string;
    expect(received.body.data.shortageAdjustment.number).toMatch(/^ADJ/);
    const [transfer] = await db.select().from(transfers).where(eq(transfers.id, id));
    expect(transfer?.shortageAdjustmentId).toBe(adjustmentId);
    expect(
      await db.$count(adjustments, eq(adjustments.refId, id)),
      "one adjustment for the whole receipt",
    ).toBe(1);

    const pending = await request(app)
      .get(`/api/v1/adjustments/${adjustmentId}`)
      .set(b.manager.headers);
    expect(pending.body.data).toMatchObject({
      status: "pending",
      reason: "transit_loss",
      requiresApproval: true,
      branch: { id: b.branch.id },
      ref: { type: "transfer", id, number: received.body.data.number },
      // 3 × 40.00 + 3 × 25.00
      valuePaisa: 19_500,
      createdBy: { id: b.keeper.id },
    });
    // The loss comes off the batch that expires last (2 of B-NEW travelled, then 1 of B-OLD).
    expect(
      pending.body.data.lines.map(
        (line: { qtyMilli: number; batch: { batchNo: string } | null }) => [
          line.qtyMilli,
          line.batch?.batchNo ?? null,
        ],
      ),
    ).toEqual([
      [-3000, null],
      [-2000, "B-NEW"],
      [-1000, "B-OLD"],
    ]);

    // Until someone decides, every dispatched unit is on the receiver's books: nothing is lost
    // between the two ledgers and nothing has been taken out twice.
    expect(await onHand(plain.variantId, a.branch.id)).toBe(10_000);
    expect(await onHand(plain.variantId, b.branch.id)).toBe(10_000);
    expect(await onHand(dated.variantId, b.branch.id)).toBe(6000);

    // The receiver who reported the shortage cannot approve it; nor can the sender's manager see it.
    const receiverBoss = await actor({ roles: ["manager"], branchIds: [b.branch.id] }, b.branch.id);
    const approve = (headers: Headers) =>
      request(app).post(`/api/v1/adjustments/${adjustmentId}/approve`).set(headers).send({});
    expect((await approve(b.keeper.headers)).status).toBe(403);
    expect((await approve(a.manager.headers)).status).toBe(404);
    const approved = await approve(receiverBoss.headers);
    expect(approved.status).toBe(200);
    expect(approved.body.data).toMatchObject({
      status: "posted",
      approvedBy: { id: receiverBoss.id },
    });

    // dispatched = what the sender lost = what the receiver holds + what was written off.
    for (const [variantId, sent, kept] of [
      [plain.variantId, 10_000, 7000],
      [dated.variantId, 6000, 3000],
    ] as const) {
      const writtenOff = (await movementsOf("adjustment", adjustmentId))
        .filter((row) => row.variantId === variantId)
        .reduce((sum, row) => sum - row.qtyMilli, 0);
      const out = (await movementsOf("transfer", id))
        .filter((row) => row.variantId === variantId && row.type === "transfer_out")
        .reduce((sum, row) => sum - row.qtyMilli, 0);
      expect(out).toBe(sent);
      expect(await onHand(variantId, b.branch.id)).toBe(kept);
      expect((await onHand(variantId, b.branch.id)) + writtenOff).toBe(sent);
    }
    expect(await onHand(plain.variantId, a.branch.id)).toBe(10_000);
    expect(await onHand(dated.variantId, a.branch.id)).toBe(4000);
    const after = await request(app).get(`/api/v1/transfers/${id}`).set(b.manager.headers);
    expect(after.body.data.shortageAdjustment).toMatchObject({
      id: adjustmentId,
      status: "posted",
    });
    expect((await approve(receiverBoss.headers)).status).toBe(409);
    await expectLevelsMatchMovements(plain.variantId, dated.variantId);
  });

  it("keeps the units on the receiver's books when the loss is rejected", async () => {
    const { a, b } = await twoBranches();
    // D-272/D-273: with both exemptions off, every maker needs a second person.
    await requireSecondPerson(a.owner.headers);
    const { variantId } = await insertTestVariant(db);
    await openStock(app, a.owner.headers, [{ variantId, qtyMilli: 5000, unitCostPaisa: 1000 }]);
    const created = await requestTransfer(a.keeper.headers, a.branch.id, b.branch.id, [
      { variantId, qtyMilli: 5000 },
    ]);
    const id = created.body.data.id as string;
    const itemId = itemOf(created.body, variantId);
    await post(`${id}/dispatch`, a.keeper.headers, { lines: [{ itemId, qtyMilli: 5000 }] });
    const received = await post(`${id}/receive`, b.manager.headers, {
      lines: [{ itemId, receivedMilli: 0 }],
    });
    const adjustmentId = received.body.data.shortageAdjustment.id as string;
    // The manager who received short holds the approval permission, and still cannot approve.
    const own = await request(app)
      .post(`/api/v1/adjustments/${adjustmentId}/approve`)
      .set(b.manager.headers)
      .send({});
    expect(own.status).toBe(422);
    expect(own.body.error.details.rule).toBe("SELF_APPROVAL");
    const rejected = await request(app)
      .post(`/api/v1/adjustments/${adjustmentId}/reject`)
      .set(b.owner.headers)
      .send({ reason: "Found in the van" });
    expect(rejected.body.data).toMatchObject({
      status: "rejected",
      rejectReason: "Found in the van",
    });
    expect(await movementsOf("adjustment", adjustmentId)).toHaveLength(0);
    expect(await onHand(variantId, a.branch.id)).toBe(0);
    expect(await onHand(variantId, b.branch.id)).toBe(5000);
    await expectLevelsMatchMovements(variantId);
  });
});
