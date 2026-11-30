import { type PosCatalogDto } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { categories, priceChanges } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildBranch, buildProduct } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";

const app = createApp();

async function scene() {
  const branch = await buildBranch(db);
  const other = await buildBranch(db);
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const manager = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
  const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
  return { branch, other, owner, manager, cashier };
}

async function catalogItem(headers: Record<string, string>, variantId: string) {
  const catalog: PosCatalogDto = (await request(app).get("/api/v1/pos/catalog").set(headers)).body
    .data;
  return catalog.items.find((item) => item.variantId === variantId);
}

describe("government prices (PRC-10)", () => {
  it("records a maximum price that reaches the counter, once per date, and withdraws it", async () => {
    const { owner, cashier } = await scene();
    const oil = await buildProduct(db, { variant: { pricePaisa: 18_500 } });
    const body = {
      id: newId(),
      variantId: oil.variant.id,
      maxPricePaisa: 17_500,
      effectiveFrom: "2026-01-01",
      reference: "Commerce ministry order 2026/14",
    };
    expect(
      (await request(app).post("/api/v1/government-prices").set(cashier.headers).send(body)).status,
    ).toBe(403);
    const created = await request(app)
      .post("/api/v1/government-prices")
      .set(owner.headers)
      .send(body);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      maxPricePaisa: 17_500,
      isActive: true,
      variant: { id: oil.variant.id, sku: oil.variant.sku },
    });
    expect(
      (await request(app).post("/api/v1/government-prices").set(owner.headers).send(body)).status,
    ).toBe(200);
    const twice = await request(app)
      .post("/api/v1/government-prices")
      .set(owner.headers)
      .send({ ...body, id: newId() });
    expect(twice.status).toBe(409);
    expect((await catalogItem(cashier.headers, oil.variant.id))?.governmentMaxPricePaisa).toBe(
      17_500,
    );
    const listed = await request(app)
      .get(`/api/v1/government-prices?variantId=${oil.variant.id}`)
      .set(cashier.headers);
    // Counter staff may read the maxima (the price board shows them).
    expect(listed.body.data.map((row: { id: string }) => row.id)).toEqual([body.id]);

    const withdrawn = await request(app)
      .post(`/api/v1/government-prices/${body.id}/deactivate`)
      .set(owner.headers)
      .send({ reason: "Order withdrawn" });
    expect(withdrawn.body.data.isActive).toBe(false);
    expect(
      (await catalogItem(cashier.headers, oil.variant.id))?.governmentMaxPricePaisa ?? null,
    ).toBeNull();
  });
});

describe("purchase limits (PRC-20)", () => {
  it("sets, changes and lifts a limit for a branch or for all, within the manager's reach", async () => {
    const { branch, other, owner, manager, cashier } = await scene();
    const rice = await buildProduct(db, { variant: { pricePaisa: 6000 } });
    const put = (headers: Record<string, string>, body: object, branchId?: string) =>
      request(app)
        .put(`/api/v1/purchase-limits/${rice.variant.id}${branchId ? `?branchId=${branchId}` : ""}`)
        .set(headers)
        .send(body);
    expect((await put(cashier.headers, { limitMilli: 5000 }, branch.id)).status).toBe(403);
    const local = await put(
      manager.headers,
      { limitMilli: 5000, reason: "Flood shortage" },
      branch.id,
    );
    expect(local.status).toBe(200);
    expect(local.body.data).toMatchObject({
      limitMilli: 5000,
      period: "day",
      branch: { id: branch.id },
      isActive: true,
    });
    expect((await catalogItem(cashier.headers, rice.variant.id))?.purchaseLimitMilli).toBe(5000);
    // A branch-scoped manager can neither set a company-wide limit nor another branch's.
    expect((await put(manager.headers, { limitMilli: 3000 })).status).toBe(403);
    expect((await put(manager.headers, { limitMilli: 3000 }, other.id)).status).toBe(403);
    const everywhere = await put(owner.headers, { limitMilli: 10_000, period: "week" });
    expect(everywhere.body.data).toMatchObject({ branch: null, period: "week" });

    const changed = await put(manager.headers, { limitMilli: 2000, period: "bill" }, branch.id);
    expect(changed.body.data).toMatchObject({ id: local.body.data.id, limitMilli: 2000 });
    const listed = await request(app)
      .get(`/api/v1/purchase-limits?variantId=${rice.variant.id}`)
      .set(manager.headers);
    expect(listed.body.data).toHaveLength(2);
    const lifted = await put(manager.headers, { limitMilli: null }, branch.id);
    expect(lifted.body.data).toMatchObject({ isActive: false });
  });
});

describe("promotion exclusions (PRC-17) and the price list (PRC-11)", () => {
  it("marks excluded products and categories in the snapshot, and lists shelf prices", async () => {
    const { branch, owner, cashier } = await scene();
    const soap = await buildProduct(db, { variant: { pricePaisa: 4500, mrpPaisa: 5000 } });
    const salt = await buildProduct(db, { variant: { pricePaisa: 3000 } });
    expect((await catalogItem(cashier.headers, soap.variant.id))?.promotionExcluded).toBe(false);
    const excluded = await request(app)
      .patch(`/api/v1/products/${soap.product.id}`)
      .set(owner.headers)
      .send({ promotionExcluded: true });
    expect(excluded.status).toBe(200);
    expect(excluded.body.data.promotionExcluded).toBe(true);
    expect((await catalogItem(cashier.headers, soap.variant.id))?.promotionExcluded).toBe(true);
    await db
      .update(categories)
      .set({ promotionExcluded: true })
      .where(eq(categories.id, salt.product.categoryId));
    expect((await catalogItem(cashier.headers, salt.variant.id))?.promotionExcluded).toBe(true);

    const appliedAt = new Date("2026-11-20T04:00:00.000Z");
    await db.insert(priceChanges).values({
      id: newId(),
      variantId: soap.variant.id,
      branchId: null,
      oldPricePaisa: 4800,
      newPricePaisa: 4500,
      effectiveAt: appliedAt,
      status: "applied",
      appliedAt,
    });
    const list = await request(app)
      .get(`/api/v1/price-list?branchId=${branch.id}`)
      .set(owner.headers);
    expect(list.body.error ?? null).toBeNull();
    expect(list.body.data.branch).toMatchObject({ id: branch.id });
    const row = list.body.data.rows.find(
      (r: { variantId: string }) => r.variantId === soap.variant.id,
    );
    expect(row).toMatchObject({
      sku: soap.variant.sku,
      pricePaisa: 4500,
      priceSource: "base",
      mrpPaisa: 5000,
      priceChangedAt: appliedAt.toISOString(),
    });
    expect(Date.parse(list.body.data.lastUpdatedAt)).toBeGreaterThanOrEqual(appliedAt.getTime());
    const counter = await request(app).get("/api/v1/price-list").set(cashier.headers);
    expect(counter.status).toBe(200);
  });
});
