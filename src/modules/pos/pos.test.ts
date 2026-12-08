import { priceCart, type PosCatalogDto } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import {
  bundleComponents,
  categories,
  governmentPrices,
  posEvents,
  priceTiers,
  purchaseLimits,
  terminals,
  variantBranch,
  variants,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import {
  buildBranch,
  buildCategory,
  buildProduct,
  buildRole,
  buildTerminal,
} from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";

const app = createApp();
const HOUR = 3_600_000;
const iso = (offset: number) => new Date(Date.now() + offset).toISOString();

async function scene() {
  const branch = await buildBranch(db);
  const other = await buildBranch(db);
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
  return { branch, other, owner, cashier };
}

async function promotion(headers: Record<string, string>, body: object) {
  const id = newId();
  const res = await request(app)
    .post("/api/v1/promotions")
    .set(headers)
    .send({
      id,
      name: `Promo ${id.slice(-4)}`,
      config: { type: "percent", percentBp: 1000 },
      startsAt: iso(-HOUR),
      ...body,
    });
  expect(res.status).toBe(201);
  return id;
}

describe("POS catalog (3.8)", () => {
  it("sends the branch's SKUs with every price the engine needs, and promotions in reach", async () => {
    const { branch, other, owner, cashier } = await scene();
    const tobacco = await buildCategory(db, { pointsExcluded: true });
    const cigarettes = await buildProduct(db, {
      categoryId: tobacco.id,
      variant: { pricePaisa: 3000, barcode: `89${Date.now()}`.slice(0, 13) },
    });
    const rice = await buildProduct(db, { variant: { pricePaisa: 9000, mrpPaisa: 9500 } });
    const formula = await buildProduct(db, { restrictedClass: "infant_formula" });
    const hidden = await buildProduct(db);
    const combo = await buildProduct(db, { variant: { pricePaisa: 11_000 } });
    await db.insert(variantBranch).values([
      { id: newId(), variantId: rice.variant.id, branchId: branch.id, pricePaisa: 8800 },
      { id: newId(), variantId: hidden.variant.id, branchId: branch.id, isListed: false },
    ]);
    await db
      .insert(priceTiers)
      .values({ id: newId(), variantId: rice.variant.id, minQtyMilli: 10_000, pricePaisa: 8500 });
    await db.insert(governmentPrices).values([
      {
        id: newId(),
        variantId: rice.variant.id,
        maxPricePaisa: 9200,
        effectiveFrom: "2026-01-01",
        reference: "Order 1",
      },
      {
        id: newId(),
        variantId: rice.variant.id,
        maxPricePaisa: 9000,
        effectiveFrom: "2099-01-01",
        reference: "Later",
      },
    ]);
    await db.insert(purchaseLimits).values([
      { id: newId(), variantId: rice.variant.id, limitMilli: 10_000, period: "day" },
      {
        id: newId(),
        variantId: rice.variant.id,
        branchId: branch.id,
        limitMilli: 5000,
        period: "week",
      },
    ]);
    await db.insert(bundleComponents).values([
      {
        id: newId(),
        bundleVariantId: combo.variant.id,
        componentVariantId: rice.variant.id,
        qtyMilli: 1000,
      },
      {
        id: newId(),
        bundleVariantId: combo.variant.id,
        componentVariantId: cigarettes.variant.id,
        qtyMilli: 1000,
      },
    ]);
    const running = await promotion(owner.headers, {
      branchIds: [branch.id],
      targets: [{ type: "variant", id: rice.variant.id }],
      limits: { campaignBudgetPaisa: 100_000 },
    });
    const soon = await promotion(owner.headers, {
      startsAt: iso(3 * 24 * HOUR),
      targets: [{ type: "variant", id: rice.variant.id }],
    });
    const tooLate = await promotion(owner.headers, {
      startsAt: iso(10 * 24 * HOUR),
      targets: [{ type: "variant", id: rice.variant.id }],
    });
    const elsewhere = await promotion(owner.headers, {
      branchIds: [other.id],
      targets: [{ type: "variant", id: rice.variant.id }],
    });

    const res = await request(app).get("/api/v1/pos/catalog").set(cashier.headers);
    expect(res.status).toBe(200);
    const catalog: PosCatalogDto = res.body.data;
    const bySku = new Map(catalog.items.map((item) => [item.variantId, item]));
    expect(bySku.has(hidden.variant.id)).toBe(false);
    expect(bySku.get(rice.variant.id)).toMatchObject({
      basePricePaisa: 9000,
      branchPricePaisa: 8800,
      mrpPaisa: 9500,
      governmentMaxPricePaisa: 9200,
      tiers: [{ minQtyMilli: 10_000, pricePaisa: 8500 }],
      purchaseLimitMilli: 5000,
      discountRestricted: false,
      pointsExcluded: false,
      status: "active",
      bundle: null,
    });
    expect(bySku.get(rice.variant.id)).not.toHaveProperty("onHandMilli");
    expect(bySku.get(cigarettes.variant.id)).toMatchObject({
      pointsExcluded: true,
      categoryIds: [tobacco.id],
    });
    expect(bySku.get(cigarettes.variant.id)?.barcodes).toHaveLength(1);
    expect(bySku.get(formula.variant.id)?.discountRestricted).toBe(true);
    expect(bySku.get(combo.variant.id)?.bundle?.components).toHaveLength(2);
    const promoIds = catalog.promotions.map((p) => p.id);
    expect(promoIds).toEqual(expect.arrayContaining([running, soon]));
    expect(promoIds).not.toContain(tooLate);
    expect(promoIds).not.toContain(elsewhere);
    expect(catalog.promotions.find((p) => p.id === running)).toMatchObject({
      remainingBudgetPaisa: 100_000,
      remainingUses: null,
      branchIds: [branch.id],
    });
    expect(catalog.rules).toMatchObject({
      vatRegistered: false,
      cashRoundingStepPaisa: 100,
      discountLimits: { lineBp: 0, billBp: 0 },
      loyalty: null,
    });

    // The engine prices a cart straight from the snapshot: 2 kg rice at the branch price, 10 % off.
    const priced = priceCart(
      {
        branchId: branch.id,
        channel: "pos",
        at: new Date().toISOString(),
        lines: [{ id: newId(), variantId: rice.variant.id, qtyMilli: 2000 }],
      },
      { items: catalog.items, promotions: catalog.promotions },
      catalog.rules,
    );
    expect(priced.lines[0]).toMatchObject({
      unitPricePaisa: 8800,
      lineDiscountPaisa: 1760,
      promotionId: running,
    });
    expect(priced.totals.netPaisa).toBe(15_840);

    // Unchanged → 304; a price change → a new version.
    const etag = res.headers.etag;
    expect(
      (
        await request(app)
          .get("/api/v1/pos/catalog")
          .set({ ...cashier.headers, "If-None-Match": etag })
      ).status,
    ).toBe(304);
    await db.update(variants).set({ pricePaisa: 9100 }).where(eq(variants.id, rice.variant.id));
    const changed = await request(app)
      .get("/api/v1/pos/catalog")
      .set({ ...cashier.headers, "If-None-Match": etag });
    expect(changed.status).toBe(200);
    expect(changed.headers.etag).not.toBe(etag);
    await db.update(categories).set({ pointsExcluded: false }).where(eq(categories.id, tobacco.id));
  });

  it("gives each user their own discount limits and keeps stock to stock viewers", async () => {
    const { branch, owner } = await scene();
    const generous = await buildRole(db, {
      permissions: ["pos.access", "stock.view"],
      maxLineDiscountBp: 500,
      maxBillDiscountBp: 300,
      maxBillDiscountPaisa: 20_000,
    });
    const capped = await buildRole(db, {
      permissions: ["pos.access"],
      maxLineDiscountBp: 200,
      maxLineDiscountPaisa: 5000,
    });
    const seller = await actor({ roles: [generous, capped], branchIds: [branch.id] }, branch.id);
    const product = await buildProduct(db);
    const res = await request(app).get("/api/v1/pos/catalog").set(seller.headers);
    expect(res.body.data.rules.discountLimits).toEqual({
      lineBp: 500,
      billBp: 300,
      linePaisa: null,
      billPaisa: 20_000,
    });
    const item = res.body.data.items.find(
      (i: { variantId: string }) => i.variantId === product.variant.id,
    );
    expect(item.onHandMilli).toBe(0);
    expect((await request(app).get("/api/v1/pos/catalog").set(owner.headers)).status).toBe(200);
  });

  it("looks up a coupon and the customer as the engine sees them", async () => {
    const { owner, cashier } = await scene();
    const rice = await buildProduct(db);
    const promotionId = await promotion(owner.headers, {
      couponOnly: true,
      targets: [{ type: "variant", id: rice.variant.id }],
    });
    await request(app)
      .post("/api/v1/coupons")
      .set(owner.headers)
      .send({ id: newId(), code: "EID-25", promotionId, maxUses: 3, minBillPaisa: 50_000 })
      .expect(201);
    const coupon = await request(app).get("/api/v1/pos/coupons/eid-25").set(cashier.headers);
    expect(coupon.body.data).toMatchObject({
      code: "EID-25",
      promotionId,
      minBillPaisa: 50_000,
      remainingUses: 3,
      requiresCustomer: false,
      isActive: true,
    });
    expect((await request(app).get("/api/v1/pos/coupons/NOPE").set(cashier.headers)).status).toBe(
      404,
    );

    const created = await request(app)
      .post("/api/v1/customers")
      .set(cashier.headers)
      .send({ id: newId(), name: "Member" });
    const customer = await request(app)
      .get(`/api/v1/pos/customers/${created.body.data.id}`)
      .set(cashier.headers);
    expect(customer.body.data).toMatchObject({
      id: created.body.data.id,
      groupId: null,
      pointsBalance: 0,
      creditAvailablePaisa: null,
      purchasedMilli: {},
    });
  });
});

describe("counter set-up for the POS (CAT-06, task 3.13)", () => {
  it("lists the branch's active counters to cashiers, and sends scale codes and formats", async () => {
    const { branch, other, owner, cashier } = await scene();
    const till = await buildTerminal(db, { branchId: branch.id });
    const closed = await buildTerminal(db, { branchId: branch.id });
    await db.update(terminals).set({ isActive: false }).where(eq(terminals.id, closed.id));
    await buildTerminal(db, { branchId: other.id });
    const listed = await request(app).get("/api/v1/pos/terminals").set(cashier.headers);
    expect(listed.status).toBe(200);
    expect(listed.body.data).toEqual([
      { id: till.id, code: till.code, name: till.name, type: till.type },
    ]);
    expect(Object.keys(listed.body.data[0]).sort()).toEqual(["code", "id", "name", "type"]);

    const cheese = await buildProduct(db, { saleType: "weight", variant: { pricePaisa: 90_000 } });
    const code = String(10_000 + (Date.now() % 89_999));
    const set = await request(app)
      .patch(`/api/v1/variants/${cheese.variant.id}`)
      .set(owner.headers)
      .send({ scaleCode: code });
    expect(set.status).toBe(200);
    expect(set.body.data.scaleCode).toBe(code);
    const other2 = await buildProduct(db, { saleType: "weight" });
    const twice = await request(app)
      .patch(`/api/v1/variants/${other2.variant.id}`)
      .set(owner.headers)
      .send({ scaleCode: code });
    expect(twice.status).toBe(409);
    expect(twice.body.error.details).toMatchObject({ field: "scaleCode" });

    const catalog: PosCatalogDto = (
      await request(app).get("/api/v1/pos/catalog").set(cashier.headers)
    ).body.data;
    expect(catalog.items.find((item) => item.variantId === cheese.variant.id)?.scaleCode).toBe(
      code,
    );
    expect(catalog.scaleFormats).toEqual([{ prefix: "2", valueKind: "weight" }]);
    expect(catalog.changeCredit).toEqual({ enabled: true, maxPaisa: 2000 });
  });
});

describe("counter activity (POS-02, POS-21)", () => {
  it("keeps cancelled bills and removed lines with who, where and why, for managers", async () => {
    const { branch, other, cashier } = await scene();
    const manager = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
    const stranger = await actor({ roles: ["manager"], branchIds: [other.id] }, other.id);
    const soap = await buildProduct(db, { variant: { pricePaisa: 3333 } });
    const cartId = newId();
    const removed = {
      id: newId(),
      type: "line_removed",
      occurredAt: new Date(Date.now() - 60_000).toISOString(),
      cartId,
      lines: [{ variantId: soap.variant.id, qtyMilli: 1500, unitPricePaisa: 3333 }],
      reason: "Customer changed their mind",
    };
    const cancelled = {
      ...removed,
      id: newId(),
      type: "bill_cancelled",
      occurredAt: new Date().toISOString(),
      lines: [{ variantId: soap.variant.id, qtyMilli: 3000, unitPricePaisa: 3333 }],
      reason: "Card declined, customer left",
    };
    const sent = await request(app)
      .post("/api/v1/pos/events")
      .set(cashier.headers)
      .send({ events: [removed, cancelled] });
    expect(sent.status).toBe(201);
    expect(sent.body.data).toMatchObject([
      {
        id: removed.id,
        type: "line_removed",
        cartId,
        cashier: { id: cashier.id },
        branch: { id: branch.id },
        // 1.5 × ৳33.33 = ৳49.995 → ৳50.00 (half-up), worked out by the server.
        lines: [{ variant: { id: soap.variant.id, sku: soap.variant.sku }, amountPaisa: 5000 }],
        amountPaisa: 5000,
      },
      { id: cancelled.id, type: "bill_cancelled", amountPaisa: 9999 },
    ]);
    // Sending the batch again (an offline counter retrying) records nothing twice.
    const again = await request(app)
      .post("/api/v1/pos/events")
      .set(cashier.headers)
      .send({ events: [removed] });
    expect(again.status).toBe(201);
    expect(await db.select().from(posEvents).where(eq(posEvents.cartId, cartId))).toHaveLength(2);
    // The record cannot be changed afterwards.
    await expect(
      db.update(posEvents).set({ reason: "x" }).where(eq(posEvents.id, removed.id)),
    ).rejects.toThrow();

    expect((await request(app).get("/api/v1/pos/events").set(cashier.headers)).status).toBe(403);
    const listed = await request(app)
      .get(`/api/v1/pos/events?cashierId=${cashier.id}&type=line_removed`)
      .set(manager.headers);
    expect(listed.status).toBe(200);
    expect(listed.body.data.map((event: { id: string }) => event.id)).toEqual([removed.id]);
    expect(listed.body.meta).toMatchObject({ total: 1 });
    const theirs = await request(app)
      .get(`/api/v1/pos/events?cashierId=${cashier.id}`)
      .set(stranger.headers);
    expect(theirs.body.data).toEqual([]);

    const future = await request(app)
      .post("/api/v1/pos/events")
      .set(cashier.headers)
      .send({
        events: [
          { ...removed, id: newId(), occurredAt: new Date(Date.now() + 3_600_000).toISOString() },
        ],
      });
    expect(future.status).toBe(400);
  });
});

describe("tobacco at the counter (CAT-21)", () => {
  it("blocks single sticks, and every tobacco SKU at a branch near a school", async () => {
    const { branch, owner, cashier } = await scene();
    const cigarettes = await buildProduct(db, {
      restrictedClass: "tobacco",
      variant: { pricePaisa: 36_000 },
    });
    const itemOf = async () => {
      const catalog: PosCatalogDto = (
        await request(app).get("/api/v1/pos/catalog").set(cashier.headers)
      ).body.data;
      return catalog.items.find((item) => item.variantId === cigarettes.variant.id);
    };
    // No pack size yet: treated as a single stick.
    expect((await itemOf())?.saleBlockedReason).toMatch(/Single sticks/);
    // D-159 (Q-CAT21): packs of 10 at least, by default.
    await request(app)
      .patch(`/api/v1/variants/${cigarettes.variant.id}`)
      .set(owner.headers)
      .send({ contentCount: 5 })
      .expect(200);
    expect((await itemOf())?.saleBlockedReason).toMatch(/at least 10/);
    const packed = await request(app)
      .patch(`/api/v1/variants/${cigarettes.variant.id}`)
      .set(owner.headers)
      .send({ contentCount: 20 });
    expect(packed.body.data.contentCount).toBe(20);
    expect((await itemOf())?.saleBlockedReason ?? null).toBeNull();

    const flagged = await request(app)
      .patch(`/api/v1/branches/${branch.id}`)
      .set(owner.headers)
      .send({ nearSensitiveSite: "school" });
    expect(flagged.status).toBe(200);
    expect(flagged.body.data.nearSensitiveSite).toBe("school");
    expect((await itemOf())?.saleBlockedReason).toMatch(/near a school/);
  });
});
