import { businessDateOf, priceCart, vatReturnDueDate, type PosCatalogDto } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { business, suppliers } from "../../db/schema";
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

function binary(req: request.Test) {
  return req.buffer(true).parse((res, callback) => {
    const chunks: Buffer[] = [];
    res.on("data", (chunk: Buffer) => chunks.push(chunk));
    res.on("end", () => callback(null, Buffer.concat(chunks)));
  });
}

interface Entry {
  type: string;
  qtyInMilli: number;
  qtyOutMilli: number;
  taxablePaisa: number | null;
  vatPaisa: number | null;
  partyBin: string | null;
}

describe("Mushak-6.2.1, 6.10 and the 9.1 return (VAT-09, VAT-11, VAT-12)", () => {
  it("builds the register, the large-invoice list and the return from the documents", async () => {
    const { owner, branch, supplier } = await scene();
    restore = owner.headers;
    await db.update(business).set({ vatRegistered: true });
    await setRecoverable(owner.headers, true);
    await db
      .update(suppliers)
      .set({ bin: "000222333", address: "Hat Road, Rangpur" })
      .where(eq(suppliers.id, supplier.id));
    const product = await buildProduct(db, { vatRateBp: 1500, variant: { pricePaisa: 23_000 } });

    // A ৳2,30,000 purchase (above the ৳2 lakh Mushak-6.10 line) and a small one.
    const receipt = async (variantId: string, qtyMilli: number, total: number, vat: number) => {
      const id = newId();
      const created = await api.createReceipt(owner.headers, {
        id,
        supplierId: supplier.id,
        supplierInvoiceNo: `INV-${id.slice(-8)}`,
        mushakNo: `6.3-${id.slice(-4)}`,
        mushakBin: "000222333",
        lines: [{ variantId, qtyMilli, lineTotalPaisa: total, vatPaisa: vat }],
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const posted = await api.postReceipt(owner.headers, id, true);
      expect(posted.status, JSON.stringify(posted.body)).toBe(200);
      return id;
    };
    const large = await receipt(product.variant.id, 100_000, 23_000_000, 3_000_000);
    const small = await insertTestVariant(db, { pricePaisa: 5_000 });
    await receipt(small.variantId, 1_000, 11_500, 1_500);

    // Ten go back to the supplier.
    const returnId = newId();
    const draft = await api.createReturn(owner.headers, {
      id: returnId,
      supplierId: supplier.id,
      goodsReceiptId: large,
      reason: "damaged",
      lines: [{ variantId: product.variant.id, qtyMilli: 10_000 }],
    });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    expect((await api.postReturn(owner.headers, returnId)).status).toBe(200);

    // One is sold at the counter (৳230, VAT ৳30).
    const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    const shift = await request(app)
      .post("/api/v1/shifts")
      .set(cashier.headers)
      .send({
        id: newId(),
        terminalId: (await buildTerminal(db, { branchId: branch.id })).id,
        openingFloatPaisa: 50_000,
      });
    expect(shift.status, JSON.stringify(shift.body)).toBe(201);
    const catalog: PosCatalogDto = (
      await request(app).get("/api/v1/pos/catalog").set(cashier.headers)
    ).body.data;
    const lines = [{ id: newId(), variantId: product.variant.id, qtyMilli: 1000 }];
    const payments = [{ method: "cash" as const, amountPaisa: 23_000 }];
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

    // VAT-09: the product's page of the combined register.
    const register = await request(app)
      .get("/api/v1/vat/register-6-2-1")
      .query({ branchId: branch.id, from: today, to: today, variantId: product.variant.id })
      .set(owner.headers);
    expect(register.status, JSON.stringify(register.body)).toBe(200);
    expect(register.body.meta.total).toBe(1);
    const [page] = register.body.data;
    expect(page.opening).toEqual({ qtyMilli: 0, valuePaisa: 0 });
    expect(
      page.entries.map((entry: Entry) => [
        entry.type,
        entry.qtyInMilli,
        entry.qtyOutMilli,
        entry.taxablePaisa,
        entry.vatPaisa,
      ]),
    ).toEqual([
      ["purchase", 100_000, 0, 20_000_000, 3_000_000],
      ["purchase_return", 0, 10_000, -2_000_000, -300_000],
      ["sale", 0, 1_000, 20_000, 3_000],
    ]);
    expect(page.entries[0].partyBin).toBe("000222333");
    expect(page.totals).toEqual({
      purchasedQtyMilli: 90_000,
      purchaseTaxablePaisa: 18_000_000,
      purchaseVatPaisa: 2_700_000,
      soldQtyMilli: 1_000,
      salesTaxablePaisa: 20_000,
      salesVatPaisa: 3_000,
    });
    // At cost: ৳2,000 a piece without VAT (the VAT was claimed).
    expect(page.closing).toEqual({ qtyMilli: 89_000, valuePaisa: 17_800_000 });
    const registerFile = await binary(
      request(app)
        .get("/api/v1/vat/register-6-2-1/export")
        .query({ branchId: branch.id, from: today, to: today, format: "xlsx" })
        .set(owner.headers),
    );
    expect(registerFile.status).toBe(200);
    expect((registerFile.body as Buffer).subarray(0, 2).toString()).toBe("PK");

    // VAT-11: only the large purchase is listed.
    const list = await request(app)
      .get("/api/v1/vat/mushak-6-10")
      .query({ month, branchId: branch.id })
      .set(owner.headers);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.data.thresholdPaisa).toBe(20_000_000);
    expect(list.body.data.purchases).toHaveLength(1);
    expect(list.body.data.purchases[0]).toMatchObject({
      documentId: large,
      partyName: supplier.name,
      partyAddress: "Hat Road, Rangpur",
      partyBin: "000222333",
      valuePaisa: 23_000_000,
      vatPaisa: 3_000_000,
    });
    expect(list.body.data.sales).toEqual([]);
    const pdf = await binary(
      request(app)
        .get("/api/v1/vat/mushak-6-10/export")
        .query({ month, branchId: branch.id, format: "pdf" })
        .set(owner.headers),
    );
    expect(pdf.status).toBe(200);
    expect((pdf.body as Buffer).subarray(0, 4).toString()).toBe("%PDF");

    // VAT-12: the return, for the whole business.
    const filed = await request(app)
      .get("/api/v1/vat/return-9-1")
      .query({ month })
      .set(owner.headers);
    expect(filed.status, JSON.stringify(filed.body)).toBe(200);
    const data = filed.body.data;
    expect(data).toMatchObject({
      fileVersion: "supershop.mushak-9.1/1",
      month,
      dueDate: vatReturnDueDate(month, 15),
    });
    expect(data.increasingAdjustments.debitNotesVatPaisa).toBeGreaterThanOrEqual(300_000);
    expect(data.netPayablePaisa).toBe(
      data.supplies.outputVatPaisa -
        data.purchases.inputVatPaisa +
        data.increasingAdjustments.totalPaisa -
        data.decreasingAdjustments.totalPaisa,
    );
    const json = await binary(
      request(app).get("/api/v1/vat/return-9-1/export").query({ month }).set(owner.headers),
    );
    expect(json.status).toBe(200);
    expect(json.headers["content-type"]).toContain("application/json");
    expect(JSON.parse((json.body as Buffer).toString()).fileVersion).toBe("supershop.mushak-9.1/1");
    const xlsx = await binary(
      request(app)
        .get("/api/v1/vat/return-9-1/export")
        .query({ month, format: "xlsx" })
        .set(owner.headers),
    );
    expect((xlsx.body as Buffer).subarray(0, 2).toString()).toBe("PK");

    // A user of one branch cannot file the business's return.
    const officer = await actor({ roles: ["vat_officer"], branchIds: [branch.id] }, branch.id);
    const partial = await request(app)
      .get("/api/v1/vat/return-9-1")
      .query({ month })
      .set(officer.headers);
    expect(partial.status).toBe(403);
  });
});
