import { businessDateOf, priceCart, type PosCatalogDto } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import {
  accounts,
  journalEntries,
  journalLines,
  purchaseReturns,
  suppliers,
  business,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildProduct, buildTerminal } from "../../test/builders";
import { insertTestVariant } from "../inventory/test-helpers";
import { actor, api, app, scene, type Headers } from "../purchasing/test-support";

const today = businessDateOf(new Date());
const month = today.slice(0, 7);

async function setRecoverable(headers: Headers, value: boolean) {
  const res = await request(app)
    .put("/api/v1/settings/purchasing.inputVatRecoverable")
    .set(headers)
    .send({ value });
  expect(res.status).toBe(200);
}

let restore: Headers | null = null;
afterAll(async () => {
  if (restore) await setRecoverable(restore, false);
  await db.update(business).set({ vatRegistered: false });
});

async function journalOf(sourceType: string, sourceId: string) {
  const [entry] = await db
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.sourceType, sourceType), eq(journalEntries.sourceId, sourceId)));
  if (!entry) return {};
  const rows = await db
    .select({
      key: accounts.systemKey,
      debit: journalLines.debitPaisa,
      credit: journalLines.creditPaisa,
    })
    .from(journalLines)
    .innerJoin(accounts, eq(accounts.id, journalLines.accountId))
    .where(eq(journalLines.journalEntryId, entry.id));
  return Object.fromEntries(rows.map((row) => [row.key, row.debit - row.credit]));
}

describe("VAT registers, summary and notes (VAT-03, VAT-04, VAT-05)", () => {
  it("builds both registers and the month's summary from the documents, and issues notes", async () => {
    const { owner, branch, supplier } = await scene();
    restore = owner.headers;
    await db.update(business).set({ vatRegistered: true });
    await setRecoverable(owner.headers, true);
    await db.update(suppliers).set({ bin: "000777888" }).where(eq(suppliers.id, supplier.id));

    // A purchase with a Mushak-6.3: ৳1,000 + ৳150 VAT, claimed.
    const item = await insertTestVariant(db, { pricePaisa: 20_000 });
    const receiptId = newId();
    await api.createReceipt(owner.headers, {
      id: receiptId,
      supplierId: supplier.id,
      supplierInvoiceNo: `INV-${receiptId.slice(-6)}`,
      mushakNo: "6.3-77",
      mushakBin: "000777888",
      lines: [
        { variantId: item.variantId, qtyMilli: 10_000, lineTotalPaisa: 115_000, vatPaisa: 15_000 },
      ],
    });
    const receipt = await api.postReceipt(owner.headers, receiptId, true);
    expect(receipt.status, JSON.stringify(receipt.body)).toBe(200);
    expect(receipt.body.data.vatClaimable).toBe(true);

    // Two pieces go back: ৳230 of which ৳30 is VAT, given back as input VAT.
    const returnId = newId();
    const draft = await api.createReturn(owner.headers, {
      id: returnId,
      supplierId: supplier.id,
      goodsReceiptId: receiptId,
      reason: "damaged",
      lines: [{ variantId: item.variantId, qtyMilli: 2000 }],
    });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    expect((await api.postReturn(owner.headers, returnId)).status).toBe(200);
    const [posted] = await db
      .select()
      .from(purchaseReturns)
      .where(eq(purchaseReturns.id, returnId));
    expect(posted).toMatchObject({ totalPaisa: 23_000, vatPaisa: 3_000 });
    expect(await journalOf("purchase_return", returnId)).toMatchObject({
      accounts_payable: 23_000,
      input_vat: -3_000,
    });

    // Sales: one bill with a 15 % item (৳230, VAT ৳30) and a 0 % item (৳50).
    const terminal = await buildTerminal(db, { branchId: branch.id });
    const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    for (const who of [cashier, owner]) {
      const shift = await request(app)
        .post("/api/v1/shifts")
        .set(who.headers)
        .send({
          id: newId(),
          terminalId: (await buildTerminal(db, { branchId: branch.id })).id,
          openingFloatPaisa: 50_000,
        });
      expect(shift.status, JSON.stringify(shift.body)).toBe(201);
    }
    void terminal;
    const vatable = await buildProduct(db, { vatRateBp: 1500, variant: { pricePaisa: 23_000 } });
    const zero = await buildProduct(db, { vatRateBp: 0, variant: { pricePaisa: 5_000 } });
    const opening = await request(app)
      .post("/api/v1/stock/opening")
      .set(owner.headers)
      .send({
        id: newId(),
        lines: [
          { variantId: vatable.variant.id, qtyMilli: 5_000, unitCostPaisa: 15_000 },
          { variantId: zero.variant.id, qtyMilli: 5_000, unitCostPaisa: 3_000 },
        ],
      });
    expect(opening.status).toBe(201);
    const catalog: PosCatalogDto = (
      await request(app).get("/api/v1/pos/catalog").set(cashier.headers)
    ).body.data;
    const lines = [
      { id: newId(), variantId: vatable.variant.id, qtyMilli: 1000 },
      { id: newId(), variantId: zero.variant.id, qtyMilli: 1000 },
    ];
    const payments = [{ method: "cash" as const, amountPaisa: 30_000 }];
    const priced = priceCart(
      { branchId: branch.id, channel: "pos", at: new Date().toISOString(), lines, payments },
      { items: catalog.items, promotions: catalog.promotions },
      catalog.rules,
    );
    const sold = await request(app)
      .post("/api/v1/sales")
      .set(cashier.headers)
      .send({ id: newId(), lines, payments, expectedTotalPaisa: priced.totals.totalPaisa });
    expect(sold.status, JSON.stringify(sold.body)).toBe(201);
    const vatLine = sold.body.data.lines.find(
      (line: { variant: { id: string } }) => line.variant.id === vatable.variant.id,
    );
    expect(vatLine.vatPaisa).toBe(3_000);
    const saleReturn = await request(app)
      .post(`/api/v1/sales/${sold.body.data.id}/returns`)
      .set(owner.headers)
      .send({
        id: newId(),
        lines: [{ saleItemId: vatLine.id, qtyMilli: 1000 }],
        reason: "Damaged pack",
      });
    expect(saleReturn.status, JSON.stringify(saleReturn.body)).toBe(201);

    const scope = { branchId: branch.id, from: today, to: today };
    const sales = await request(app)
      .get("/api/v1/vat/sales-register")
      .query(scope)
      .set(owner.headers);
    expect(sales.status, JSON.stringify(sales.body)).toBe(200);
    const rows = sales.body.data.map(
      (row: { kind: string; vatRateBp: number; taxablePaisa: number; vatPaisa: number }) => [
        row.kind,
        row.vatRateBp,
        row.taxablePaisa,
        row.vatPaisa,
      ],
    );
    expect(rows).toEqual(
      expect.arrayContaining([
        ["sale", 1500, 20_000, 3_000],
        ["sale", 0, 5_000, 0],
        ["return", 1500, -20_000, -3_000],
      ]),
    );
    expect(sales.body.meta.totals).toEqual({ taxablePaisa: 5_000, vatPaisa: 0, totalPaisa: 5_000 });

    const purchases = await request(app)
      .get("/api/v1/vat/purchase-register")
      .query(scope)
      .set(owner.headers);
    expect(
      purchases.body.data.map(
        (row: { kind: string; vatPaisa: number; vatClaimable: boolean; mushakNo: string }) => [
          row.kind,
          row.vatPaisa,
          row.vatClaimable,
          row.mushakNo,
        ],
      ),
    ).toEqual([
      ["receipt", 15_000, true, "6.3-77"],
      ["return", -3_000, true, "6.3-77"],
    ]);

    const summary = await request(app)
      .get("/api/v1/vat/summary")
      .query({ month, branchId: branch.id })
      .set(owner.headers);
    expect(summary.status, JSON.stringify(summary.body)).toBe(200);
    expect(summary.body.data.output).toMatchObject({
      sales: [{ vatRateBp: 1500, taxablePaisa: 20_000, vatPaisa: 3_000 }],
      returns: [{ vatRateBp: 1500, taxablePaisa: 20_000, vatPaisa: 3_000 }],
      zeroRatedSalesPaisa: 5_000,
      netOutputVatPaisa: 0,
    });
    expect(summary.body.data.input).toMatchObject({
      claimableTaxablePaisa: 100_000,
      claimableVatPaisa: 15_000,
      returnsVatPaisa: 3_000,
      netInputVatPaisa: 12_000,
    });
    expect(summary.body.data.netPayablePaisa).toBe(-12_000);

    // Notes: both returns are waiting for theirs.
    const waiting = await request(app)
      .get("/api/v1/vat/notes/candidates")
      .query({ sourceType: "purchase_return", branchId: branch.id })
      .set(owner.headers);
    expect(waiting.body.data.map((row: { sourceId: string }) => row.sourceId)).toEqual([returnId]);
    const debit = await request(app)
      .post("/api/v1/vat/notes")
      .set(owner.headers)
      .send({ id: newId(), sourceType: "purchase_return", sourceId: returnId });
    expect(debit.status, JSON.stringify(debit.body)).toBe(201);
    expect(debit.body.data).toMatchObject({
      kind: "debit",
      partyBin: "000777888",
      originalDocumentNo: "6.3-77",
      lines: [{ vatRateBp: 1500, taxablePaisa: 20_000, vatPaisa: 3_000 }],
      totalPaisa: 23_000,
    });
    expect(debit.body.data.number).toMatch(/DN/);
    const credit = await request(app)
      .post("/api/v1/vat/notes")
      .set(owner.headers)
      .send({ id: newId(), sourceType: "sale_return", sourceId: saleReturn.body.data.id });
    expect(credit.status, JSON.stringify(credit.body)).toBe(201);
    expect(credit.body.data).toMatchObject({
      kind: "credit",
      originalDocumentNo: sold.body.data.invoiceNo,
      vatPaisa: 3_000,
      reason: "Damaged pack",
    });
    const twice = await request(app)
      .post("/api/v1/vat/notes")
      .set(owner.headers)
      .send({ id: newId(), sourceType: "sale_return", sourceId: saleReturn.body.data.id });
    expect(twice.body.error.details.rule).toBe("VAT_NOTE_INVALID");
    const notes = await request(app)
      .get("/api/v1/vat/notes")
      .query({ branchId: branch.id })
      .set(owner.headers);
    expect(notes.body.meta.total).toBe(2);
    const after = (
      await request(app)
        .get("/api/v1/vat/summary")
        .query({ month, branchId: branch.id })
        .set(owner.headers)
    ).body.data;
    expect(after.notes).toEqual({ creditNotes: 1, debitNotes: 1 });

    // The register as a file; negative cells are escaped like every cell starting with "-"
    // (docs/06 §4).
    const file = await request(app)
      .get("/api/v1/vat/sales-register/export")
      .query(scope)
      .set(owner.headers)
      .buffer(true)
      .parse((res, callback) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => callback(null, Buffer.concat(chunks)));
      });
    expect(file.status).toBe(200);
    const text = (file.body as Buffer).toString("utf8");
    expect(text).toContain("Taxable value");
    expect(text).toContain(",'-200.00,'-30.00,'-230.00");

    const viewer = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    expect(
      (await request(app).get("/api/v1/vat/summary").query({ month }).set(viewer.headers)).status,
    ).toBe(403);
  });
});

describe("note recipient details (VAT-14)", () => {
  it("needs the recipient's name, address and BIN on a note above the threshold", async () => {
    const { owner, supplier } = await scene();
    await db
      .update(suppliers)
      .set({ bin: "000555666", address: null })
      .where(eq(suppliers.id, supplier.id));
    const item = await insertTestVariant(db, { pricePaisa: 20_000 });
    const receiptId = newId();
    // ৳100,000 + ৳15,000 VAT; all of it goes back: the note's VAT is ৳15,000 (above ৳5,000).
    await api.createReceipt(owner.headers, {
      id: receiptId,
      supplierId: supplier.id,
      supplierInvoiceNo: `INV-${receiptId.slice(-6)}`,
      lines: [
        {
          variantId: item.variantId,
          qtyMilli: 100_000,
          lineTotalPaisa: 11_500_000,
          vatPaisa: 1_500_000,
        },
      ],
    });
    expect((await api.postReceipt(owner.headers, receiptId, true)).status).toBe(200);
    const returnId = newId();
    const draft = await api.createReturn(owner.headers, {
      id: returnId,
      supplierId: supplier.id,
      goodsReceiptId: receiptId,
      reason: "damaged",
      lines: [{ variantId: item.variantId, qtyMilli: 100_000 }],
    });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    expect((await api.postReturn(owner.headers, returnId)).status).toBe(200);

    const id = newId();
    const missing = await request(app)
      .post("/api/v1/vat/notes")
      .set(owner.headers)
      .send({ id, sourceType: "purchase_return", sourceId: returnId });
    expect(missing.status).toBe(422);
    expect(missing.body.error.details).toMatchObject({
      rule: "VAT_NOTE_RECIPIENT_REQUIRED",
      missing: ["partyAddress"],
      thresholdPaisa: 500_000,
    });
    const badBin = await request(app)
      .post("/api/v1/vat/notes")
      .set(owner.headers)
      .send({ id, sourceType: "purchase_return", sourceId: returnId, partyBin: "12" });
    expect(badBin.status).toBe(400);

    const issued = await request(app).post("/api/v1/vat/notes").set(owner.headers).send({
      id,
      sourceType: "purchase_return",
      sourceId: returnId,
      partyAddress: "12 Station Road, Gaibandha",
    });
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    expect(issued.body.data).toMatchObject({
      kind: "debit",
      vatPaisa: 1_500_000,
      partyName: supplier.name,
      partyBin: "000555666",
      partyAddress: "12 Station Road, Gaibandha",
    });
  });
});
