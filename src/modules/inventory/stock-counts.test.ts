import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, barcodes, categories, products, stockCountItems } from "../../db/schema";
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

function start(headers: Headers, body: object, id = newId()) {
  return request(app)
    .post("/api/v1/stock-counts")
    .set(headers)
    .send({ id, ...body });
}

const act = (id: string, action: string, headers: Headers, body: object = {}) =>
  request(app).post(`/api/v1/stock-counts/${id}/${action}`).set(headers).send(body);

const setLines = (id: string, headers: Headers, lines: object[]) =>
  request(app).put(`/api/v1/stock-counts/${id}/lines`).set(headers).send({ lines });

const linesOf = (id: string, headers: Headers, query = "") =>
  request(app).get(`/api/v1/stock-counts/${id}/lines${query}`).set(headers);

interface LineBody {
  variant: { id: string };
  expectedMilli: number;
  countedMilli: number | null;
  varianceMilli: number | null;
}

/** A branch with two SKUs on the floor: 10 at 50.00 and 6 at 20.00. */
async function stocked() {
  const scene = await branchScene();
  const first = await insertTestVariant(db);
  const second = await insertTestVariant(db);
  await openStock(app, scene.owner.headers, [
    { variantId: first.variantId, qtyMilli: 10_000, unitCostPaisa: 5000 },
    { variantId: second.variantId, qtyMilli: 6000, unitCostPaisa: 2000 },
  ]);
  return { ...scene, first, second };
}

async function adjust(headers: Headers, variantId: string, qtyMilli: number) {
  const created = await request(app)
    .post("/api/v1/adjustments")
    .set(headers)
    .send({ id: newId(), reason: "other", lines: [{ variantId, qtyMilli }] });
  const posted = await request(app)
    .post(`/api/v1/adjustments/${created.body.data.id}/submit`)
    .set(headers)
    .send({});
  expect(posted.body.data.status).toBe("posted");
}

describe("starting a count (INV-06)", () => {
  it("freezes the location's stock once per id and allows one count per location", async () => {
    const { keeper, manager, branch, first, second, location } = await stocked();
    const id = newId();
    const created = await start(keeper.headers, { type: "full" }, id);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      id,
      type: "full",
      status: "open",
      branch: { id: branch.id },
      location: { code: "FLOOR" },
      scope: { categoryIds: [], variantIds: [] },
      summary: { lines: 2, counted: 0, uncounted: 2, varianceLines: 0 },
      uncountedPolicy: null,
      createdBy: { id: keeper.id },
    });
    expect(created.body.data.number).toMatch(/^SC/);
    expect(created.body.data.summary).not.toHaveProperty("varianceValuePaisa");
    const again = await start(keeper.headers, { type: "full" }, id);
    expect(again.status).toBe(200);
    expect(await db.$count(stockCountItems, eq(stockCountItems.stockCountId, id))).toBe(2);

    const lines = await linesOf(id, manager.headers);
    expect(lines.body.meta.total).toBe(2);
    expect(
      Object.fromEntries(
        lines.body.data.map((line: LineBody) => [line.variant.id, line.expectedMilli]),
      ),
    ).toEqual({ [first.variantId]: 10_000, [second.variantId]: 6000 });

    const second_ = await start(keeper.headers, { type: "full" });
    expect(second_.status).toBe(422);
    expect(second_.body.error.details).toMatchObject({
      rule: "COUNT_IN_PROGRESS",
      stockCountId: id,
    });
    // Another location of the branch is free; so is this one once the count is cancelled.
    const back = await start(keeper.headers, { type: "full", locationId: location("BACK") });
    expect(back.status).toBe(201);
    expect(back.body.data.summary.lines).toBe(0);
    expect((await act(id, "cancel", keeper.headers, {})).status).toBe(400);
    const cancelled = await act(id, "cancel", keeper.headers, { reason: "Wrong day" });
    expect(cancelled.body.data).toMatchObject({ status: "cancelled", cancelReason: "Wrong day" });
    expect((await start(keeper.headers, { type: "full" })).status).toBe(201);
    expect(await movementsOf("stock_count", id)).toHaveLength(0);
    const audits = await db.select().from(auditLog).where(eq(auditLog.entityId, id));
    expect(audits.map((row) => row.action).sort()).toEqual([
      "stock_count.cancelled",
      "stock_count.created",
    ]);
  });

  it("is posted by someone other than the person who started it (D-159, Q-P2e)", async () => {
    const { manager, owner } = await stocked();
    // D-272/D-273: with both exemptions off, every maker needs a second person.
    await requireSecondPerson(owner.headers);
    const created = await start(manager.headers, { type: "full" });
    expect(created.status).toBe(201);
    const id = created.body.data.id as string;
    await act(id, "review", manager.headers).expect(200);
    const own = await act(id, "post", manager.headers);
    expect(own.body.error.details.rule).toBe("SELF_APPROVAL");
  });

  it("is forbidden without the count permissions and hidden from other branches", async () => {
    const { keeper, branch } = await stocked();
    const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    expect((await start(cashier.headers, { type: "full" })).status).toBe(403);
    expect((await request(app).get("/api/v1/stock-counts").set(cashier.headers)).status).toBe(403);
    const created = await start(keeper.headers, { type: "full" });
    const id = created.body.data.id as string;
    // Counting is not posting.
    await act(id, "review", keeper.headers);
    expect((await act(id, "post", keeper.headers)).status).toBe(403);

    const elsewhere = await branchScene();
    for (const response of [
      await request(app).get(`/api/v1/stock-counts/${id}`).set(elsewhere.manager.headers),
      await linesOf(id, elsewhere.manager.headers),
      await act(id, "post", elsewhere.manager.headers),
      await act(id, "cancel", elsewhere.manager.headers, { reason: "No" }),
    ]) {
      expect(response.status).toBe(404);
    }
    const theirs = await request(app).get("/api/v1/stock-counts").set(elsewhere.manager.headers);
    expect(theirs.body.data).toEqual([]);
    const mine = await request(app).get("/api/v1/stock-counts?status=review").set(keeper.headers);
    expect(mine.body.data.map((row: { id: string }) => row.id)).toEqual([id]);
    expect((await start(keeper.headers, { type: "cycle" })).status).toBe(400);
    expect((await start(keeper.headers, { type: "full", variantIds: [newId()] })).status).toBe(400);
  });
});

describe("counting, review and posting", () => {
  it("posts the variance against the snapshot on top of what moved since, and skips uncounted lines", async () => {
    const { keeper, manager, branch, first, second } = await stocked();
    const created = await start(keeper.headers, { type: "full" });
    const id = created.body.data.id as string;

    // Two pieces leave the books after the snapshot (10 → 8).
    await adjust(keeper.headers, first.variantId, -2000);
    // The counter finds 9 where the sheet says 10: one is missing. The second SKU is not counted.
    const counted = await setLines(id, keeper.headers, [
      { variantId: first.variantId, countedMilli: 9000 },
    ]);
    expect(counted.status).toBe(200);
    expect(counted.body.data.summary).toMatchObject({
      lines: 2,
      counted: 1,
      uncounted: 1,
      varianceLines: 1,
    });
    const review = await request(app).get(`/api/v1/stock-counts/${id}`).set(manager.headers);
    // −1 piece at the snapshot's average of 50.00
    expect(review.body.data.summary.varianceValuePaisa).toBe(-5000);
    const varianceLines = await linesOf(id, manager.headers, "?filter=variance");
    expect(varianceLines.body.data).toMatchObject([
      {
        variant: { id: first.variantId },
        expectedMilli: 10_000,
        countedMilli: 9000,
        varianceMilli: -1000,
        varianceValuePaisa: -5000,
        countedBy: { id: keeper.id },
      },
    ]);
    const uncounted = await linesOf(id, keeper.headers, "?filter=uncounted");
    expect(uncounted.body.data).toMatchObject([
      { variant: { id: second.variantId }, countedMilli: null, varianceMilli: null },
    ]);
    expect(uncounted.body.data[0]).not.toHaveProperty("varianceValuePaisa");
    const searched = await linesOf(id, keeper.headers, `?q=${first.sku}&filter=counted`);
    expect(searched.body.meta.total).toBe(1);

    // Review comes before posting; a count in review is closed to counters until reopened.
    expect((await act(id, "post", manager.headers)).status).toBe(409);
    const inReview = await act(id, "review", keeper.headers);
    expect(inReview.body.data).toMatchObject({ status: "review", reviewedBy: { id: keeper.id } });
    expect(
      (await setLines(id, keeper.headers, [{ variantId: first.variantId, countedMilli: 1000 }]))
        .status,
    ).toBe(409);
    expect((await act(id, "reopen", keeper.headers)).body.data.status).toBe("open");
    await act(id, "review", keeper.headers);

    const posted = await act(id, "post", manager.headers);
    expect(posted.status).toBe(200);
    expect(posted.body.data).toMatchObject({
      status: "posted",
      uncountedPolicy: "skip",
      postedBy: { id: manager.id },
    });
    // 8 on the books − 1 missing = 7; the uncounted SKU is untouched.
    expect(await onHand(first.variantId, branch.id)).toBe(7000);
    expect(await onHand(second.variantId, branch.id)).toBe(6000);
    const movements = await movementsOf("stock_count", id);
    expect(
      movements.map((row) => [row.variantId, row.type, row.qtyMilli, row.unitCostPaisa]),
    ).toEqual([[first.variantId, "count", -1000, 5000]]);
    expect((await act(id, "post", manager.headers)).status).toBe(409);
    expect((await act(id, "cancel", manager.headers, { reason: "Oops" })).status).toBe(409);
    const [audit] = (await db.select().from(auditLog).where(eq(auditLog.entityId, id))).filter(
      (row) => row.action === "stock_count.posted",
    );
    expect(audit).toMatchObject({ actorId: manager.id, branchId: branch.id });
    await expectLevelsMatchMovements(first.variantId, second.variantId);
  });

  it("counts uncounted lines as zero when asked, and brings gains in at the average cost", async () => {
    const { keeper, manager, branch, first, second } = await stocked();
    const created = await start(keeper.headers, { type: "full" });
    const id = created.body.data.id as string;
    await setLines(id, keeper.headers, [{ variantId: first.variantId, countedMilli: 12_000 }]);
    await act(id, "review", keeper.headers);
    const posted = await act(id, "post", manager.headers, { uncounted: "zero" });
    expect(posted.body.data).toMatchObject({
      status: "posted",
      uncountedPolicy: "zero",
      summary: { lines: 2, counted: 2, uncounted: 0, varianceLines: 2 },
    });
    expect(await costOf(first.variantId, branch.id)).toMatchObject({
      onHandMilli: 12_000,
      avgCostPaisa: 5000,
    });
    expect(await onHand(second.variantId, branch.id)).toBe(0);
    const movements = await movementsOf("stock_count", id);
    expect(
      Object.fromEntries(movements.map((row) => [row.variantId, [row.type, row.qtyMilli]])),
    ).toEqual({
      [first.variantId]: ["count", 2000],
      [second.variantId]: ["count", -6000],
    });
    await expectLevelsMatchMovements(first.variantId, second.variantId);
  });

  it("refuses a loss larger than the stock left, and posts nothing of it", async () => {
    const { keeper, manager, branch, first, second } = await stocked();
    const created = await start(keeper.headers, { type: "full" });
    const id = created.body.data.id as string;
    await adjust(keeper.headers, first.variantId, -9000);
    await setLines(id, keeper.headers, [
      { variantId: second.variantId, countedMilli: 5000 },
      { variantId: first.variantId, countedMilli: 7000 },
    ]);
    await act(id, "review", keeper.headers);
    const refused = await act(id, "post", manager.headers);
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.rule).toBe("NEGATIVE_STOCK");
    expect(await onHand(first.variantId, branch.id)).toBe(1000);
    expect(await onHand(second.variantId, branch.id)).toBe(6000);
    expect(await movementsOf("stock_count", id)).toHaveLength(0);
    const still = await request(app).get(`/api/v1/stock-counts/${id}`).set(manager.headers);
    expect(still.body.data.status).toBe("review");
    await expectLevelsMatchMovements(first.variantId, second.variantId);
  });

  it("adds each scan's pack quantity to the line, by barcode or SKU", async () => {
    const { keeper, first, second } = await stocked();
    await db.insert(barcodes).values([
      { id: newId(), variantId: first.variantId, code: "8941234567890", kind: "ean13" },
      {
        id: newId(),
        variantId: first.variantId,
        code: "18941234567897",
        kind: "other",
        packQtyMilli: 12_000,
      },
    ]);
    const created = await start(keeper.headers, { type: "full" });
    const id = created.body.data.id as string;
    const scan = (body: object) => act(id, "scan", keeper.headers, body);

    const single = await scan({ code: "8941234567890" });
    expect(single.status).toBe(200);
    expect(single.body.data).toMatchObject({
      variant: { id: first.variantId },
      expectedMilli: 10_000,
      countedMilli: 1000,
      varianceMilli: -9000,
      countedBy: { id: keeper.id },
    });
    expect((await scan({ code: "18941234567897" })).body.data.countedMilli).toBe(13_000);
    expect((await scan({ code: "8941234567890", qtyMilli: 3000 })).body.data.countedMilli).toBe(
      16_000,
    );
    expect((await scan({ code: second.sku })).body.data).toMatchObject({
      variant: { id: second.variantId },
      countedMilli: 1000,
    });
    expect((await scan({ code: "0000000000000" })).status).toBe(404);
    expect((await scan({ code: "8941234567890", qtyMilli: 500 })).body.error.details.rule).toBe(
      "QTY_NOT_WHOLE",
    );
    // Typing a quantity replaces what the scans added up.
    const typed = await setLines(id, keeper.headers, [
      { variantId: first.variantId, countedMilli: 10_000 },
    ]);
    expect(typed.body.data.summary).toMatchObject({ counted: 2, varianceLines: 1 });
    const twice = await setLines(id, keeper.headers, [
      { variantId: first.variantId, countedMilli: 1000 },
      { variantId: first.variantId, countedMilli: 2000 },
    ]);
    expect(twice.status).toBe(400);
  });

  it("limits a cycle count to its categories and SKUs, and adds found SKUs inside it", async () => {
    const { keeper, manager, owner, branch, first, second } = await stocked();
    // A sub-category of the first SKU's category, holding a SKU the books show no stock of.
    const childId = newId();
    await db.insert(categories).values({
      id: childId,
      parentId: first.categoryId,
      name: `Child ${childId.slice(-6)}`,
      slug: `child-${childId.slice(-12)}`,
      depth: 2,
    });
    const inChild = await insertTestVariant(db);
    await db
      .update(products)
      .set({ categoryId: childId })
      .where(eq(products.id, inChild.productId));
    const named = await insertTestVariant(db);
    const dated = await insertTestVariant(db, { trackExpiry: true });
    await openStock(app, owner.headers, [
      {
        variantId: dated.variantId,
        qtyMilli: 4000,
        unitCostPaisa: 3000,
        batchNo: "D1",
        expiryDate: "2028-05-31",
      },
    ]);

    const created = await start(keeper.headers, {
      type: "cycle",
      categoryIds: [first.categoryId],
      variantIds: [named.variantId, dated.variantId],
    });
    const id = created.body.data.id as string;
    expect(created.body.data.scope).toEqual({
      categoryIds: [first.categoryId],
      variantIds: [named.variantId, dated.variantId],
    });
    const sheet = await linesOf(id, keeper.headers);
    // The category's stocked SKU, the named SKU without stock (expected 0), the dated batch.
    expect(
      Object.fromEntries(
        sheet.body.data.map((line: LineBody) => [line.variant.id, line.expectedMilli]),
      ),
    ).toEqual({ [first.variantId]: 10_000, [named.variantId]: 0, [dated.variantId]: 4000 });

    const outside = await setLines(id, keeper.headers, [
      { variantId: second.variantId, countedMilli: 1000 },
    ]);
    expect(outside.status).toBe(400);
    const batchLine = sheet.body.data.find(
      (line: LineBody) => line.variant.id === dated.variantId,
    ) as { batch: { id: string; batchNo: string } };
    expect(batchLine.batch.batchNo).toBe("D1");
    const noBatch = await setLines(id, keeper.headers, [
      { variantId: dated.variantId, countedMilli: 1000 },
    ]);
    expect(noBatch.body.error.details.rule).toBe("EXPIRY_REQUIRED");

    const counted = await setLines(id, keeper.headers, [
      { variantId: first.variantId, countedMilli: 10_000 },
      { variantId: named.variantId, countedMilli: 0 },
      { variantId: inChild.variantId, countedMilli: 3000 },
      { variantId: dated.variantId, batchId: batchLine.batch.id, countedMilli: 2500 },
    ]);
    // 2.5 pieces: nothing of the request is kept, not even the lines before the bad one.
    expect(counted.body.error.details.rule).toBe("QTY_NOT_WHOLE");
    expect((await linesOf(id, keeper.headers, "?filter=counted")).body.meta.total).toBe(0);
    const fixed = await setLines(id, keeper.headers, [
      { variantId: first.variantId, countedMilli: 10_000 },
      { variantId: named.variantId, countedMilli: 0 },
      { variantId: inChild.variantId, countedMilli: 3000 },
      { variantId: dated.variantId, batchId: batchLine.batch.id, countedMilli: 3000 },
    ]);
    expect(fixed.body.data.summary).toMatchObject({ lines: 4, counted: 4, varianceLines: 2 });
    await act(id, "review", keeper.headers);
    const posted = await act(id, "post", manager.headers);
    expect(posted.body.data.status).toBe("posted");
    expect(await onHand(inChild.variantId, branch.id)).toBe(3000);
    expect(await onHand(dated.variantId, branch.id)).toBe(3000);
    expect(await onHand(first.variantId, branch.id)).toBe(10_000);
    expect(await onHand(second.variantId, branch.id)).toBe(6000);
    expect(await movementsOf("stock_count", id)).toHaveLength(2);
    await expectLevelsMatchMovements(
      first.variantId,
      second.variantId,
      inChild.variantId,
      named.variantId,
      dated.variantId,
    );
  });
});
