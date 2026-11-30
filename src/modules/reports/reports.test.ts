import {
  businessDateOf,
  priceCart,
  REPORTS,
  type PosCatalogDto,
  type ReportDto,
} from "@supershop/shared";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { newId } from "../../lib/ids";
import { buildProduct, buildTerminal } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import { api, app, scene, type Headers } from "../purchasing/test-support";

const today = businessDateOf(new Date());

async function report(headers: Headers, key: string, query: object = {}): Promise<ReportDto> {
  const res = await request(app).get(`/api/v1/reports/${key}`).query(query).set(headers);
  expect(res.status, `${key}: ${JSON.stringify(res.body)}`).toBe(200);
  return res.body.data;
}

const cellsOf = (data: ReportDto) => data.rows.map((row) => row.cells);

describe("report centre (RPT-02…07, ACC-06, INV-08/09)", () => {
  it("runs every report over a scripted day, with totals worked out on the server", async () => {
    const { owner, branch, supplier } = await scene();
    const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    const scope = { branchId: branch.id, from: today, to: today };

    // Stock in: a goods receipt of 10 pieces at ৳150.
    const item = await buildProduct(db, { vatRateBp: 0, variant: { pricePaisa: 20_000 } });
    const receiptId = newId();
    await api.createReceipt(owner.headers, {
      id: receiptId,
      supplierId: supplier.id,
      supplierInvoiceNo: `INV-${receiptId.slice(-6)}`,
      lines: [{ variantId: item.variant.id, qtyMilli: 10_000, lineTotalPaisa: 150_000 }],
    });
    expect((await api.postReceipt(owner.headers, receiptId, true)).status).toBe(200);

    // A shift, three bills of one piece each (৳200), one returned; a drawer opened for change.
    const terminal = await buildTerminal(db, { branchId: branch.id });
    const shiftId = newId();
    expect(
      (
        await request(app)
          .post("/api/v1/shifts")
          .set(cashier.headers)
          .send({ id: shiftId, terminalId: terminal.id, openingFloatPaisa: 10_000 })
      ).status,
    ).toBe(201);
    const catalog: PosCatalogDto = (
      await request(app).get("/api/v1/pos/catalog").set(cashier.headers)
    ).body.data;
    const saleIds: string[] = [];
    const lineIds: string[] = [];
    for (let n = 0; n < 3; n += 1) {
      const lines = [{ id: newId(), variantId: item.variant.id, qtyMilli: 1000 }];
      const payments = [{ method: "cash" as const, amountPaisa: 20_000 }];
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
      saleIds.push(sold.body.data.id);
      lineIds.push(sold.body.data.lines[0].id);
    }
    const manager = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
    const desk = await buildTerminal(db, { branchId: branch.id });
    await request(app)
      .post("/api/v1/shifts")
      .set(manager.headers)
      .send({ id: newId(), terminalId: desk.id, openingFloatPaisa: 50_000 })
      .expect(201);
    const returned = await request(app)
      .post(`/api/v1/sales/${saleIds[0]}/returns`)
      .set(manager.headers)
      .send({
        id: newId(),
        lines: [{ saleItemId: lineIds[0], qtyMilli: 1000 }],
        reason: "Wrong size",
      });
    expect(returned.status, JSON.stringify(returned.body)).toBe(201);
    const event = await request(app)
      .post("/api/v1/pos/events")
      .set(cashier.headers)
      .send({
        events: [
          {
            id: newId(),
            type: "drawer_opened",
            occurredAt: new Date().toISOString(),
            cartId: newId(),
            lines: [],
            reason: "Change for a customer",
          },
        ],
      });
    expect(event.status, JSON.stringify(event.body)).toBeLessThan(300);

    // Catalogue: what the owner may run.
    const listed = await request(app).get("/api/v1/reports").set(owner.headers);
    expect(listed.body.data.map((row: { key: string }) => row.key).sort()).toEqual(
      REPORTS.map((row) => row.key).sort(),
    );
    expect((await request(app).get("/api/v1/reports").set(cashier.headers)).status).toBe(403);

    // Every report runs for the branch.
    for (const definition of REPORTS) {
      if (definition.key === "general_ledger") continue;
      const data = await report(owner.headers, definition.key, scope);
      expect(data.key).toBe(definition.key);
      expect(data.columns.length).toBeGreaterThan(0);
      expect(data.truncated).toBe(false);
    }

    const byBranch = await report(owner.headers, "sales_summary", { ...scope, groupBy: "branch" });
    expect(cellsOf(byBranch)).toEqual([
      expect.objectContaining({
        bills: 3,
        net: 60_000,
        returns: 20_000,
        netOfReturns: 40_000,
        averageBill: 20_000,
      }),
    ]);
    expect(byBranch.totals).toMatchObject({ bills: 3, net: 60_000 });
    expect(byBranch.rows[0]?.link).toEqual({ type: "branch", id: branch.id });

    const margin = await report(owner.headers, "gross_margin", scope);
    expect(cellsOf(margin)).toEqual([
      expect.objectContaining({
        qty: 2000,
        sales: 40_000,
        cost: 30_000,
        margin: 10_000,
        marginBp: 2500,
      }),
    ]);

    const payments = await report(owner.headers, "sales_by_payment", scope);
    expect(cellsOf(payments)).toEqual([
      expect.objectContaining({ method: "cash", amount: 60_000, refunded: 20_000, net: 40_000 }),
    ]);

    const onHand = await report(owner.headers, "stock_on_hand", scope);
    const valued = await report(owner.headers, "stock_valuation", {
      branchId: branch.id,
      asOf: today,
    });
    expect(onHand.totals).toMatchObject({ qty: 8000, value: 120_000 });
    expect(valued.totals).toMatchObject({ qty: 8000, value: 120_000 });
    const movement = await report(owner.headers, "stock_movement", scope);
    expect(cellsOf(movement)).toEqual([
      expect.objectContaining({ opening: 0, purchases: 10_000, sales: -2000, closing: 8000 }),
    ]);

    const purchases = await report(owner.headers, "purchases", scope);
    expect(cellsOf(purchases)).toEqual([
      expect.objectContaining({ bills: 1, total: 150_000, net: 150_000 }),
    ]);

    const shifts = await report(owner.headers, "cash_variance", scope);
    expect(shifts.columns.map((column) => column.key)).toContain("net");
    const activity = await report(owner.headers, "pos_activity", scope);
    expect(cellsOf(activity)).toEqual([
      expect.objectContaining({ cashier: expect.any(String), drawerOpens: 1 }),
    ]);
    const returnsList = await report(owner.headers, "sale_returns", scope);
    expect(returnsList.totals).toMatchObject({ amount: 20_000, refund: 20_000 });

    // The books: the balance sheet balances; P&L net profit is its unclosed profit.
    const pnl = await report(owner.headers, "profit_and_loss", scope);
    expect(pnl.totals).toMatchObject({ income: 40_000, expenses: 30_000, amount: 10_000 });
    const sheet = await report(owner.headers, "balance_sheet", { asOf: today });
    expect(sheet.totals?.difference).toBe(0);
    const byMonth = await report(owner.headers, "profit_and_loss", { ...scope, groupBy: "month" });
    expect(byMonth.columns.map((column) => column.label)).toContain(today.slice(0, 7));
    const cash = await report(owner.headers, "cash_book", scope);
    // Floats move from the safe to the drawers (both in the cash book); sales 600 − refund 200.
    expect(cash.totals).toMatchObject({
      opening: 0,
      debit: 120_000,
      credit: 80_000,
      balance: 40_000,
    });
    expect(
      (await request(app).get("/api/v1/reports/general_ledger").query(scope).set(owner.headers))
        .status,
    ).toBe(400);

    // Exports, and an unknown key or group by.
    const xlsx = await request(app)
      .get("/api/v1/reports/sales_summary/export")
      .query({ ...scope, format: "xlsx" })
      .set(owner.headers);
    expect(xlsx.status).toBe(200);
    expect(xlsx.headers["content-type"]).toContain("spreadsheetml");
    const pdf = await request(app)
      .get("/api/v1/reports/gross_margin/export")
      .query({ ...scope, format: "pdf" })
      .set(owner.headers);
    expect(pdf.status).toBe(200);
    expect(pdf.headers["content-type"]).toBe("application/pdf");
    expect((await request(app).get("/api/v1/reports/nope").set(owner.headers)).status).toBe(404);
    expect(
      (
        await request(app)
          .get("/api/v1/reports/sales_summary")
          .query({ groupBy: "planet" })
          .set(owner.headers)
      ).status,
    ).toBe(400);
    const stockOnly = await actor({ roles: ["inventory"], branchIds: [branch.id] }, branch.id);
    expect(
      (await request(app).get("/api/v1/reports/profit_and_loss").set(stockOnly.headers)).status,
    ).toBe(403);
  });
});
