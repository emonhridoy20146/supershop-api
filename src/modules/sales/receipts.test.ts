import { priceCart, type PosCatalogDto } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { devOutbox } from "../sms/provider";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, business, invoiceChainHeads, saleInvoices } from "../../db/schema";
import { newId } from "../../lib/ids";
import {
  buildBranch,
  buildBusiness,
  buildProduct,
  buildSetting,
  buildTerminal,
} from "../../test/builders";
import { actor, openStock } from "../inventory/doc-test-helpers";

const app = createApp();

async function sellOne(
  headers: Record<string, string>,
  variantId: string,
  tendered: number,
  extra: object = {},
) {
  const catalog: PosCatalogDto = (await request(app).get("/api/v1/pos/catalog").set(headers)).body
    .data;
  const lines = [{ id: newId(), variantId, qtyMilli: 1000 }];
  const payments = [
    { method: "card", amountPaisa: tendered, reference: "APPROVAL123456", ...extra },
  ];
  const priced = priceCart(
    {
      branchId: catalog.branchId,
      channel: "pos",
      at: new Date().toISOString(),
      lines,
      payments: payments as never,
    },
    { items: catalog.items, promotions: catalog.promotions },
    catalog.rules,
  );
  const res = await request(app)
    .post("/api/v1/sales")
    .set(headers)
    .send({ id: newId(), lines, payments, expectedTotalPaisa: priced.totals.totalPaisa });
  expect(res.status).toBe(201);
  return res.body.data;
}

describe("receipts (POS-08, VAT-02)", () => {
  it("prints the Mushak-6.3 fields for a VAT-registered business, marks reprints and opens by link", async () => {
    if ((await db.select().from(business).limit(1)).length === 0) await buildBusiness(db);
    const [before] = await db.select().from(business).limit(1);
    await db.update(business).set({ vatRegistered: true, bin: "123456789" });
    try {
      const branch = await buildBranch(db, { address: "Station Road, Sadar" });
      const terminal = await buildTerminal(db, { branchId: branch.id });
      const owner = await actor({ roles: ["owner"] }, branch.id);
      const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
      await request(app)
        .post("/api/v1/shifts")
        .set(cashier.headers)
        .send({ id: newId(), terminalId: terminal.id, openingFloatPaisa: 0 })
        .expect(201);
      const biscuits = await buildProduct(db, { vatRateBp: 1500, variant: { pricePaisa: 11_500 } });
      await openStock(app, owner.headers, [
        { variantId: biscuits.variant.id, qtyMilli: 5000, unitCostPaisa: 8000 },
      ]);
      // POS-34: the terminal's masked card (BIN and last 4) is kept and printed.
      const sale = await sellOne(cashier.headers, biscuits.variant.id, 11_500, {
        cardBin: "432199",
        cardLast4: "7788",
      });
      expect(sale.payments[0]).toMatchObject({ cardBin: "432199", cardLast4: "7788" });

      const receipt = await request(app)
        .get(`/api/v1/sales/${sale.id}/receipt`)
        .set(cashier.headers);
      expect(receipt.status).toBe(200);
      expect(receipt.body.data).toMatchObject({
        kind: "tax_invoice",
        mushak: { form: "Mushak-6.3", bin: "123456789" },
        invoiceNo: sale.invoiceNo,
        barcode: sale.invoiceNo,
        terminalCode: terminal.code,
        cashierName: expect.any(String),
        lines: [
          {
            lineNo: 1,
            qtyMilli: 1000,
            unitPricePaisa: 11_500,
            netPaisa: 11_500,
            vatRateBp: 1500,
            vatPaisa: 1500,
          },
        ],
        vatBreakdown: [{ vatRateBp: 1500, netPaisa: 11_500, vatPaisa: 1500 }],
        payments: [{ method: "card", amountPaisa: 11_500, reference: "…3456", cardLast4: "7788" }],
        duplicate: false,
        printCount: 0,
        status: "completed",
      });

      const reprint = await request(app)
        .post(`/api/v1/sales/${sale.id}/reprint`)
        .set(cashier.headers);
      expect(reprint.body.data).toMatchObject({ duplicate: true, printCount: 1 });
      const audits = await db.select().from(auditLog).where(eq(auditLog.entityId, sale.id));
      expect(audits.map((row) => row.action)).toContain("sale.reprinted");

      const link = await request(app)
        .post(`/api/v1/sales/${sale.id}/receipt-link`)
        .set(cashier.headers)
        .send({});
      expect(link.status).toBe(201);
      expect(link.body.data.path).toBe(`/r/${link.body.data.token}`);
      const opened = await request(app).get(`/api/v1/public/receipts/${link.body.data.token}`);
      expect(opened.status).toBe(200);
      expect(opened.body.data).toMatchObject({
        invoiceNo: sale.invoiceNo,
        cashierName: null,
        duplicate: false,
      });
      expect((await request(app).get(`/api/v1/public/receipts/${"x".repeat(43)}`)).status).toBe(
        404,
      );
      expect((await request(app).get("/api/v1/public/receipts/short")).status).toBe(404);

      // NTF-02: the link can go to the customer's phone by SMS.
      const texted = await request(app)
        .post(`/api/v1/sales/${sale.id}/receipt-link`)
        .set(cashier.headers)
        .send({ smsTo: "01712-345678" });
      expect(texted.status, JSON.stringify(texted.body)).toBe(201);
      expect(texted.body.data.sms).toMatchObject({ status: "sent" });
      const message = devOutbox().at(-1);
      expect(message?.to).toBe("01712345678");
      expect(message?.text).toContain(`/r/${texted.body.data.token}`);
      expect(message?.text).toContain(sale.invoiceNo);
    } finally {
      await db
        .update(business)
        .set({ vatRegistered: before?.vatRegistered ?? false, bin: before?.bin ?? null });
    }
  });
});

describe("buyer details on large tax invoices (POS-32)", () => {
  it("asks for the buyer above ৳25,000 and prints them in the Mushak-6.3 block", async () => {
    if ((await db.select().from(business).limit(1)).length === 0) await buildBusiness(db);
    const [before] = await db.select().from(business).limit(1);
    await db.update(business).set({ vatRegistered: true, bin: "123456789" });
    try {
      const branch = await buildBranch(db);
      const terminal = await buildTerminal(db, { branchId: branch.id });
      const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
      await request(app)
        .post("/api/v1/shifts")
        .set(cashier.headers)
        .send({ id: newId(), terminalId: terminal.id, openingFloatPaisa: 0 })
        .expect(201);
      const fridge = await buildProduct(db, { variant: { pricePaisa: 3_000_000 } });
      const catalog: PosCatalogDto = (
        await request(app).get("/api/v1/pos/catalog").set(cashier.headers)
      ).body.data;
      const lines = [{ id: newId(), variantId: fridge.variant.id, qtyMilli: 1000 }];
      const payments = [{ method: "card", amountPaisa: 3_000_000, reference: "APPROVAL998877" }];
      const priced = priceCart(
        {
          branchId: catalog.branchId,
          channel: "pos",
          at: new Date().toISOString(),
          lines,
          payments: payments as never,
        },
        { items: catalog.items, promotions: catalog.promotions },
        catalog.rules,
      );
      const sell = (extra: object) =>
        request(app)
          .post("/api/v1/sales")
          .set(cashier.headers)
          .send({
            id: newId(),
            lines,
            payments,
            expectedTotalPaisa: priced.totals.totalPaisa,
            ...extra,
          });
      const missing = await sell({});
      expect(missing.status).toBe(422);
      expect(missing.body.error.details).toMatchObject({
        rule: "BUYER_DETAILS_REQUIRED",
        thresholdPaisa: 2_500_000,
      });
      const badBin = await sell({
        buyer: { name: "Rahman Traders", address: "Bazar Road", bin: "12AB" },
      });
      expect(badBin.status).toBe(400);
      const sold = await sell({
        buyer: { name: "Rahman Traders", address: "Bazar Road, Sadar", bin: "000123456-0101" },
      });
      expect(sold.status).toBe(201);
      const buyer = { name: "Rahman Traders", address: "Bazar Road, Sadar", bin: "0001234560101" };
      expect(sold.body.data.buyer).toEqual(buyer);
      const receipt = await request(app)
        .get(`/api/v1/sales/${sold.body.data.id}/receipt`)
        .set(cashier.headers);
      expect(receipt.body.data.buyer).toEqual(buyer);
    } finally {
      await db
        .update(business)
        .set({ vatRegistered: before?.vatRegistered ?? false, bin: before?.bin ?? null });
    }
  });
});

describe("VAT-exempt items and the invoice chain (VAT-17, VAT-20)", () => {
  it("sells exempt items without VAT and chains every invoice of a counter", async () => {
    if ((await db.select().from(business).limit(1)).length === 0) await buildBusiness(db);
    const [before] = await db.select().from(business).limit(1);
    await db.update(business).set({ vatRegistered: true, bin: "123456789" });
    try {
      const branch = await buildBranch(db);
      const terminal = await buildTerminal(db, { branchId: branch.id });
      const owner = await actor({ roles: ["owner"] }, branch.id);
      const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
      await request(app)
        .post("/api/v1/shifts")
        .set(cashier.headers)
        .send({ id: newId(), terminalId: terminal.id, openingFloatPaisa: 0 })
        .expect(201);
      const rice = await buildProduct(db, { vatRateBp: 1500, variant: { pricePaisa: 11_500 } });
      // This case is about the sale; joint approval of the exemption is covered in vat-rate-changes.
      await buildSetting(db, "sales.vatRateApproval", false);
      const exempt = await request(app)
        .patch(`/api/v1/products/${rice.product.id}`)
        .set(owner.headers)
        .send({ vatExempt: true });
      expect(exempt.body.data.vatExempt).toBe(true);
      const sale = await sellOne(cashier.headers, rice.variant.id, 11_500);
      expect(sale.lines[0]).toMatchObject({ vatExempt: true, vatPaisa: 0 });
      const exemptReceipt = await request(app)
        .get(`/api/v1/sales/${sale.id}/receipt`)
        .set(cashier.headers);
      expect(exemptReceipt.body.data.lines[0]).toMatchObject({ vatExempt: true, vatPaisa: 0 });
      const listed = await request(app)
        .get(`/api/v1/products?q=${encodeURIComponent(rice.product.name)}`)
        .set(owner.headers);
      expect(
        listed.body.data.find((row: { id: string }) => row.id === rice.product.id)?.vatExempt,
      ).toBe(true);
      const taxed = await buildProduct(db, { vatRateBp: 1500, variant: { pricePaisa: 11_500 } });
      const second = await sellOne(cashier.headers, taxed.variant.id, 11_500);
      expect(second.lines[0]).toMatchObject({ vatExempt: false, vatPaisa: 1500 });

      const verify = () =>
        request(app)
          .get(`/api/v1/sales/invoice-chain/verify?terminalId=${terminal.id}`)
          .set(owner.headers);
      expect((await verify()).body.data).toEqual({
        terminalId: terminal.id,
        checked: 2,
        intact: true,
        brokenAt: null,
      });
      const chained = await db
        .select()
        .from(saleInvoices)
        .where(eq(saleInvoices.terminalId, terminal.id))
        .orderBy(saleInvoices.chainSeq);
      expect(chained.map((row) => row.chainSeq)).toEqual([1, 2]);
      expect(chained[1]?.prevHash).toBe(chained[0]?.hash);
      expect(
        (
          await request(app)
            .get(`/api/v1/sales/invoice-chain/verify?terminalId=${terminal.id}`)
            .set(cashier.headers)
        ).status,
      ).toBe(403);

      // Pointing the chain head elsewhere (as if the newest invoice were removed) is found.
      await db
        .update(invoiceChainHeads)
        .set({ lastSeq: 1, lastHash: chained[0]?.hash ?? "" })
        .where(eq(invoiceChainHeads.terminalId, terminal.id));
      expect((await verify()).body.data).toMatchObject({ intact: false, checked: 2 });
    } finally {
      await db
        .update(business)
        .set({ vatRegistered: before?.vatRegistered ?? false, bin: before?.bin ?? null });
    }
  });
});
