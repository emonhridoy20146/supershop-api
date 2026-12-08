import { addBusinessDays, businessDateOf, priceCart, type PosCatalogDto } from "@supershop/shared";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { forecasts, orderProposalLines, orderProposals, supplierProducts } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildProduct, buildSupplier, systemRole } from "../../test/builders";
import { crmScene, newCustomer } from "../crm/test-support";
import { openStock } from "../inventory/doc-test-helpers";
import { api, app, scene, staff, type Headers } from "../purchasing/test-support";
import { supplierUser } from "./test-helpers";

const PORTAL = "/api/v1/supplier-portal";
const today = () => businessDateOf(new Date());

beforeAll(async () => {
  await systemRole(db, "supplier");
  await systemRole(db, "cashier");
});
beforeEach(() => resetRateLimits());

const get = (headers: Headers, path: string) => request(app).get(`${PORTAL}${path}`).set(headers);

/** Rings up a cash sale of `qtyMilli` at the counter, priced as the till would. */
async function ring(headers: Headers, customerId: string, variantId: string, qtyMilli: number) {
  const catalog: PosCatalogDto = (await request(app).get("/api/v1/pos/catalog").set(headers)).body
    .data;
  const customer = (await request(app).get(`/api/v1/pos/customers/${customerId}`).set(headers)).body
    .data;
  const lines = [{ id: newId(), variantId, qtyMilli }];
  const priced = priceCart(
    {
      branchId: catalog.branchId,
      channel: "pos",
      at: new Date().toISOString(),
      customerId,
      lines,
      payments: [],
      couponCodes: [],
    },
    { items: catalog.items, promotions: catalog.promotions, coupons: [], customer },
    catalog.rules,
  );
  const res = await request(app)
    .post("/api/v1/sales")
    .set(headers)
    .send({
      id: newId(),
      customerId,
      lines,
      payments: [{ method: "cash", amountPaisa: priced.totals.totalPaisa }],
      couponCodes: [],
      expectedTotalPaisa: priced.totals.totalPaisa,
    });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data as { id: string; lines: { id: string }[] };
}

/** A supplier with one linked product (oil, expiring soon) and a product it does not supply. */
async function insightScene() {
  const world = await crmScene();
  const tag = newId().slice(-6).toUpperCase();
  const supplier = await buildSupplier(db);
  const other = await buildSupplier(db);
  const oil = await buildProduct(db, {
    name: `Oil ${tag}`,
    trackExpiry: true,
    variant: { pricePaisa: 20_000 },
  });
  const soap = await buildProduct(db, { name: `Soap ${tag}`, variant: { pricePaisa: 5000 } });
  await db.insert(supplierProducts).values([
    { id: newId(), supplierId: supplier.id, variantId: oil.variant.id, supplierSku: "OIL-5L" },
    { id: newId(), supplierId: other.id, variantId: soap.variant.id },
  ]);
  await openStock(app, world.owner.headers, [
    {
      variantId: oil.variant.id,
      qtyMilli: 4000,
      unitCostPaisa: 15_000,
      batchNo: "SOON",
      expiryDate: addBusinessDays(today(), 10),
    },
    {
      variantId: oil.variant.id,
      qtyMilli: 6000,
      unitCostPaisa: 15_000,
      batchNo: "LATER",
      expiryDate: addBusinessDays(today(), 200),
    },
    { variantId: soap.variant.id, qtyMilli: 10_000, unitCostPaisa: 3000 },
  ]);
  const portal = await supplierUser(world.owner.headers, supplier.id);
  return { ...world, tag, supplier, other, oil, soap, portal };
}

describe("supplier portal insights (7.E13, D-211)", () => {
  it("shows sell-through and near-expiry stock of own products only while shared (SUP-11)", async () => {
    const s = await insightScene();
    expect((await get(s.portal, "/sell-through")).status).toBe(403);
    expect((await get(s.portal, "/near-expiry")).status).toBe(403);
    await request(app)
      .patch(`/api/v1/suppliers/${s.supplier.id}`)
      .set(s.owner.headers)
      .send({ portalShowStock: true })
      .expect(200);

    const customer = await newCustomer(s.owner.headers, { name: `Buyer ${s.tag}` });
    // Oil is sold first-expiry-first: the SOON batch goes first.
    await ring(s.cashier.headers, customer, s.oil.variant.id, 2000);
    await ring(s.cashier.headers, customer, s.soap.variant.id, 3000);

    const through = await get(s.portal, `/sell-through?branchId=${s.branch.id}`);
    expect(through.status, JSON.stringify(through.body)).toBe(200);
    expect(through.body.data.days).toEqual([
      {
        date: today(),
        branch: { id: s.branch.id, code: s.branch.code, name: s.branch.name },
        soldMilli: 2000,
        returnedMilli: 0,
        netMilli: 2000,
      },
    ]);
    // 2 sold of 2 + 8 left: 20 %.
    expect(through.body.data.branches).toMatchObject([
      { branch: { id: s.branch.id }, netMilli: 2000, stockMilli: 8000, sellThroughBp: 2000 },
    ]);
    expect(through.body.data.variants).toMatchObject([
      { variant: { id: s.oil.variant.id, supplierSku: "OIL-5L" }, netMilli: 2000 },
    ]);
    // Another supplier's product is not found, not shown.
    expect((await get(s.portal, `/sell-through?variantId=${s.soap.variant.id}`)).status).toBe(404);
    expect((await get(s.portal, `/sell-through?from=2026-01-01&to=2026-06-30`)).status).toBe(400);

    const expiring = await get(s.portal, `/near-expiry?withinDays=30&branchId=${s.branch.id}`);
    expect(expiring.status, JSON.stringify(expiring.body)).toBe(200);
    expect(expiring.body.data).toMatchObject({ withinDays: 30 });
    expect(expiring.body.data.rows).toEqual([
      {
        branch: { id: s.branch.id, code: s.branch.code, name: s.branch.name },
        variant: expect.objectContaining({ id: s.oil.variant.id }),
        batchNo: "SOON",
        expiryDate: addBusinessDays(today(), 10),
        daysLeft: 10,
        expired: false,
        qtyMilli: 2000,
      },
    ]);
  });

  it("shows the results of promotions it funds and the claims billed to it (SUP-12)", async () => {
    const s = await insightScene();
    const funded = await request(app)
      .post("/api/v1/promotions")
      .set(s.owner.headers)
      .send({
        id: newId(),
        name: `Oil week ${s.tag}`,
        config: { type: "percent", percentBp: 1000 },
        targets: [{ type: "variant", id: s.oil.variant.id }],
        startsAt: new Date(Date.now() - 60_000).toISOString(),
        funding: { source: "supplier", funderId: s.supplier.id, shareBp: 5000 },
      });
    expect(funded.status, JSON.stringify(funded.body)).toBe(201);
    // Another supplier's promotion stays out of sight.
    await request(app)
      .post("/api/v1/promotions")
      .set(s.owner.headers)
      .send({
        id: newId(),
        name: `Soap week ${s.tag}`,
        config: { type: "percent", percentBp: 1000 },
        targets: [{ type: "variant", id: s.soap.variant.id }],
        startsAt: new Date(Date.now() - 60_000).toISOString(),
        funding: { source: "supplier", funderId: s.other.id, shareBp: 10_000 },
      })
      .expect(201);
    const customer = await newCustomer(s.owner.headers, { name: `Promo ${s.tag}` });
    await ring(s.cashier.headers, customer, s.oil.variant.id, 2000);
    await ring(s.cashier.headers, customer, s.soap.variant.id, 1000);

    const results = await get(s.portal, "/promotion-results");
    expect(results.status, JSON.stringify(results.body)).toBe(200);
    // 10 % of ৳400 = ৳40 off; the supplier pays half.
    expect(results.body.data).toMatchObject([
      {
        promotion: { id: funded.body.data.id, name: `Oil week ${s.tag}` },
        fundingSource: "supplier",
        funderShareBp: 5000,
        from: today(),
        to: today(),
        days: 1,
        bills: 1,
        discountPaisa: 4000,
        fundedPaisa: 2000,
        givenBackPaisa: 0,
        qtyMilli: 2000,
        fundedToDatePaisa: 2000,
        claimedToDatePaisa: 0,
        unclaimedPaisa: 2000,
        capLeftPaisa: null,
      },
    ]);
    expect(results.body.data[0]).not.toHaveProperty("salesPaisa");
    expect(results.body.data[0]).not.toHaveProperty("marginPaisa");

    const claims = await get(s.portal, "/funder-claims");
    expect(claims.status, JSON.stringify(claims.body)).toBe(200);
    expect(claims.body).toMatchObject({ data: [], meta: { total: 0 } });
    expect((await get(s.portal, `/funder-claims/${newId()}`)).status).toBe(404);
  });

  it("shows its own scorecard, month by month (SUP-15)", async () => {
    const base = await scene();
    const product = await buildProduct(db, { variant: { pricePaisa: 15_000 } });
    const other = await buildSupplier(db);
    const receive = async (supplierId: string) => {
      const id = newId();
      const created = await api.createReceipt(base.owner.headers, {
        id,
        supplierId,
        supplierInvoiceNo: `INV-${id.slice(-6)}`,
        lines: [{ variantId: product.variant.id, qtyMilli: 10_000, costPaisa: 10_000 }],
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const posted = await api.postReceipt(base.owner.headers, id, true);
      expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    };
    await receive(base.supplier.id);
    await receive(other.id);
    const portal = await supplierUser(base.owner.headers, base.supplier.id);

    const from = addBusinessDays(today(), -40);
    const card = await get(portal, `/scorecard?from=${from}&to=${today()}`);
    expect(card.status, JSON.stringify(card.body)).toBe(200);
    expect(card.body.data).toMatchObject({
      from,
      to: today(),
      card: { receiptLines: 1, priceChangedLines: 0, priceStabilityBp: 10_000, claims: 0 },
      weights: expect.objectContaining({ onTimeBp: expect.any(Number) }),
    });
    expect(card.body.data.card).not.toHaveProperty("supplier");
    const months = card.body.data.months as { from: string; to: string }[];
    expect(months[0]?.from).toBe(from);
    expect(months.at(-1)?.to).toBe(today());
    expect(months.length).toBeGreaterThanOrEqual(2);
    expect((await get(portal, `/scorecard?from=2024-01-01&to=${today()}`)).status).toBe(400);
  });

  it("shares the forecast and the open order plan only when the owner allows (SUP-18)", async () => {
    const s = await insightScene();
    expect((await get(s.portal, "/forecast")).status).toBe(403);
    expect((await get(s.portal, "/order-plan")).status).toBe(403);
    const me = await get(s.portal, "/me");
    expect(me.body.data).toMatchObject({ showStock: false, shareForecast: false });
    await request(app)
      .patch(`/api/v1/suppliers/${s.supplier.id}`)
      .set(s.owner.headers)
      .send({ portalShareForecast: true })
      .expect(200);
    expect((await get(s.portal, "/me")).body.data.shareForecast).toBe(true);

    const generatedAt = new Date();
    const forecastRow = (variantId: string, offset: number, qtyMilli: number) => ({
      branchId: s.branch.id,
      variantId,
      forecastDate: addBusinessDays(today(), offset),
      qtyMilli,
      baseDailyMilli: qtyMilli,
      weekdayIndexBp: 10_000,
      eventUpliftBp: 0,
      promotionUpliftBp: 0,
      model: "test",
      generatedAt,
    });
    await db
      .insert(forecasts)
      .values([
        forecastRow(s.oil.variant.id, 0, 1500),
        forecastRow(s.oil.variant.id, 1, 2500),
        forecastRow(s.oil.variant.id, 20, 9000),
        forecastRow(s.soap.variant.id, 0, 7000),
      ]);
    const forecast = await get(s.portal, "/forecast?days=7");
    expect(forecast.status, JSON.stringify(forecast.body)).toBe(200);
    expect(forecast.body.data).toMatchObject({ from: today(), to: addBusinessDays(today(), 6) });
    expect(forecast.body.data.rows).toEqual([
      {
        variant: expect.objectContaining({ id: s.oil.variant.id }),
        branch: { id: s.branch.id, code: s.branch.code, name: s.branch.name },
        totalMilli: 4000,
        days: [
          { date: today(), qtyMilli: 1500 },
          { date: addBusinessDays(today(), 1), qtyMilli: 2500 },
        ],
      },
    ]);

    const line = (
      proposalId: string,
      lineNo: number,
      decision: "auto" | "rejected",
      variantId = s.oil.variant.id,
    ) => ({
      id: newId(),
      proposalId,
      lineNo,
      variantId,
      supplierId: s.supplier.id,
      onHandMilli: 0,
      onOrderMilli: 0,
      dailySalesMilli: 1000,
      dailySource: "history",
      historyDailyMilli: 1000,
      leadTimeDays: 3,
      safetyStockMilli: 0,
      suggestedQtyMilli: 12_000,
      wasteBp: 0,
      markdowns: 0,
      feedbackBp: 0,
      proposedQtyMilli: 12_000,
      exceptions: [],
      decision,
    });
    const open = newId();
    const converted = newId();
    await db.insert(orderProposals).values([
      {
        id: open,
        branchId: s.branch.id,
        supplierId: s.supplier.id,
        settings: {},
        createdBy: s.owner.user.id,
      },
      {
        id: converted,
        branchId: s.branch.id,
        supplierId: s.supplier.id,
        status: "cancelled",
        settings: {},
        createdBy: s.owner.user.id,
      },
    ]);
    await db
      .insert(orderProposalLines)
      .values([
        line(open, 1, "auto"),
        line(open, 2, "rejected", s.soap.variant.id),
        line(converted, 1, "auto"),
      ]);
    const plan = await get(s.portal, "/order-plan");
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    expect(plan.body.data.proposals).toMatchObject([
      {
        id: open,
        branch: { id: s.branch.id },
        totalQtyMilli: 12_000,
        lines: [
          {
            lineNo: 1,
            variant: { id: s.oil.variant.id, supplierSku: "OIL-5L" },
            qtyMilli: 12_000,
            decision: "auto",
            leadTimeDays: 3,
          },
        ],
      },
    ]);
  });

  it("lets only supplier.portal.manage share the forecast (D-211)", async () => {
    const s = await insightScene();
    const buyer = await staff(s.branch.id, ["supplier.view", "supplier.manage"]);
    const created = await request(app)
      .post("/api/v1/suppliers")
      .set(buyer.headers)
      .send({ id: newId(), name: `Shared ${s.tag}`, portalShareForecast: true });
    expect(created.status, JSON.stringify(created.body)).toBe(403);
    const changed = await request(app)
      .patch(`/api/v1/suppliers/${s.supplier.id}`)
      .set(buyer.headers)
      .send({ portalShareForecast: true });
    expect(changed.status).toBe(403);
  });
});
