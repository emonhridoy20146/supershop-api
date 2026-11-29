import { and, eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import {
  auditLog,
  files,
  goodsReceiptItems,
  goodsReceipts,
  products,
  stockBatches,
  stockMovements,
  supplierLedger,
  supplierProducts,
  suppliers,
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
  type Headers,
} from "./test-support";

const URL = "/api/v1/goods-receipts";

/**
 * The bill used by the costing tests:
 *
 *   A  20 pc + 2 pc free   line total ৳2,100.00 (VAT ৳100.00 inside)
 *   B  5 kg                line total ৳  500.00 (VAT ৳ 50.00 inside)
 *   subtotal ৳2,600.00 − discount ৳130.01 + charges ৳26.00 = ৳2,495.99
 *
 * Discount 13,001 paisa by value 210,000 : 50,000 → 10,500.81 / 2,500.19 → 10,501 + 2,500.
 * Charges   2,600 paisa by value                  →  2,100 + 500.
 */
async function bill() {
  const base = await scene();
  const a = await insertTestVariant(db, { pricePaisa: 15_000 });
  const b = await insertTestVariant(db, { pricePaisa: 15_000, saleType: "weight" });
  // 10 pieces of A on hand at ৳100.00.
  const opening = await openingStock(base.owner.headers, [
    { variantId: a.variantId, qtyMilli: 10_000, unitCostPaisa: 10_000 },
  ]);
  expect(opening.status).toBe(201);
  const body = {
    id: newId(),
    supplierId: base.supplier.id,
    supplierInvoiceNo: "INV-7781",
    supplierInvoiceDate: "2026-11-20",
    discountPaisa: 13_001,
    chargesPaisa: 2600,
    lines: [
      {
        variantId: a.variantId,
        qtyMilli: 20_000,
        freeQtyMilli: 2000,
        lineTotalPaisa: 210_000,
        vatPaisa: 10_000,
      },
      { variantId: b.variantId, qtyMilli: 5000, costPaisa: 10_000, vatPaisa: 5000 },
    ],
  };
  return { ...base, a, b, body };
}

async function setInputVatRecoverable(headers: Headers, value: boolean) {
  const response = await request(app)
    .put("/api/v1/settings/purchasing.inputVatRecoverable")
    .set(headers)
    .send({ value });
  expect(response.status).toBe(200);
}

function movementsOf(refId: string) {
  return db.select().from(stockMovements).where(eq(stockMovements.refId, refId));
}

function ledgerOf(refId: string) {
  return db.select().from(supplierLedger).where(eq(supplierLedger.refId, refId));
}

async function auditActions(entityId: string): Promise<string[]> {
  const rows = await db.select().from(auditLog).where(eq(auditLog.entityId, entityId));
  return rows.sort((x, y) => x.seq - y.seq).map((row) => row.action);
}

describe("goods receipt drafts (PUR-05, PUR-08)", () => {
  it("creates a draft once per id with header amounts equal to its lines", async () => {
    const { owner, branch, supplier, location, body } = await bill();
    const created = await api.createReceipt(owner.headers, body);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      id: body.id,
      number: null,
      status: "draft",
      branch: { id: branch.id },
      supplier: { id: supplier.id },
      purchaseOrder: null,
      supplierInvoiceNo: "INV-7781",
      location: { id: location("FLOOR"), code: "FLOOR" },
      lineCount: 2,
      subtotalPaisa: 260_000,
      discountPaisa: 13_001,
      chargesPaisa: 2600,
      vatPaisa: 15_000,
      totalPaisa: 249_599,
      warnings: [],
      attachments: [],
      postedAt: null,
    });
    expect(
      created.body.data.lines.map((line: Record<string, unknown>) => [
        line.qtyMilli,
        line.freeQtyMilli,
        line.costPaisa,
        line.lineTotalPaisa,
        line.vatPaisa,
        line.netValuePaisa,
      ]),
    ).toEqual([
      [20_000, 2000, 10_500, 210_000, 10_000, null],
      [5000, 0, 10_000, 50_000, 5000, null],
    ]);
    const again = await api.createReceipt(owner.headers, { ...body, discountPaisa: 0 });
    expect(again.status).toBe(200);
    expect(again.body.data.totalPaisa).toBe(249_599);
    expect(await db.select().from(goodsReceipts).where(eq(goodsReceipts.id, body.id))).toHaveLength(
      1,
    );
    // A draft touches neither stock nor the supplier's account.
    expect(await movementsOf(body.id)).toEqual([]);
    expect(await supplierBalance(supplier.id)).toBe(0);
  });

  it("edits and deletes drafts; refuses amounts that do not add up", async () => {
    const { owner, a, location, body } = await bill();
    await api.createReceipt(owner.headers, body);
    const patch = (changes: object) =>
      request(app).patch(`${URL}/${body.id}`).set(owner.headers).send(changes);

    const edited = await patch({ discountPaisa: 0, locationId: location("BACK") });
    expect(edited.body.data).toMatchObject({
      discountPaisa: 0,
      totalPaisa: 262_600,
      location: { code: "BACK" },
    });
    const relined = await patch({
      lines: [{ variantId: a.variantId, qtyMilli: 3000, costPaisa: 9000 }],
    });
    expect(relined.body.data).toMatchObject({
      lineCount: 1,
      subtotalPaisa: 27_000,
      vatPaisa: 0,
      totalPaisa: 29_600,
    });

    const tooMuchDiscount = await patch({ discountPaisa: 27_001 });
    expect(tooMuchDiscount.status).toBe(400);
    expect(tooMuchDiscount.body.error.details[0].path).toBe("discountPaisa");
    const tooMuchVat = await patch({
      lines: [{ variantId: a.variantId, qtyMilli: 1000, costPaisa: 100, vatPaisa: 101 }],
    });
    expect(tooMuchVat.status).toBe(400);
    expect(tooMuchVat.body.error.details[0].path).toBe("lines.0.vatPaisa");
    const future = await patch({ businessDate: "2999-01-01" });
    expect(future.status).toBe(400);
    const orderLine = await patch({
      lines: [
        { variantId: a.variantId, qtyMilli: 1000, costPaisa: 100, purchaseOrderItemId: newId() },
      ],
    });
    expect(orderLine.status).toBe(400);
    // Refused edits change nothing.
    expect((await api.getReceipt(owner.headers, body.id)).body.data.totalPaisa).toBe(29_600);

    expect((await request(app).delete(`${URL}/${body.id}`).set(owner.headers)).status).toBe(204);
    expect((await api.getReceipt(owner.headers, body.id)).status).toBe(404);
    expect(
      await db
        .select()
        .from(goodsReceiptItems)
        .where(eq(goodsReceiptItems.goodsReceiptId, body.id)),
    ).toEqual([]);
    expect(await auditActions(body.id)).toEqual([
      "goods_receipt.created",
      "goods_receipt.updated",
      "goods_receipt.updated",
      "goods_receipt.deleted",
    ]);
  });
});

describe("goods receipt posting (PUR-05, PUR-06, D-043)", () => {
  it("posts discount, charges, free units and VAT into stock cost to the paisa", async () => {
    const { owner, branch, supplier, a, b, body } = await bill();
    await api.createReceipt(owner.headers, body);
    const posted = await api.postReceipt(owner.headers, body.id);
    expect(posted.status).toBe(200);
    expect(posted.body.data).toMatchObject({
      status: "posted",
      totalPaisa: 249_599,
      postedBy: { id: owner.user.id },
      warnings: [],
    });
    expect(posted.body.data.number).toMatch(new RegExp(`^GRN-${branch.code}-\\d{4}-000001$`));

    // A: 210,000 − 10,501 + 2,100 = 201,599 over 22 pc.  B: 50,000 − 2,500 + 500 = 48,000 over 5 kg.
    const lines = posted.body.data.lines;
    expect(lines.map((line: { netValuePaisa: number }) => line.netValuePaisa)).toEqual([
      201_599, 48_000,
    ]);
    // Input VAT stays in cost: the lines carry the whole bill.
    expect(201_599 + 48_000).toBe(posted.body.data.totalPaisa);

    // A: (10 × 10,000 + 201,599) ÷ 32 = 9,424.97 → 9,425; this receipt alone 201,599 ÷ 22 = 9,163.59 → 9,164.
    expect(await costOf(a.variantId, branch.id)).toMatchObject({
      onHandMilli: 32_000,
      avgCostPaisa: 9425,
      lastCostPaisa: 9164,
    });
    // B: 48,000 ÷ 5 = 9,600.
    expect(await costOf(b.variantId, branch.id)).toMatchObject({
      onHandMilli: 5000,
      avgCostPaisa: 9600,
      lastCostPaisa: 9600,
    });
    const movements = await movementsOf(body.id);
    expect(
      movements
        .map((row) => [row.variantId, row.type, row.qtyMilli, row.unitCostPaisa, row.refType])
        .sort(),
    ).toEqual(
      [
        [a.variantId, "purchase", 22_000, 9164, "goods_receipt"],
        [b.variantId, "purchase", 5000, 9600, "goods_receipt"],
      ].sort(),
    );
    expect(await expectLevelsMatchMovements(a.variantId)).toBe(32_000);
    expect(await expectLevelsMatchMovements(b.variantId)).toBe(5000);

    // The supplier is owed the bill total, once.
    expect(await supplierBalance(supplier.id)).toBe(249_599);
    expect(await ledgerOf(body.id)).toMatchObject([
      {
        type: "purchase",
        refType: "goods_receipt",
        creditPaisa: 249_599,
        debitPaisa: 0,
        balanceAfterPaisa: 249_599,
        branchId: branch.id,
      },
    ]);
    // The supplier's last cost is the bill's unit cost (210,000 ÷ 20).
    const listed = await db
      .select()
      .from(supplierProducts)
      .where(eq(supplierProducts.supplierId, supplier.id));
    expect(Object.fromEntries(listed.map((row) => [row.variantId, row.lastCostPaisa]))).toEqual({
      [a.variantId]: 10_500,
      [b.variantId]: 10_000,
    });
    expect(await auditActions(body.id)).toEqual(["goods_receipt.created", "goods_receipt.posted"]);

    // Posting again changes nothing.
    const again = await api.postReceipt(owner.headers, body.id);
    expect(again.status).toBe(200);
    expect(again.body.data.number).toBe(posted.body.data.number);
    expect(await movementsOf(body.id)).toHaveLength(2);
    expect(await ledgerOf(body.id)).toHaveLength(1);
    expect(await supplierBalance(supplier.id)).toBe(249_599);
    expect((await costOf(a.variantId, branch.id))?.onHandMilli).toBe(32_000);

    // Posted documents are immutable.
    const edit = await request(app)
      .patch(`${URL}/${body.id}`)
      .set(owner.headers)
      .send({ notes: "changed" });
    expect(edit.status).toBe(422);
    expect(edit.body.error.details.rule).toBe("DOCUMENT_POSTED");
    const remove = await request(app).delete(`${URL}/${body.id}`).set(owner.headers);
    expect(remove.status).toBe(422);
    expect(remove.body.error.details.rule).toBe("DOCUMENT_POSTED");
    expect((await api.getReceipt(owner.headers, body.id)).body.data.status).toBe("posted");
  });

  it("keeps reclaimed input VAT out of stock cost when purchasing.inputVatRecoverable is on", async () => {
    const { owner, branch, supplier, a, b, body: plain } = await bill();
    // Input VAT is reclaimed only with the supplier's Mushak-6.3 and BIN (PUR-11).
    const body = { ...plain, mushakNo: "6.3-0042", mushakBin: "000123456" };
    await setInputVatRecoverable(owner.headers, true);
    try {
      const draft = await api.createReceipt(owner.headers, body);
      // Without the VAT the new cost of A (8,709) is 12.9% under its average: a warning to confirm.
      expect(draft.body.data.warnings).toMatchObject([
        {
          lineNo: 1,
          kind: "cost_change",
          oldCostPaisa: 10_000,
          newCostPaisa: 8709,
          changeBp: -1291,
        },
      ]);
      const posted = await api.postReceipt(owner.headers, body.id, true);
      expect(posted.status).toBe(200);
      // A: 201,599 − 10,000 VAT = 191,599.  B: 48,000 − 5,000 VAT = 43,000.
      expect(
        posted.body.data.lines.map((line: { netValuePaisa: number }) => line.netValuePaisa),
      ).toEqual([191_599, 43_000]);
      expect(191_599 + 43_000).toBe(249_599 - 15_000);
      // A: (100,000 + 191,599) ÷ 32 = 9,112.47 → 9,112; 191,599 ÷ 22 = 8,709.05 → 8,709.
      expect(await costOf(a.variantId, branch.id)).toMatchObject({
        onHandMilli: 32_000,
        avgCostPaisa: 9112,
        lastCostPaisa: 8709,
      });
      // B: 43,000 ÷ 5 = 8,600.
      expect(await costOf(b.variantId, branch.id)).toMatchObject({
        avgCostPaisa: 8600,
        lastCostPaisa: 8600,
      });
      // The supplier is still owed the whole bill, VAT included.
      expect(posted.body.data).toMatchObject({ totalPaisa: 249_599, vatPaisa: 15_000 });
      expect(await supplierBalance(supplier.id)).toBe(249_599);
      await expectLevelsMatchMovements(a.variantId);
      await expectLevelsMatchMovements(b.variantId);
    } finally {
      await setInputVatRecoverable(owner.headers, false);
    }
  });

  it("posts all or nothing: a receipt that fails leaves no stock, ledger, number or audit row", async () => {
    const { owner, approver, branch, supplier, a } = await bill();
    const order = {
      id: newId(),
      supplierId: supplier.id,
      lines: [{ variantId: a.variantId, qtyMilli: 10_000, costPaisa: 10_000 }],
    };
    await api.createOrder(owner.headers, order);
    await api.approveOrder(approver.headers, order.id);
    const receipt = () => ({
      id: newId(),
      supplierId: supplier.id,
      purchaseOrderId: order.id,
      lines: [{ variantId: a.variantId, qtyMilli: 10_000, costPaisa: 10_000 }],
    });
    const first = receipt();
    const second = receipt();
    await api.createReceipt(owner.headers, first);
    await api.createReceipt(owner.headers, second);
    expect((await api.postReceipt(owner.headers, first.id)).body.data.number).toMatch(/-000001$/);
    const before = await costOf(a.variantId, branch.id);
    expect(before).toMatchObject({ onHandMilli: 20_000, avgCostPaisa: 10_000 });

    // The second receipt writes its stock first and then fails on the order: everything rolls back.
    const failed = await api.postReceipt(owner.headers, second.id);
    expect(failed.status).toBe(422);
    expect(failed.body.error.details.rule).toBe("PO_NOT_OPEN");
    expect(await movementsOf(second.id)).toEqual([]);
    expect(await ledgerOf(second.id)).toEqual([]);
    expect(await auditActions(second.id)).toEqual(["goods_receipt.created"]);
    expect(await costOf(a.variantId, branch.id)).toEqual(before);
    expect(await supplierBalance(supplier.id)).toBe(100_000);
    expect(await expectLevelsMatchMovements(a.variantId)).toBe(20_000);
    const [row] = await db.select().from(goodsReceipts).where(eq(goodsReceipts.id, second.id));
    expect(row).toMatchObject({ status: "draft", number: null, postedAt: null });
    const [line] = await db
      .select()
      .from(goodsReceiptItems)
      .where(eq(goodsReceiptItems.goodsReceiptId, second.id));
    expect(line).toMatchObject({ netValuePaisa: null, batchId: null });

    // No number was consumed: the next receipt posted in the branch is number 2.
    const direct = { ...receipt(), purchaseOrderId: null };
    await api.createReceipt(owner.headers, direct);
    expect((await api.postReceipt(owner.headers, direct.id)).body.data.number).toMatch(/-000002$/);
  });

  it("needs an expiry date for expiry-tracked products and creates the batch with its MRP", async () => {
    const { owner, branch, supplier } = await bill();
    const dated = await insertTestVariant(db, { trackExpiry: true, pricePaisa: 15_000 });
    const plain = await insertTestVariant(db, { pricePaisa: 15_000 });
    const body = {
      id: newId(),
      supplierId: supplier.id,
      lines: [
        { variantId: plain.variantId, qtyMilli: 4000, costPaisa: 5000 },
        { variantId: dated.variantId, qtyMilli: 6000, costPaisa: 8000 },
      ],
    };
    expect((await api.createReceipt(owner.headers, body)).status).toBe(201);
    const refused = await api.postReceipt(owner.headers, body.id);
    expect(refused.status).toBe(422);
    expect(refused.body.error.details).toMatchObject({ rule: "EXPIRY_REQUIRED", line: 2 });
    expect(await movementsOf(body.id)).toEqual([]);
    expect(await supplierBalance(supplier.id)).toBe(0);

    const fixed = await request(app)
      .patch(`${URL}/${body.id}`)
      .set(owner.headers)
      .send({
        lines: [
          body.lines[0],
          {
            ...body.lines[1],
            batchNo: "B-2291",
            expiryDate: "2027-06-30",
            manufactureDate: "2026-06-30",
            mrpPaisa: 16_000,
          },
        ],
      });
    expect(fixed.status).toBe(200);
    const posted = await api.postReceipt(owner.headers, body.id);
    expect(posted.status).toBe(200);
    const [plainLine, datedLine] = posted.body.data.lines;
    expect(plainLine.batchId).toBeNull();
    expect(datedLine).toMatchObject({ batchNo: "B-2291", expiryDate: "2027-06-30" });
    const [batch] = await db
      .select()
      .from(stockBatches)
      .where(eq(stockBatches.id, datedLine.batchId));
    expect(batch).toMatchObject({
      variantId: dated.variantId,
      branchId: branch.id,
      batchNo: "B-2291",
      expiryDate: "2027-06-30",
      manufactureDate: "2026-06-30",
      mrpPaisa: 16_000,
      costPaisa: 8000,
      sourceType: "goods_receipt",
      sourceId: body.id,
    });
    await expectLevelsMatchMovements(dated.variantId);
    await expectLevelsMatchMovements(plain.variantId);
  });
});

describe("goods receipt warnings (PUR-06, CAT-18)", () => {
  it("blocks posting until cost and price warnings are acknowledged, and hides amounts without cost.view", async () => {
    const { owner, branch, supplier } = await scene();
    const item = await insertTestVariant(db, { pricePaisa: 9000 });
    await openingStock(owner.headers, [
      { variantId: item.variantId, qtyMilli: 10_000, unitCostPaisa: 5000 },
    ]);
    // New cost ৳95.00: +90% on the average of ৳50.00, above the price of ৳90.00, and the price is
    // above the MRP of ৳85.00 printed on this batch.
    const body = {
      id: newId(),
      supplierId: supplier.id,
      lines: [{ variantId: item.variantId, qtyMilli: 10_000, costPaisa: 9500, mrpPaisa: 8500 }],
    };
    const created = await api.createReceipt(owner.headers, body);
    const expected = [
      {
        lineNo: 1,
        variantId: item.variantId,
        kind: "cost_change",
        oldCostPaisa: 5000,
        newCostPaisa: 9500,
        changeBp: 9000,
      },
      { lineNo: 1, kind: "price_below_cost", newCostPaisa: 9500, pricePaisa: 9000 },
      { lineNo: 1, kind: "price_above_batch_mrp", pricePaisa: 9000, mrpPaisa: 8500 },
    ];
    expect(created.body.data.warnings).toMatchObject(expected);

    // A receiver without cost.view sees that there are warnings, never the amounts.
    const receiver = await staff(branch.id, PURCHASING_PERMISSIONS);
    const seen = await api.getReceipt(receiver.headers, body.id);
    expect(seen.body.data.warnings.map((warning: { kind: string }) => warning.kind)).toEqual([
      "cost_change",
      "price_below_cost",
      "price_above_batch_mrp",
    ]);
    for (const warning of seen.body.data.warnings) {
      expect(Object.keys(warning).sort()).toEqual(["kind", "lineNo", "message", "variantId"]);
    }
    const blockedReceiver = await api.postReceipt(receiver.headers, body.id);
    expect(blockedReceiver.status).toBe(422);
    expect(blockedReceiver.body.error.details.rule).toBe("COST_WARNINGS_UNACKNOWLEDGED");
    expect(JSON.stringify(blockedReceiver.body)).not.toMatch(/Paisa|changeBp/);

    const blocked = await api.postReceipt(owner.headers, body.id);
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.details).toMatchObject({
      rule: "COST_WARNINGS_UNACKNOWLEDGED",
      warnings: expected,
    });
    expect(await movementsOf(body.id)).toEqual([]);
    expect(await supplierBalance(supplier.id)).toBe(0);
    expect((await api.getReceipt(owner.headers, body.id)).body.data.status).toBe("draft");

    const posted = await api.postReceipt(owner.headers, body.id, true);
    expect(posted.status).toBe(200);
    expect(posted.body.data).toMatchObject({ status: "posted", warnings: [] });
    // (10 × 5,000 + 10 × 9,500) ÷ 20 = 7,250.
    expect(await costOf(item.variantId, branch.id)).toMatchObject({
      avgCostPaisa: 7250,
      lastCostPaisa: 9500,
    });
  });

  it("stays quiet within the limit and uses the branch price when there is one", async () => {
    const { owner, supplier } = await scene();
    const item = await insertTestVariant(db, { pricePaisa: 9000 });
    await openingStock(owner.headers, [
      { variantId: item.variantId, qtyMilli: 10_000, unitCostPaisa: 5000 },
    ]);
    // +10% exactly is not "more than" the default limit of 1,000 bp.
    const body = {
      id: newId(),
      supplierId: supplier.id,
      lines: [{ variantId: item.variantId, qtyMilli: 1000, costPaisa: 5500 }],
    };
    const created = await api.createReceipt(owner.headers, body);
    expect(created.body.data.warnings).toEqual([]);
    const lower = await request(app)
      .patch(`${URL}/${body.id}`)
      .set(owner.headers)
      .send({ lines: [{ variantId: item.variantId, qtyMilli: 1000, costPaisa: 4499 }] });
    expect(lower.body.data.warnings).toMatchObject([{ kind: "cost_change", changeBp: -1002 }]);
  });
});

describe("goods receipt access (docs/06-security.md §3)", () => {
  it("needs the goods receipt permissions", async () => {
    const { branch, owner, body } = await bill();
    await api.createReceipt(owner.headers, body);
    const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    expect((await request(app).get(URL).set(cashier.headers)).status).toBe(403);
    expect((await api.getReceipt(cashier.headers, body.id)).status).toBe(403);
    expect((await api.createReceipt(cashier.headers, { ...body, id: newId() })).status).toBe(403);
    expect((await api.postReceipt(cashier.headers, body.id)).status).toBe(403);

    // Entering a receipt and posting it are separate permissions.
    const clerk = await staff(branch.id, ["supplier.view", "grn.view", "grn.create"]);
    const own = { ...body, id: newId() };
    expect((await api.createReceipt(clerk.headers, own)).status).toBe(201);
    expect((await api.postReceipt(clerk.headers, own.id)).status).toBe(403);
    expect((await request(app).get(URL)).status).toBe(401);
  });

  it("hides receipts of other branches (404) and costs from callers without cost.view", async () => {
    const { branch, owner, body } = await bill();
    await api.createReceipt(owner.headers, body);
    const elsewhere = await buildBranch(db);
    const outsider = await staff(elsewhere.id, [...PURCHASING_PERMISSIONS, "cost.view"]);
    expect((await api.getReceipt(outsider.headers, body.id)).status).toBe(404);
    expect((await api.postReceipt(outsider.headers, body.id, true)).status).toBe(404);
    expect(
      (await request(app).patch(`${URL}/${body.id}`).set(outsider.headers).send({ notes: "x" }))
        .status,
    ).toBe(404);
    expect((await request(app).delete(`${URL}/${body.id}`).set(outsider.headers)).status).toBe(404);
    expect(
      (
        await request(app)
          .post(`${URL}/${body.id}/attachments`)
          .set(outsider.headers)
          .send({ fileId: newId() })
      ).status,
    ).toBe(404);
    expect((await request(app).get(URL).set(outsider.headers)).body.data).toEqual([]);
    expect(
      (await request(app).get(`${URL}?branchId=${branch.id}`).set(outsider.headers)).status,
    ).toBe(403);
    expect((await api.getReceipt(owner.headers, body.id)).body.data.status).toBe("draft");

    const receiver = await staff(branch.id, PURCHASING_PERMISSIONS);
    const seen = (await api.getReceipt(receiver.headers, body.id)).body.data;
    for (const field of [
      "totalPaisa",
      "subtotalPaisa",
      "discountPaisa",
      "chargesPaisa",
      "vatPaisa",
    ]) {
      expect(seen).not.toHaveProperty(field);
    }
    for (const field of ["costPaisa", "lineTotalPaisa", "vatPaisa", "netValuePaisa"]) {
      expect(seen.lines[0]).not.toHaveProperty(field);
    }
    expect(seen.lines[0]).toMatchObject({ qtyMilli: 20_000, freeQtyMilli: 2000 });
    const listed = await request(app)
      .get(`${URL}?status=draft&supplierId=${body.supplierId}&q=INV-7781`)
      .set(receiver.headers);
    expect(listed.body.meta.total).toBe(1);
    expect(listed.body.data[0]).toMatchObject({ id: body.id, supplierInvoiceNo: "INV-7781" });
    expect(listed.body.data[0]).not.toHaveProperty("totalPaisa");
    const priced = await request(app).get(`${URL}?sort=businessDate`).set(owner.headers);
    expect(priced.body.data.find((row: { id: string }) => row.id === body.id).totalPaisa).toBe(
      249_599,
    );
  });
});

describe("goods receipt attachments (PUR-09)", () => {
  const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "latin1");
  async function upload(headers: Headers, purpose = "document_attachment") {
    const response = await request(app)
      .post("/api/v1/files")
      .set(headers)
      .field("purpose", purpose)
      .attach("file", PDF, { filename: "challan.pdf", contentType: "application/pdf" });
    expect(response.status).toBe(201);
    return response.body.data.id as string;
  }
  const attach = (headers: Headers, id: string, fileId: string) =>
    request(app).post(`${URL}/${id}/attachments`).set(headers).send({ fileId });

  it("attaches uploaded challans, keeps them once posted, and frees them with a deleted draft", async () => {
    const { owner, branch, body } = await bill();
    await api.createReceipt(owner.headers, body);
    const fileId = await upload(owner.headers);
    const attached = await attach(owner.headers, body.id, fileId);
    expect(attached.status).toBe(200);
    expect(attached.body.data.attachments).toMatchObject([
      {
        id: fileId,
        url: `/api/v1/files/${fileId}/content`,
        name: "challan.pdf",
        mime: "application/pdf",
        size: PDF.length,
      },
    ]);
    // Attaching the same file again changes nothing; it cannot be used on a second document.
    expect((await attach(owner.headers, body.id, fileId)).body.data.attachments).toHaveLength(1);
    const other = { ...body, id: newId() };
    await api.createReceipt(owner.headers, other);
    const reused = await attach(owner.headers, other.id, fileId);
    expect(reused.status).toBe(400);
    expect((await attach(owner.headers, body.id, newId())).status).toBe(400);

    // Holders of grn.view may read the file; a draft's attachment can be removed again.
    const viewer = await staff(branch.id, ["grn.view"]);
    const download = await request(app).get(`/api/v1/files/${fileId}/content`).set(viewer.headers);
    expect(download.status).toBe(200);
    const second = await upload(owner.headers);
    await attach(owner.headers, body.id, second);
    const removed = await request(app)
      .delete(`${URL}/${body.id}/attachments/${second}`)
      .set(owner.headers);
    expect(removed.status).toBe(204);
    const [freed] = await db.select().from(files).where(eq(files.id, second));
    expect(freed).toMatchObject({ ownerType: null, ownerId: null });
    expect(
      (await request(app).delete(`${URL}/${body.id}/attachments/${second}`).set(owner.headers))
        .status,
    ).toBe(404);

    // Once posted: more papers may be added, none removed.
    expect((await api.postReceipt(owner.headers, body.id)).status).toBe(200);
    const late = await upload(owner.headers);
    expect((await attach(owner.headers, body.id, late)).body.data.attachments).toHaveLength(2);
    const keep = await request(app)
      .delete(`${URL}/${body.id}/attachments/${fileId}`)
      .set(owner.headers);
    expect(keep.status).toBe(422);
    expect(keep.body.error.details.rule).toBe("DOCUMENT_POSTED");
    expect(await auditActions(body.id)).toEqual([
      "goods_receipt.created",
      "goods_receipt.attachment_added",
      "goods_receipt.attachment_added",
      "goods_receipt.attachment_removed",
      "goods_receipt.posted",
      "goods_receipt.attachment_added",
    ]);

    // Deleting a draft frees its files for another document.
    const third = await upload(owner.headers);
    await attach(owner.headers, other.id, third);
    expect((await request(app).delete(`${URL}/${other.id}`).set(owner.headers)).status).toBe(204);
    const [released] = await db
      .select()
      .from(files)
      .where(and(eq(files.id, third)));
    expect(released).toMatchObject({ ownerType: null, ownerId: null });
  });
});

describe("goods receipt matching (PUR-08)", () => {
  it("never books the same supplier invoice twice", async () => {
    const { owner, supplier } = await scene();
    const item = await insertTestVariant(db, { pricePaisa: 15_000 });
    const receipt = (supplierId: string, supplierInvoiceNo: string | null) => ({
      id: newId(),
      supplierId,
      supplierInvoiceNo,
      lines: [{ variantId: item.variantId, qtyMilli: 1000, costPaisa: 10_000 }],
    });
    const first = receipt(supplier.id, "INV-7781");
    await api.createReceipt(owner.headers, first);
    expect((await api.postReceipt(owner.headers, first.id, true)).status).toBe(200);

    // A draft may carry the number (it may be the one that gets posted) …
    const again = receipt(supplier.id, " inv-7781 ");
    expect((await api.createReceipt(owner.headers, again)).status).toBe(201);
    // … but posting it would put the bill on the supplier's account a second time.
    const refused = await api.postReceipt(owner.headers, again.id, true);
    expect(refused.status).toBe(422);
    expect(refused.body.error.details).toMatchObject({
      rule: "DUPLICATE_SUPPLIER_INVOICE",
      supplierInvoiceNo: "inv-7781",
      goodsReceiptId: first.id,
    });
    expect(await movementsOf(again.id)).toEqual([]);
    expect(await ledgerOf(again.id)).toEqual([]);
    expect(await supplierBalance(supplier.id)).toBe(10_000);

    // The same number from another supplier, and receipts without a number, are fine.
    const other = await buildSupplier(db);
    const elsewhere = receipt(other.id, "INV-7781");
    await api.createReceipt(owner.headers, elsewhere);
    expect((await api.postReceipt(owner.headers, elsewhere.id, true)).status).toBe(200);
    for (const unnumbered of [receipt(supplier.id, null), receipt(supplier.id, null)]) {
      await api.createReceipt(owner.headers, unnumbered);
      expect((await api.postReceipt(owner.headers, unnumbered.id, true)).status).toBe(200);
    }

    // The database refuses a second posted receipt with the number even past the service.
    await expect(
      db
        .update(goodsReceipts)
        .set({ status: "posted", number: `X-${Date.now()}`, postedAt: new Date() })
        .where(eq(goodsReceipts.id, again.id)),
    ).rejects.toThrow();
  });

  it("warns when the bill's cost differs from the order or a product was not ordered", async () => {
    const { owner, approver, supplier } = await scene();
    const rice = await insertTestVariant(db, { pricePaisa: 15_000 });
    const oil = await insertTestVariant(db, { pricePaisa: 15_000 });
    const salt = await insertTestVariant(db, { pricePaisa: 15_000 });
    const order = {
      id: newId(),
      supplierId: supplier.id,
      lines: [
        { variantId: rice.variantId, qtyMilli: 10_000, costPaisa: 10_000 },
        // ৳1,000.00 for 3 pieces: 33,333 a piece on the order.
        { variantId: oil.variantId, qtyMilli: 3000, lineTotalPaisa: 100_000 },
      ],
    };
    expect((await api.createOrder(owner.headers, order)).status).toBe(201);
    expect((await api.approveOrder(approver.headers, order.id)).status).toBe(200);
    const body = {
      id: newId(),
      supplierId: supplier.id,
      purchaseOrderId: order.id,
      lines: [
        { variantId: rice.variantId, qtyMilli: 10_000, costPaisa: 10_500 },
        // 2 of the 3 for ৳666.67 is 33,334 a piece: rounding, not a price difference.
        { variantId: oil.variantId, qtyMilli: 2000, lineTotalPaisa: 66_667 },
        { variantId: salt.variantId, qtyMilli: 1000, costPaisa: 5000 },
      ],
    };
    const created = await api.createReceipt(owner.headers, body);
    expect(created.status).toBe(201);
    const matching = created.body.data.warnings.filter((warning: { kind: string }) =>
      ["po_cost_mismatch", "not_on_order"].includes(warning.kind),
    );
    expect(matching).toEqual([
      expect.objectContaining({
        lineNo: 1,
        variantId: rice.variantId,
        kind: "po_cost_mismatch",
        orderCostPaisa: 10_000,
        billCostPaisa: 10_500,
      }),
      expect.objectContaining({ lineNo: 3, variantId: salt.variantId, kind: "not_on_order" }),
    ]);

    // Without cost.view the warning is there, the amounts are not.
    const receiver = await staff(created.body.data.branch.id, PURCHASING_PERMISSIONS);
    const seen = await api.getReceipt(receiver.headers, body.id);
    const seenMismatch = seen.body.data.warnings.find(
      (warning: { kind: string }) => warning.kind === "po_cost_mismatch",
    );
    expect(Object.keys(seenMismatch).sort()).toEqual(["kind", "lineNo", "message", "variantId"]);

    const blocked = await api.postReceipt(owner.headers, body.id);
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.details.rule).toBe("COST_WARNINGS_UNACKNOWLEDGED");
    const posted = await api.postReceipt(owner.headers, body.id, true);
    expect(posted.status).toBe(200);
    expect(posted.body.data.warnings).toEqual([]);
    const actions = await db.select().from(auditLog).where(eq(auditLog.entityId, body.id));
    const postedRow = actions.find((row) => row.action === "goods_receipt.posted");
    expect(postedRow?.after).toMatchObject({
      acknowledgedWarnings: expect.arrayContaining([
        { lineNo: 1, kind: "po_cost_mismatch" },
        { lineNo: 3, kind: "not_on_order" },
      ]),
    });
  });
});

describe("banned packaging (CAT-20, CAT-22)", () => {
  it("is never ordered or received, even against an older order, but can go back", async () => {
    const { owner, approver, supplier, branch } = await scene();
    const bags = await insertTestVariant(db, { pricePaisa: 500 });
    const order = {
      id: newId(),
      supplierId: supplier.id,
      lines: [{ variantId: bags.variantId, qtyMilli: 10_000, costPaisa: 300 }],
    };
    expect((await api.createOrder(owner.headers, order)).status).toBe(201);
    expect((await api.approveOrder(approver.headers, order.id)).status).toBe(200);
    const draft = {
      id: newId(),
      supplierId: supplier.id,
      purchaseOrderId: order.id,
      lines: [{ variantId: bags.variantId, qtyMilli: 5000, costPaisa: 300 }],
    };
    expect((await api.createReceipt(owner.headers, draft)).status).toBe(201);
    await openingStock(owner.headers, [
      { variantId: bags.variantId, qtyMilli: 4000, unitCostPaisa: 300 },
    ]);

    await db
      .update(products)
      .set({ restrictedClass: "banned_packaging" })
      .where(eq(products.id, bags.productId));
    const blockedOrder = await api.createOrder(owner.headers, { ...order, id: newId() });
    expect(blockedOrder.status).toBe(422);
    expect(blockedOrder.body.error.details).toMatchObject({
      rule: "PRODUCT_RESTRICTED",
      restrictedClass: "banned_packaging",
      line: 1,
    });
    const blockedReceipt = await api.createReceipt(owner.headers, { ...draft, id: newId() });
    expect(blockedReceipt.body.error.details.rule).toBe("PRODUCT_RESTRICTED");
    // The draft made before the product was flagged cannot be posted either.
    const blockedPost = await api.postReceipt(owner.headers, draft.id, true);
    expect(blockedPost.body.error.details.rule).toBe("PRODUCT_RESTRICTED");
    expect(await movementsOf(draft.id)).toEqual([]);

    // Stock already on the shelf goes back to the supplier.
    const back = {
      id: newId(),
      supplierId: supplier.id,
      reason: "other",
      lines: [{ variantId: bags.variantId, qtyMilli: 4000 }],
    };
    expect((await api.createReturn(owner.headers, back)).status).toBe(201);
    expect((await api.postReturn(owner.headers, back.id)).status).toBe(200);
    expect((await costOf(bags.variantId, branch.id))?.onHandMilli).toBe(0);
  });
});

describe("the supplier's VAT invoice (PUR-11)", () => {
  it("records the Mushak-6.3, checks its VAT and BIN, and reclaims VAT only with both", async () => {
    const { owner, supplier } = await scene();
    await db.update(suppliers).set({ bin: "000777888" }).where(eq(suppliers.id, supplier.id));
    const item = await insertTestVariant(db, { pricePaisa: 15_000 });
    const response = await request(app)
      .put("/api/v1/settings/purchasing.inputVatRecoverable")
      .set(owner.headers)
      .send({ value: true });
    expect(response.status).toBe(200);
    try {
      const line = {
        variantId: item.variantId,
        qtyMilli: 10_000,
        lineTotalPaisa: 115_000,
        vatPaisa: 15_000,
      };
      // No Mushak-6.3: the VAT stays in the cost, and the draft says so.
      const without = { id: newId(), supplierId: supplier.id, lines: [line] };
      const draft = await api.createReceipt(owner.headers, without);
      expect(draft.body.data).toMatchObject({
        mushakNo: null,
        supplierBin: "000777888",
        supplierBinStatus: "valid",
        vatClaimable: false,
      });
      expect(draft.body.data.warnings.map((warning: { kind: string }) => warning.kind)).toContain(
        "vat_not_claimable",
      );
      const posted = await api.postReceipt(owner.headers, without.id, true);
      expect(posted.body.data.lines[0].netValuePaisa).toBe(115_000);

      // A Mushak-6.3 whose VAT and BIN disagree with the bill and the supplier record.
      const wrong = {
        id: newId(),
        supplierId: supplier.id,
        mushakNo: "6.3-1",
        mushakDate: "2026-11-28",
        mushakVatPaisa: 14_000,
        mushakBin: "000999999",
        lines: [line],
      };
      const flagged = await api.createReceipt(owner.headers, wrong);
      expect(flagged.body.data).toMatchObject({
        mushakVatPaisa: 14_000,
        supplierBinStatus: "mismatch",
        vatClaimable: false,
      });
      expect(
        flagged.body.data.warnings.filter((warning: { kind: string }) =>
          ["mushak_vat_mismatch", "bin_mismatch", "vat_not_claimable"].includes(warning.kind),
        ),
      ).toMatchObject([
        { kind: "mushak_vat_mismatch", mushakVatPaisa: 14_000, linesVatPaisa: 15_000 },
        { kind: "bin_mismatch" },
        { kind: "vat_not_claimable" },
      ]);
      const blocked = await api.postReceipt(owner.headers, wrong.id);
      expect(blocked.body.error.details.rule).toBe("COST_WARNINGS_UNACKNOWLEDGED");

      // Corrected: the VAT is reclaimed and kept out of the cost; the BIN is fixed on posting.
      const fixed = await request(app)
        .patch(`${URL}/${wrong.id}`)
        .set(owner.headers)
        .send({ mushakVatPaisa: 15_000, mushakBin: null });
      expect(fixed.body.data).toMatchObject({ supplierBinStatus: "valid", vatClaimable: true });
      const claimed = await api.postReceipt(owner.headers, wrong.id, true);
      expect(claimed.body.data).toMatchObject({
        status: "posted",
        mushakNo: "6.3-1",
        mushakDate: "2026-11-28",
        supplierBin: "000777888",
        supplierBinStatus: "valid",
        vatClaimable: true,
      });
      expect(claimed.body.data.lines[0].netValuePaisa).toBe(100_000);
      // What was booked does not move when the supplier record changes later.
      await db.update(suppliers).set({ bin: null }).where(eq(suppliers.id, supplier.id));
      const later = await api.getReceipt(owner.headers, wrong.id);
      expect(later.body.data).toMatchObject({ supplierBin: "000777888", vatClaimable: true });
      // Without cost.view the VAT amount is hidden like the other amounts.
      const receiver = await staff(claimed.body.data.branch.id, PURCHASING_PERMISSIONS);
      const seen = await api.getReceipt(receiver.headers, wrong.id);
      expect(seen.body.data).not.toHaveProperty("mushakVatPaisa");
      expect(seen.body.data.mushakNo).toBe("6.3-1");
    } finally {
      await request(app)
        .put("/api/v1/settings/purchasing.inputVatRecoverable")
        .set(owner.headers)
        .send({ value: false });
    }
  });
});
