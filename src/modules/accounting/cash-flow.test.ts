import { businessDateOf } from "@supershop/shared";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { newId } from "../../lib/ids";
import { buildCategory, buildProduct, systemRole } from "../../test/builders";
import { app, crmScene, newCustomer, sell } from "../crm/test-support";
import { openStock } from "../inventory/doc-test-helpers";

const API = "/api/v1/cash-flow";

beforeAll(async () => {
  await systemRole(db, "cashier");
});

describe("cash flow (FIN-07)", () => {
  it("shows a cash sale as an operating inflow that reconciles, and forecasts ahead", async () => {
    const world = await crmScene();
    const tag = newId().slice(-6);
    const category = await buildCategory(db, { name: `Rice ${tag}` });
    const rice = await buildProduct(db, {
      name: `Rice ${tag}`,
      categoryId: category.id,
      variant: { pricePaisa: 8_000 },
    });
    await openStock(app, world.owner.headers, [
      { variantId: rice.variant.id, qtyMilli: 10_000, unitCostPaisa: 6_000 },
    ]);
    const customer = await newCustomer(world.owner.headers, { name: `Rice Buyer ${tag}` });
    const sale = await sell(world.cashier.headers, customer, rice.variant.id, 3000);
    const today = businessDateOf(new Date());

    const res = await request(app)
      .get(`${API}/statement?from=${today}&to=${today}&branchId=${world.branch.id}`)
      .set(world.owner.headers);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const data = res.body.data as {
      sections: { activity: string; netPaisa: number; lines: { inflowPaisa: number }[] }[];
      openingPaisa: number;
      closingPaisa: number;
      netChangePaisa: number;
      reconciled: boolean;
    };
    expect(data.sections.map((section) => section.activity)).toEqual([
      "operating",
      "investing",
      "financing",
    ]);
    const operating = data.sections[0];
    const inflow = (operating?.lines ?? []).reduce((sum, line) => sum + line.inflowPaisa, 0);
    expect(inflow).toBeGreaterThanOrEqual(sale.totalPaisa);
    expect(data.reconciled).toBe(true);
    expect(data.openingPaisa + data.netChangePaisa).toBe(data.closingPaisa);

    const forecast = await request(app)
      .get(`${API}/forecast?days=14&bucket=week&branchId=${world.branch.id}`)
      .set(world.owner.headers);
    expect(forecast.status, JSON.stringify(forecast.body)).toBe(200);
    expect(forecast.body.data).toMatchObject({ asOf: today, days: 14 });
    expect(forecast.body.data.buckets).toHaveLength(2);
    expect(forecast.body.data.openingPaisa).toBe(data.closingPaisa);

    const daily = await request(app)
      .get(`${API}/forecast?days=7&bucket=day&branchId=${world.branch.id}`)
      .set(world.owner.headers);
    expect(daily.body.data.buckets).toHaveLength(7);

    expect((await request(app).get(`${API}/forecast`).set(world.cashier.headers)).status).toBe(403);
  });
});
