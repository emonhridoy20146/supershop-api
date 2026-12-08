import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import {
  priceChanges,
  supplierProducts,
  units,
  variantBranch,
  variantPacks,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildProduct, buildSupplier, systemRole } from "../../test/builders";
import { app, crmScene, newCustomer, sell } from "../crm/test-support";
import { openStock } from "../inventory/doc-test-helpers";

const URL = "/api/v1/order-proposals";

beforeAll(async () => {
  await systemRole(db, "cashier");
});

async function stockRule(
  branchId: string,
  variantId: string,
  supplierId: string,
  rule: { min: number; max?: number; lead: number; cost: number; packId?: string },
) {
  await db.insert(variantBranch).values({
    id: newId(),
    variantId,
    branchId,
    isListed: true,
    minQtyMilli: rule.min,
    maxQtyMilli: rule.max ?? null,
  });
  await db.insert(supplierProducts).values({
    id: newId(),
    supplierId,
    variantId,
    packId: rule.packId ?? null,
    leadTimeDays: rule.lead,
    isPreferred: true,
    lastCostPaisa: rule.cost,
  });
}

describe("buyer workbench (PUR-14, D-193)", () => {
  it("proposes orders, flags exceptions for review and drafts purchase orders", async () => {
    const world = await crmScene();
    const supplier = await buildSupplier(db);
    const tag = newId().slice(-6);
    const rice = await buildProduct(db, { name: `Rice ${tag}` });
    const soap = await buildProduct(db, { name: `Soap ${tag}` });
    const milk = await buildProduct(db, { name: `Milk ${tag}`, shelfLifeDays: 5 });
    await openStock(app, world.owner.headers, [
      { variantId: rice.variant.id, qtyMilli: 11_000, unitCostPaisa: 2000 },
      { variantId: soap.variant.id, qtyMilli: 2000, unitCostPaisa: 3500 },
      { variantId: milk.variant.id, qtyMilli: 11_000, unitCostPaisa: 5000 },
    ]);
    const customer = await newCustomer(world.owner.headers, { name: `Buyer ${tag}` });
    await sell(world.cashier.headers, customer, rice.variant.id, 10_000);
    await sell(world.cashier.headers, customer, milk.variant.id, 10_000);

    const [unit] = await db.select().from(units).limit(1);
    if (!unit) throw new Error("no unit");
    const packId = newId();
    await db
      .insert(variantPacks)
      .values({ id: packId, variantId: soap.variant.id, unitId: unit.id, factorMilli: 12_000 });
    await stockRule(world.branch.id, rice.variant.id, supplier.id, {
      min: 5000,
      lead: 2,
      cost: 2000,
    });
    await stockRule(world.branch.id, soap.variant.id, supplier.id, {
      min: 10_000,
      max: 40_000,
      lead: 3,
      cost: 3600,
      packId,
    });
    await stockRule(world.branch.id, milk.variant.id, supplier.id, {
      min: 5000,
      lead: 2,
      cost: 5000,
    });
    // Soap was marked down for near expiry this month.
    await db.insert(priceChanges).values({
      id: newId(),
      variantId: soap.variant.id,
      branchId: world.branch.id,
      oldPricePaisa: 10_000,
      newPricePaisa: 7000,
      effectiveAt: new Date(),
      appliedAt: new Date(),
      status: "applied",
      reason: "Near-expiry markdown",
      isMarkdown: true,
    });

    const notAllowed = await request(app)
      .post(URL)
      .set(world.cashier.headers)
      .send({ id: newId() });
    expect(notAllowed.status).toBe(403);
    const id = newId();
    const generated = await request(app)
      .post(URL)
      .set(world.owner.headers)
      .send({ id, branchId: world.branch.id });
    expect(generated.status, JSON.stringify(generated.body)).toBe(201);
    const byVariant = (variantId: string) =>
      generated.body.data.lines.find(
        (line: { variant: { id: string } }) => line.variant.id === variantId,
      );
    // Rice: 10 sold over 30 days = 0.333 a day; lead 2 + cover 7 + safety 2 days less the 1 held.
    expect(byVariant(rice.variant.id)).toMatchObject({
      variant: { id: rice.variant.id, saleType: "piece" },
      dailySalesMilli: 333,
      safetyStockMilli: 666,
      suggestedQtyMilli: 2663,
      // Rice is sold by the piece here: 3 whole bags.
      proposedQtyMilli: 3000,
      exceptions: [],
      decision: "auto",
      finalQtyMilli: 3000,
    });
    // Soap: up to the maximum in packs of 12 (48), less 10 % for the markdown, down to 36.
    expect(byVariant(soap.variant.id)).toMatchObject({
      suggestedQtyMilli: 48_000,
      markdowns: 1,
      feedbackBp: 1000,
      proposedQtyMilli: 36_000,
      exceptions: ["no_sales_history", "marked_down"],
      decision: "pending",
    });
    // Milk keeps 5 days: what sells in 3.5 days (0.333 × 3 = 0.999) is less than the 1 held.
    expect(byVariant(milk.variant.id)).toMatchObject({
      shelfLifeCapMilli: 0,
      proposedQtyMilli: 0,
      exceptions: ["shelf_life_capped"],
      decision: "pending",
    });
    expect(generated.body.data).toMatchObject({ lineCount: 3, exceptionCount: 2, pendingCount: 2 });
    const queue = await request(app)
      .get(`${URL}/${id}?exceptions=true`)
      .set(world.owner.headers)
      .expect(200);
    expect(queue.body.data.lines).toHaveLength(2);

    const early = await request(app).post(`${URL}/${id}/convert`).set(world.owner.headers);
    expect(early.body.error.details.rule).toBe("ORDER_PROPOSAL_PENDING");
    const lineOf = (variantId: string) => byVariant(variantId).lineNo as number;
    const noQty = await request(app)
      .post(`${URL}/${id}/lines/${lineOf(milk.variant.id)}/decision`)
      .set(world.owner.headers)
      .send({ decision: "accepted" });
    expect(noQty.status).toBe(400);
    await request(app)
      .post(`${URL}/${id}/lines/${lineOf(milk.variant.id)}/decision`)
      .set(world.owner.headers)
      .send({ decision: "rejected", note: "Enough milk until Friday" })
      .expect(200);
    const soapDecided = await request(app)
      .post(`${URL}/${id}/lines/${lineOf(soap.variant.id)}/decision`)
      .set(world.owner.headers)
      .send({ decision: "accepted", qtyMilli: 24_000 });
    expect(soapDecided.status, JSON.stringify(soapDecided.body)).toBe(200);
    expect(soapDecided.body.data.pendingCount).toBe(0);

    const converted = await request(app).post(`${URL}/${id}/convert`).set(world.owner.headers);
    expect(converted.status, JSON.stringify(converted.body)).toBe(200);
    expect(converted.body.data.status).toBe("converted");
    const orderIds = new Set(
      converted.body.data.lines.flatMap((line: { purchaseOrder: { id: string } | null }) =>
        line.purchaseOrder ? [line.purchaseOrder.id] : [],
      ),
    );
    expect(orderIds.size).toBe(1);
    const [orderId] = [...orderIds];
    const order = await request(app)
      .get(`/api/v1/purchase-orders/${String(orderId)}`)
      .set(world.owner.headers)
      .expect(200);
    expect(order.body.data).toMatchObject({ status: "draft", supplier: { id: supplier.id } });
    expect(
      order.body.data.lines.map((line: { variant: { id: string }; qtyMilli: number }) => [
        line.variant.id,
        line.qtyMilli,
      ]),
    ).toEqual(
      expect.arrayContaining([
        [rice.variant.id, 3000],
        [soap.variant.id, 24_000],
      ]),
    );
    const twice = await request(app).post(`${URL}/${id}/convert`).set(world.owner.headers);
    expect(twice.status).toBe(409);
  });
});
