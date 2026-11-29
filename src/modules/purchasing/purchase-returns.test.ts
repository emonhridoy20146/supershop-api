import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import {
  auditLog,
  purchaseReturns,
  stockBatches,
  stockMovements,
  supplierLedger,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildBranch, buildSupplier } from "../../test/builders";
import { insertTestVariant } from "../inventory/test-helpers";
import {
  actor,
  api,
  app,
  costOf,
  expectLevelsMatchMovements,
  openingStock,
  PURCHASING_PERMISSIONS,
  scene,
  staff,
  supplierBalance,
} from "./test-support";

const URL = "/api/v1/purchase-returns";

/**
 * 10 pc of A on hand at ৳100.00, then a posted receipt of 20 pc + 2 pc free for ৳2,000.00:
 * the receipt line is worth 200,000 ÷ 22 = 9,090.91 → 9,091 a piece, and the average becomes
 * (100,000 + 200,000) ÷ 32 = 9,375.
 */
async function received() {
  const base = await scene();
  const a = await insertTestVariant(db, { pricePaisa: 15_000 });
  await openingStock(base.owner.headers, [
    { variantId: a.variantId, qtyMilli: 10_000, unitCostPaisa: 10_000 },
  ]);
  const receipt = {
    id: newId(),
    supplierId: base.supplier.id,
    lines: [
      { variantId: a.variantId, qtyMilli: 20_000, freeQtyMilli: 2000, lineTotalPaisa: 200_000 },
    ],
  };
  await api.createReceipt(base.owner.headers, receipt);
  const posted = await api.postReceipt(base.owner.headers, receipt.id);
  expect(posted.status).toBe(200);
  expect(await costOf(a.variantId, base.branch.id)).toMatchObject({
    onHandMilli: 32_000,
    avgCostPaisa: 9375,
  });
  const receiptLineId = posted.body.data.lines[0].id as string;
  const returnBody = (lines: object[], extra: object = {}) => ({
    id: newId(),
    supplierId: base.supplier.id,
    goodsReceiptId: receipt.id,
    reason: "damaged",
    lines,
    ...extra,
  });
  return { ...base, a, receipt, receiptNumber: posted.body.data.number, receiptLineId, returnBody };
}

function movementsOf(refId: string) {
  return db.select().from(stockMovements).where(eq(stockMovements.refId, refId));
}

async function auditActions(entityId: string): Promise<string[]> {
  const rows = await db.select().from(auditLog).where(eq(auditLog.entityId, entityId));
  return rows.sort((x, y) => x.seq - y.seq).map((row) => row.action);
}

describe("purchase returns (PUR-07)", () => {
  it("creates a draft once per id, crediting the receipt line's unit value by default", async () => {
    const {
      owner,
      branch,
      supplier,
      a,
      receipt,
      receiptNumber,
      receiptLineId,
      location,
      returnBody,
    } = await received();
    const body = returnBody([{ variantId: a.variantId, qtyMilli: 5000 }], { notes: "Torn bags" });
    const created = await api.createReturn(owner.headers, body);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      id: body.id,
      number: null,
      status: "draft",
      branch: { id: branch.id },
      supplier: { id: supplier.id },
      goodsReceipt: { id: receipt.id, number: receiptNumber },
      reason: "damaged",
      location: { id: location("FLOOR") },
      // 5 pc × 9,091.
      totalPaisa: 45_455,
      notes: "Torn bags",
      createdBy: { id: owner.user.id },
      postedAt: null,
    });
    expect(created.body.data.lines).toMatchObject([
      {
        lineNo: 1,
        goodsReceiptItemId: receiptLineId,
        batch: null,
        qtyMilli: 5000,
        costPaisa: 9091,
        lineTotalPaisa: 45_455,
        stockCostPaisa: null,
      },
    ]);
    const again = await api.createReturn(owner.headers, { ...body, reason: "expired" });
    expect(again.status).toBe(200);
    expect(again.body.data.reason).toBe("damaged");
    expect(
      await db.select().from(purchaseReturns).where(eq(purchaseReturns.id, body.id)),
    ).toHaveLength(1);
    // A draft moves nothing.
    expect(await movementsOf(body.id)).toEqual([]);
    expect(await supplierBalance(supplier.id)).toBe(200_000);

    // Drafts can be edited (the supplier's credit as it stands on the credit note) and deleted.
    const edited = await request(app)
      .patch(`${URL}/${body.id}`)
      .set(owner.headers)
      .send({
        reason: "quality",
        locationId: location("DMG"),
        lines: [{ variantId: a.variantId, qtyMilli: 3000, lineTotalPaisa: 30_000 }],
      });
    expect(edited.body.data).toMatchObject({
      reason: "quality",
      location: { code: "DMG" },
      totalPaisa: 30_000,
    });
    expect(edited.body.data.lines[0]).toMatchObject({ costPaisa: 10_000, lineTotalPaisa: 30_000 });
    expect((await request(app).delete(`${URL}/${body.id}`).set(owner.headers)).status).toBe(204);
    expect((await request(app).get(`${URL}/${body.id}`).set(owner.headers)).status).toBe(404);
  });

  it("posts: stock leaves at average cost and the supplier is owed less", async () => {
    const { owner, branch, supplier, a, receipt, receiptLineId, returnBody } = await received();
    const body = returnBody([{ variantId: a.variantId, qtyMilli: 5000 }]);
    await api.createReturn(owner.headers, body);
    const posted = await api.postReturn(owner.headers, body.id);
    expect(posted.status).toBe(200);
    expect(posted.body.data).toMatchObject({
      status: "posted",
      totalPaisa: 45_455,
      postedBy: { id: owner.user.id },
    });
    expect(posted.body.data.number).toMatch(new RegExp(`^PR-${branch.code}-\\d{4}-000001$`));
    // Credited at the receipt's 9,091; the stock leaves at the average of 9,375.
    expect(posted.body.data.lines[0]).toMatchObject({
      costPaisa: 9091,
      lineTotalPaisa: 45_455,
      stockCostPaisa: 9375,
    });
    expect(await movementsOf(body.id)).toMatchObject([
      {
        type: "purchase_return",
        refType: "purchase_return",
        variantId: a.variantId,
        qtyMilli: -5000,
        unitCostPaisa: 9375,
        balanceAfterMilli: 27_000,
      },
    ]);
    // Issues never change the average.
    expect(await costOf(a.variantId, branch.id)).toMatchObject({
      onHandMilli: 27_000,
      avgCostPaisa: 9375,
    });
    expect(await expectLevelsMatchMovements(a.variantId)).toBe(27_000);

    expect(await supplierBalance(supplier.id)).toBe(200_000 - 45_455);
    const entries = await db.select().from(supplierLedger).where(eq(supplierLedger.refId, body.id));
    expect(entries).toMatchObject([
      {
        type: "return",
        refType: "purchase_return",
        debitPaisa: 45_455,
        creditPaisa: 0,
        balanceAfterPaisa: 154_545,
      },
    ]);
    const receiptAfter = await api.getReceipt(owner.headers, receipt.id);
    expect(receiptAfter.body.data.lines[0]).toMatchObject({
      id: receiptLineId,
      returnedMilli: 5000,
    });
    expect(await auditActions(body.id)).toEqual([
      "purchase_return.created",
      "purchase_return.posted",
    ]);

    // Posting again changes nothing; posted returns are immutable.
    const again = await api.postReturn(owner.headers, body.id);
    expect(again.status).toBe(200);
    expect(again.body.data.number).toBe(posted.body.data.number);
    expect(await movementsOf(body.id)).toHaveLength(1);
    expect(await supplierBalance(supplier.id)).toBe(154_545);
    const edit = await request(app)
      .patch(`${URL}/${body.id}`)
      .set(owner.headers)
      .send({ notes: "changed" });
    expect(edit.status).toBe(422);
    expect(edit.body.error.details.rule).toBe("DOCUMENT_POSTED");
    const remove = await request(app).delete(`${URL}/${body.id}`).set(owner.headers);
    expect(remove.status).toBe(422);
    expect((await request(app).get(`${URL}/${body.id}`).set(owner.headers)).body.data.status).toBe(
      "posted",
    );
  });

  it("never returns more than was received less what was already returned", async () => {
    const { owner, branch, supplier, a, returnBody } = await received();
    // 22 pc came in on the line (20 + 2 free): 23 is too many already as a draft.
    const tooMany = await api.createReturn(
      owner.headers,
      returnBody([{ variantId: a.variantId, qtyMilli: 23_000 }]),
    );
    expect(tooMany.status).toBe(422);
    expect(tooMany.body.error.details).toMatchObject({
      rule: "RETURN_QTY_EXCEEDED",
      receivedMilli: 22_000,
      returnedMilli: 0,
      returnableMilli: 22_000,
    });

    // Two drafts of 12 pc each are both fine until one of them is posted.
    const first = returnBody([{ variantId: a.variantId, qtyMilli: 12_000 }]);
    const second = returnBody([{ variantId: a.variantId, qtyMilli: 12_000 }]);
    expect((await api.createReturn(owner.headers, first)).status).toBe(201);
    expect((await api.createReturn(owner.headers, second)).status).toBe(201);
    expect((await api.postReturn(owner.headers, first.id)).body.data.number).toMatch(/-000001$/);
    const balance = await supplierBalance(supplier.id);

    const refused = await api.postReturn(owner.headers, second.id);
    expect(refused.status).toBe(422);
    expect(refused.body.error.details).toMatchObject({
      rule: "RETURN_QTY_EXCEEDED",
      receivedMilli: 22_000,
      returnedMilli: 12_000,
      returnableMilli: 10_000,
      returningMilli: 12_000,
    });
    // Nothing of the refused return was written.
    expect(await movementsOf(second.id)).toEqual([]);
    expect(await supplierBalance(supplier.id)).toBe(balance);
    expect(await auditActions(second.id)).toEqual(["purchase_return.created"]);
    expect((await costOf(a.variantId, branch.id))?.onHandMilli).toBe(20_000);
    expect(await expectLevelsMatchMovements(a.variantId)).toBe(20_000);

    // The remaining 10 pc can go back, under the next number.
    const edited = await request(app)
      .patch(`${URL}/${second.id}`)
      .set(owner.headers)
      .send({ lines: [{ variantId: a.variantId, qtyMilli: 10_000 }] });
    expect(edited.status).toBe(200);
    const last = await api.postReturn(owner.headers, second.id);
    expect(last.body.data.number).toMatch(/-000002$/);
    expect((await costOf(a.variantId, branch.id))?.onHandMilli).toBe(10_000);
    const nothingLeft = await api.createReturn(
      owner.headers,
      returnBody([{ variantId: a.variantId, qtyMilli: 1000 }]),
    );
    expect(nothingLeft.body.error.details).toMatchObject({
      rule: "RETURN_QTY_EXCEEDED",
      returnableMilli: 0,
    });
  });

  it("never takes stock below zero, and takes a named expired batch", async () => {
    const { owner, branch, supplier, location } = await scene();
    const plain = await insertTestVariant(db, { pricePaisa: 15_000 });
    const dated = await insertTestVariant(db, { trackExpiry: true, pricePaisa: 15_000 });
    const opened = await openingStock(owner.headers, [
      { variantId: plain.variantId, qtyMilli: 2000, unitCostPaisa: 4000 },
      {
        variantId: dated.variantId,
        locationId: location("DMG"),
        qtyMilli: 6000,
        unitCostPaisa: 7000,
        batchNo: "OLD-1",
        expiryDate: "2026-01-31",
      },
    ]);
    expect(opened.status).toBe(201);
    const direct = (lines: object[], extra: object = {}) => ({
      id: newId(),
      supplierId: supplier.id,
      reason: "expired",
      lines,
      ...extra,
    });

    // Without a receipt line the credit defaults to the last cost.
    const short = direct([{ variantId: plain.variantId, qtyMilli: 3000 }]);
    const draft = await api.createReturn(owner.headers, short);
    expect(draft.body.data.lines[0]).toMatchObject({
      goodsReceiptItemId: null,
      costPaisa: 4000,
      lineTotalPaisa: 12_000,
    });
    const refused = await api.postReturn(owner.headers, short.id);
    expect(refused.status).toBe(422);
    expect(refused.body.error.details).toMatchObject({
      rule: "NEGATIVE_STOCK",
      requestedMilli: 3000,
      availableMilli: 2000,
    });
    expect(await movementsOf(short.id)).toEqual([]);
    expect(await supplierBalance(supplier.id)).toBe(0);
    expect((await costOf(plain.variantId, branch.id))?.onHandMilli).toBe(2000);

    // The expired batch goes back from the damaged-goods location.
    const [batch] = await db
      .select()
      .from(stockBatches)
      .where(eq(stockBatches.variantId, dated.variantId));
    const expired = direct(
      [{ variantId: dated.variantId, batchId: batch?.id, qtyMilli: 6000, costPaisa: 6500 }],
      { locationId: location("DMG") },
    );
    const expiredDraft = await api.createReturn(owner.headers, expired);
    expect(expiredDraft.body.data.lines[0].batch).toMatchObject({
      id: batch?.id,
      batchNo: "OLD-1",
      expiryDate: "2026-01-31",
    });
    const posted = await api.postReturn(owner.headers, expired.id);
    expect(posted.status).toBe(200);
    expect(posted.body.data.lines[0]).toMatchObject({
      lineTotalPaisa: 39_000,
      stockCostPaisa: 7000,
    });
    expect(await expectLevelsMatchMovements(dated.variantId)).toBe(0);
    // The supplier now owes us: a negative balance.
    expect(await supplierBalance(supplier.id)).toBe(-39_000);

    // Wrong batch, wrong receipt, unknown cost.
    const wrongBatch = await api.createReturn(
      owner.headers,
      direct([{ variantId: plain.variantId, batchId: batch?.id, qtyMilli: 1000, costPaisa: 1 }]),
    );
    expect(wrongBatch.status).toBe(400);
    expect(wrongBatch.body.error.details[0].path).toBe("lines.0.batchId");
    const never = await insertTestVariant(db);
    const noCost = await api.createReturn(
      owner.headers,
      direct([{ variantId: never.variantId, qtyMilli: 1000 }]),
    );
    expect(noCost.status).toBe(400);
    expect(noCost.body.error.details[0].path).toBe("lines.0.costPaisa");
  });

  it("defaults to the receipt line's batch and to what the supplier billed for it", async () => {
    const { owner, branch, supplier, location } = await scene();
    const response = await request(app)
      .put("/api/v1/settings/purchasing.inputVatRecoverable")
      .set(owner.headers)
      .send({ value: true });
    expect(response.status).toBe(200);
    const dated = await insertTestVariant(db, { trackExpiry: true, pricePaisa: 15_000 });
    // An older batch on the shelf, which first-expiry-first-out would take first.
    await openingStock(owner.headers, [
      {
        variantId: dated.variantId,
        qtyMilli: 10_000,
        unitCostPaisa: 9000,
        batchNo: "OLD",
        expiryDate: "2099-01-31",
      },
    ]);
    // 10 pc for ৳1,000.00 (VAT ৳100.00 inside) − discount ৳50.00 + delivery ৳30.00 = ৳980.00 owed.
    // Stock value 1,000 − 50 + 30 − 100 (VAT reclaimed) = ৳880.00; billed after the discount
    // ৳950.00, so ৳95.00 a piece is what the supplier was paid for each unit.
    const receipt = {
      id: newId(),
      supplierId: supplier.id,
      mushakNo: "6.3-0099",
      mushakBin: "000123456",
      discountPaisa: 5000,
      chargesPaisa: 3000,
      lines: [
        {
          variantId: dated.variantId,
          qtyMilli: 10_000,
          lineTotalPaisa: 100_000,
          vatPaisa: 10_000,
          batchNo: "NEW",
          expiryDate: "2099-06-30",
        },
      ],
    };
    await api.createReceipt(owner.headers, receipt);
    const posted = await api.postReceipt(owner.headers, receipt.id, true);
    expect(posted.status).toBe(200);
    expect(posted.body.data.lines[0].netValuePaisa).toBe(88_000);
    expect(await supplierBalance(supplier.id)).toBe(98_000);
    const newBatchId = posted.body.data.lines[0].batchId as string;

    const body = {
      id: newId(),
      supplierId: supplier.id,
      goodsReceiptId: receipt.id,
      reason: "damaged",
      lines: [{ variantId: dated.variantId, qtyMilli: 2000 }],
    };
    const created = await api.createReturn(owner.headers, body);
    expect(created.status).toBe(201);
    expect(created.body.data.lines[0]).toMatchObject({
      batch: { id: newBatchId, batchNo: "NEW", expiryDate: "2099-06-30" },
      costPaisa: 9500,
      lineTotalPaisa: 19_000,
    });
    expect((await api.postReturn(owner.headers, body.id)).status).toBe(200);
    const batches = await db
      .select()
      .from(stockBatches)
      .where(eq(stockBatches.variantId, dated.variantId));
    const levels = await db.execute<{ batch_id: string; qty: string }>(
      sql`select batch_id, sum(qty_milli)::text as qty from stock_movements
          where variant_id = ${dated.variantId} and location_id = ${location("FLOOR")}
          group by batch_id`,
    );
    const byBatch = Object.fromEntries(
      levels.rows.map((row) => [
        batches.find((batch) => batch.id === row.batch_id)?.batchNo,
        Number(row.qty),
      ]),
    );
    expect(byBatch).toEqual({ OLD: 10_000, NEW: 8000 });
    expect(await supplierBalance(supplier.id)).toBe(98_000 - 19_000);
    expect(await expectLevelsMatchMovements(dated.variantId)).toBe(18_000);
    expect((await costOf(dated.variantId, branch.id))?.onHandMilli).toBe(18_000);
  });

  it("only names posted receipts of the same supplier", async () => {
    const { owner, a, receipt, receiptLineId, returnBody, supplier } = await received();
    const other = await buildSupplier(db);
    const wrongSupplier = await api.createReturn(owner.headers, {
      ...returnBody([{ variantId: a.variantId, qtyMilli: 1000 }]),
      supplierId: other.id,
    });
    expect(wrongSupplier.status).toBe(400);
    expect(wrongSupplier.body.error.details[0].path).toBe("goodsReceiptId");
    const wrongLine = await api.createReturn(owner.headers, {
      ...returnBody([
        { variantId: a.variantId, goodsReceiptItemId: receiptLineId, qtyMilli: 1000 },
      ]),
      goodsReceiptId: null,
      supplierId: other.id,
    });
    expect(wrongLine.status).toBe(400);
    expect(wrongLine.body.error.details[0].path).toBe("lines.0.goodsReceiptItemId");

    const draftReceipt = { ...receipt, id: newId() };
    await api.createReceipt(owner.headers, draftReceipt);
    const unposted = await api.createReturn(owner.headers, {
      ...returnBody([{ variantId: a.variantId, qtyMilli: 1000 }]),
      goodsReceiptId: draftReceipt.id,
    });
    expect(unposted.status).toBe(400);
    const notOnReceipt = await insertTestVariant(db);
    const stranger = await api.createReturn(
      owner.headers,
      returnBody([{ variantId: notOnReceipt.variantId, qtyMilli: 1000, costPaisa: 100 }]),
    );
    expect(stranger.status).toBe(400);
    expect(stranger.body.error.details[0].path).toBe("lines.0.variantId");
    // A line may name its receipt line without the return naming the receipt.
    const byLine = await api.createReturn(owner.headers, {
      ...returnBody([
        { variantId: a.variantId, goodsReceiptItemId: receiptLineId, qtyMilli: 1000 },
      ]),
      goodsReceiptId: null,
    });
    expect(byLine.status).toBe(201);
    expect(byLine.body.data).toMatchObject({ goodsReceipt: null, totalPaisa: 9091 });
    expect(byLine.body.data.supplier.id).toBe(supplier.id);
  });
});

describe("purchase return access (docs/06-security.md §3)", () => {
  it("needs the purchase return permissions", async () => {
    const { branch, owner, a, returnBody } = await received();
    const body = returnBody([{ variantId: a.variantId, qtyMilli: 1000 }]);
    await api.createReturn(owner.headers, body);
    const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    expect((await request(app).get(URL).set(cashier.headers)).status).toBe(403);
    expect((await request(app).get(`${URL}/${body.id}`).set(cashier.headers)).status).toBe(403);
    expect((await api.createReturn(cashier.headers, { ...body, id: newId() })).status).toBe(403);
    expect((await api.postReturn(cashier.headers, body.id)).status).toBe(403);

    // The stock keeper enters returns; posting them is a separate permission.
    const keeper = await staff(branch.id, ["purchase_return.view", "purchase_return.create"]);
    const own = { ...body, id: newId() };
    expect((await api.createReturn(keeper.headers, own)).status).toBe(201);
    expect((await api.postReturn(keeper.headers, own.id)).status).toBe(403);
    expect((await request(app).get(URL)).status).toBe(401);
  });

  it("hides returns of other branches (404) and costs from callers without cost.view", async () => {
    const { branch, owner, a, returnBody } = await received();
    const body = returnBody([{ variantId: a.variantId, qtyMilli: 1000 }]);
    await api.createReturn(owner.headers, body);
    const elsewhere = await buildBranch(db);
    const outsider = await staff(elsewhere.id, [...PURCHASING_PERMISSIONS, "cost.view"]);
    expect((await request(app).get(`${URL}/${body.id}`).set(outsider.headers)).status).toBe(404);
    expect((await api.postReturn(outsider.headers, body.id)).status).toBe(404);
    expect(
      (await request(app).patch(`${URL}/${body.id}`).set(outsider.headers).send({ notes: "x" }))
        .status,
    ).toBe(404);
    expect((await request(app).delete(`${URL}/${body.id}`).set(outsider.headers)).status).toBe(404);
    expect((await request(app).get(URL).set(outsider.headers)).body.data).toEqual([]);
    expect(
      (await request(app).get(`${URL}?branchId=${branch.id}`).set(outsider.headers)).status,
    ).toBe(403);
    // A receipt of another branch cannot be returned against either.
    const foreign = await api.createReturn(outsider.headers, { ...body, id: newId() });
    expect(foreign.status).toBe(404);

    const keeper = await staff(branch.id, PURCHASING_PERMISSIONS);
    const listed = await request(app).get(`${URL}?status=draft`).set(keeper.headers);
    expect(listed.body.meta.total).toBe(1);
    const [seen] = listed.body.data;
    expect(seen).toMatchObject({ id: body.id, status: "draft" });
    expect(seen).not.toHaveProperty("totalPaisa");
    for (const field of ["costPaisa", "lineTotalPaisa", "stockCostPaisa"]) {
      expect(seen.lines[0]).not.toHaveProperty(field);
    }
    const priced = await request(app).get(`${URL}?sort=-businessDate`).set(owner.headers);
    expect(priced.body.data[0].totalPaisa).toBe(9091);
  });
});
