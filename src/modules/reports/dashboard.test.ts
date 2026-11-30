import { businessDateOf, priceCart, type PosCatalogDto } from "@supershop/shared";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { newId } from "../../lib/ids";
import { buildProduct, buildTerminal } from "../../test/builders";
import { actor, openStock } from "../inventory/doc-test-helpers";
import { app, scene, staff } from "../purchasing/test-support";

const today = businessDateOf(new Date());

describe("owner dashboard (RPT-01)", () => {
  it("shows the day's sales, basket, profit and cash, overall and by branch", async () => {
    const { owner, branch } = await scene();
    const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    const terminal = await buildTerminal(db, { branchId: branch.id });
    await request(app)
      .post("/api/v1/shifts")
      .set(cashier.headers)
      .send({ id: newId(), terminalId: terminal.id, openingFloatPaisa: 10_000 })
      .expect(201);
    const product = await buildProduct(db, { vatRateBp: 0, variant: { pricePaisa: 25_000 } });
    await openStock(app, owner.headers, [
      { variantId: product.variant.id, qtyMilli: 10_000, unitCostPaisa: 20_000 },
    ]);
    const catalog: PosCatalogDto = (
      await request(app).get("/api/v1/pos/catalog").set(cashier.headers)
    ).body.data;
    const sold: { id: string; lines: { id: string }[] }[] = [];
    for (const qtyMilli of [1000, 3000]) {
      const lines = [{ id: newId(), variantId: product.variant.id, qtyMilli }];
      const payments = [{ method: "cash" as const, amountPaisa: 100_000 }];
      const priced = priceCart(
        { branchId: branch.id, channel: "pos", at: new Date().toISOString(), lines, payments },
        { items: catalog.items, promotions: catalog.promotions },
        catalog.rules,
      );
      const res = await request(app)
        .post("/api/v1/sales")
        .set(cashier.headers)
        .send({ id: newId(), lines, payments, expectedTotalPaisa: priced.totals.totalPaisa });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      sold.push(res.body.data);
    }
    // One piece of the second bill comes back (the owner refunds it from their own drawer).
    await request(app)
      .post("/api/v1/shifts")
      .set(owner.headers)
      .send({
        id: newId(),
        terminalId: (await buildTerminal(db, { branchId: branch.id })).id,
        openingFloatPaisa: 30_000,
      })
      .expect(201);
    const second = sold[1];
    if (!second?.lines[0]) throw new Error("no sale");
    const returned = await request(app)
      .post(`/api/v1/sales/${second.id}/returns`)
      .set(owner.headers)
      .send({
        id: newId(),
        lines: [{ saleItemId: second.lines[0].id, qtyMilli: 1000 }],
        reason: "Torn pack",
      });
    expect(returned.status, JSON.stringify(returned.body)).toBe(201);

    const res = await request(app)
      .get("/api/v1/dashboard")
      .query({ branchId: branch.id })
      .set(owner.headers);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const data = res.body.data;
    expect(data.today).toMatchObject({
      date: today,
      salesPaisa: 100_000,
      bills: 2,
      averageBasketPaisa: 50_000,
      returnsPaisa: 25_000,
      // 4 sold at 250 − cost 200 = 200; one back: −250 sales, +200 cost.
      grossProfitPaisa: 15_000,
    });
    expect(data.yesterday).toMatchObject({ salesPaisa: 0, bills: 0 });
    expect(data.cashInHandPaisa).toBe(75_000);
    expect(data.openShifts).toBe(2);
    expect(data.hourly).toHaveLength(24);
    expect(
      data.hourly.reduce((sum: number, hour: { todayPaisa: number }) => sum + hour.todayPaisa, 0),
    ).toBe(100_000);
    expect(data.topProducts[0]).toMatchObject({
      variantId: product.variant.id,
      qtyMilli: 4000,
      salesPaisa: 100_000,
    });
    expect(data.byBranch).toHaveLength(1);
    expect(data.byBranch[0]).toMatchObject({
      branch: { id: branch.id },
      today: { bills: 2 },
      cashInHandPaisa: 75_000,
    });

    // Without report.profit the dashboard keeps cost to itself.
    const viewer = await staff(branch.id, ["dashboard.view"]);
    const limited = await request(app).get("/api/v1/dashboard").set(viewer.headers);
    expect(limited.status).toBe(200);
    expect(limited.body.data.today.grossProfitPaisa).toBeNull();
    expect(limited.body.data.today.salesPaisa).toBe(100_000);
    expect((await request(app).get("/api/v1/dashboard").set(cashier.headers)).status).toBe(403);
  });
});
