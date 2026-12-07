import { addBusinessDays, businessDateOf, kpiPeriodRange } from "@supershop/shared";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { newId } from "../../lib/ids";
import { buildCategory, buildProduct, systemRole } from "../../test/builders";
import { crmScene, newCustomer, sell } from "../crm/test-support";
import { openStock } from "../inventory/doc-test-helpers";
import { insertTestVariant } from "../inventory/test-helpers";
import { api, app, scene } from "../purchasing/test-support";
import { supplierScore } from "./scorecards.service";

const API = "/api/v1/analytics";
const today = () => businessDateOf(new Date());
const daysAgo = (days: number) => addBusinessDays(today(), -days);

beforeAll(async () => {
  await systemRole(db, "cashier");
});

describe("supplier scorecard (SRM-06)", () => {
  it("measures on-time delivery, fill rate and price stability, and feeds supplier KPIs", async () => {
    const { owner, approver, supplier } = await scene();
    const a = await insertTestVariant(db, { pricePaisa: 15_000 });
    const order = async (expectedDate: string) => {
      const body = {
        id: newId(),
        supplierId: supplier.id,
        expectedDate,
        lines: [{ variantId: a.variantId, qtyMilli: 10_000, costPaisa: 10_000 }],
      };
      const created = await api.createOrder(owner.headers, body);
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      expect((await api.approveOrder(approver.headers, body.id)).status).toBe(200);
      return body.id;
    };
    const receive = async (
      purchaseOrderId: string,
      businessDate: string,
      qtyMilli: number,
      cost: number,
    ) => {
      const body = {
        id: newId(),
        supplierId: supplier.id,
        purchaseOrderId,
        businessDate,
        lines: [{ variantId: a.variantId, qtyMilli, costPaisa: cost }],
      };
      expect((await api.createReceipt(owner.headers, body)).status).toBe(201);
      const posted = await api.postReceipt(owner.headers, body.id, true);
      expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    };
    // On time and in full; then late, half delivered and 10 % dearer.
    await receive(await order(daysAgo(2)), daysAgo(2), 10_000, 10_000);
    await receive(await order(daysAgo(2)), daysAgo(1), 5000, 11_000);

    const res = await request(app)
      .get(`${API}/scorecards/suppliers?from=${daysAgo(3)}&to=${today()}&supplierId=${supplier.id}`)
      .set(owner.headers);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toEqual([
      expect.objectContaining({
        supplier: { id: supplier.id, name: supplier.name },
        ordersDue: 2,
        ordersOnTime: 1,
        onTimeBp: 5000,
        orderedMilli: 20_000,
        receivedMilli: 15_000,
        fillRateBp: 7500,
        receiptLines: 2,
        priceChangedLines: 1,
        priceStabilityBp: 5000,
        avgCostChangeBp: 1000,
        rejectBp: 0,
        claimBp: 0,
        // 0.3 × 50 % + 0.3 × 75 % + 0.2 × 100 % + 0.1 × 50 % + 0.1 × 100 % = 72.5 %.
        score: 73,
      }),
    ]);

    const month = kpiPeriodRange("month", today());
    const target = await request(app).post(`${API}/kpis`).set(owner.headers).send({
      id: newId(),
      subject: "supplier",
      subjectId: supplier.id,
      kpi: "on_time_bp",
      period: "month",
      periodOf: today(),
      target: 9500,
    });
    expect(target.status, JSON.stringify(target.body)).toBe(201);
    const card = await request(app)
      .get(
        `${API}/scorecards/suppliers?from=${month.startsOn}&to=${today()}&supplierId=${supplier.id}`,
      )
      .set(owner.headers);
    expect(target.body.data).toMatchObject({
      subjectRef: { id: supplier.id, name: supplier.name },
      kind: "percent_bp",
      actual: card.body.data[0]?.onTimeBp ?? 0,
    });
  });

  it("weighs only the measures a supplier has", () => {
    const weights = {
      onTimeBp: 3000,
      fillRateBp: 3000,
      qualityBp: 2000,
      priceBp: 1000,
      claimsBp: 1000,
    };
    const none = {
      onTimeBp: null,
      fillRateBp: null,
      qualityBp: null,
      priceBp: null,
      claimsBp: null,
    };
    expect(supplierScore(none, weights)).toBeNull();
    expect(supplierScore({ ...none, onTimeBp: 8000, fillRateBp: 6000 }, weights)).toBe(70);
  });
});

describe("staff and warehouse scorecards (HRM-12, WMS-12)", () => {
  it("shows each cashier's sales, time on shift and voids within the caller's branches", async () => {
    const world = await crmScene();
    const tag = newId().slice(-6);
    const category = await buildCategory(db, { name: `Bakery ${tag}` });
    const bread = await buildProduct(db, {
      name: `Bread ${tag}`,
      categoryId: category.id,
      variant: { pricePaisa: 4000 },
    });
    await openStock(app, world.owner.headers, [
      { variantId: bread.variant.id, qtyMilli: 10_000, unitCostPaisa: 3000 },
    ]);
    const customer = await newCustomer(world.owner.headers, { name: "Card Buyer" });
    await sell(world.cashier.headers, customer, bread.variant.id, 2000);

    const staff = await request(app)
      .get(`${API}/scorecards/staff?from=${today()}&to=${today()}&branchId=${world.branch.id}`)
      .set(world.owner.headers);
    expect(staff.status, JSON.stringify(staff.body)).toBe(200);
    expect(staff.body.data).toEqual([
      expect.objectContaining({
        user: { id: world.cashier.id, name: expect.any(String) },
        shifts: 1,
        bills: 1,
        voids: 0,
        voidRateBp: 0,
        itemsMilli: 2000,
        attendance: { present: 0, late: 0, absent: 0, onLeave: 0 },
        attendanceBp: null,
      }),
    ]);
    expect(staff.body.data[0].salesPaisa).toBeGreaterThan(0);

    const warehouses = await request(app)
      .get(`${API}/scorecards/warehouses?from=${today()}&to=${today()}&branchId=${world.branch.id}`)
      .set(world.owner.headers);
    expect(warehouses.status, JSON.stringify(warehouses.body)).toBe(200);
    expect(warehouses.body.data).toEqual([]);

    expect(
      (
        await request(app)
          .get(`${API}/scorecards/staff?from=${today()}&to=${today()}`)
          .set(world.cashier.headers)
      ).status,
    ).toBe(403);
  });
});
