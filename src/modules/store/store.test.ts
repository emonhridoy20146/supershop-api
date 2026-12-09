import { eq } from "drizzle-orm";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { orderEvents, orders, products, users } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch, systemRole } from "../../test/builders";
import { openStock } from "../inventory/doc-test-helpers";
import { onlineShop, shopper } from "./test-support";

const app = createApp();

beforeAll(async () => {
  await systemRole(db, "customer");
});
beforeEach(() => resetRateLimits());

describe("storefront catalog (ONL-01, ONL-03, ONL-04)", () => {
  it("shows online branches, zones, slots and products with buffered stock", async () => {
    const shop = await onlineShop();
    const branches = await request(app).get("/api/v1/store/branches");
    expect(branches.status).toBe(200);
    expect(branches.body.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: shop.branch.id,
          pickup: true,
          zones: 1,
          courier: false,
          courierFeeInsidePaisa: expect.any(Number),
          courierFeeOutsidePaisa: expect.any(Number),
        }),
      ]),
    );
    const zones = await request(app).get("/api/v1/store/zones").query({ branchId: shop.branch.id });
    expect(zones.body.data).toEqual([expect.objectContaining({ name: "Sadar", feePaisa: 5_000 })]);
    const matched = await request(app)
      .get("/api/v1/store/zones/match")
      .query({ area: " college  road " });
    expect(matched.body.data).toMatchObject({ id: shop.zoneId, branchId: shop.branch.id });
    const slots = await request(app).get("/api/v1/store/slots").query({ branchId: shop.branch.id });
    expect(slots.body.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          slotId: shop.slotId,
          date: shop.tomorrow,
          startTime: "18:00",
          remaining: 1,
        }),
      ]),
    );

    const list = await request(app)
      .get("/api/v1/store/catalog/products")
      .query({ branchId: shop.branch.id, q: "Soybean" });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.data).toEqual([
      expect.objectContaining({
        slug: shop.slug,
        variant: expect.objectContaining({
          pricePaisa: 23_000,
          // 6 on hand less the 1 kept back: "only 5 left".
          stock: { state: "low", availableMilli: 5_000 },
        }),
      }),
    ]);
    const page = await request(app)
      .get(`/api/v1/store/catalog/products/${shop.slug}`)
      .query({ branchId: shop.branch.id });
    expect(page.status).toBe(200);
    expect(page.body.data.variants).toHaveLength(1);
    const everything = await request(app)
      .get("/api/v1/store/catalog/products")
      .query({ branchId: shop.branch.id, pageSize: 60 });
    expect(everything.body.data.map((row: { productId: string }) => row.productId)).not.toContain(
      shop.hidden.product.id,
    );

    // A branch that does not sell online is not there.
    const offline = await buildBranch(db);
    expect(
      (await request(app).get("/api/v1/store/zones").query({ branchId: offline.id })).status,
    ).toBe(404);
  });
});

describe("cart and checkout (ONL-02, ONL-04, ONL-11)", () => {
  it("prices the cart on the server, places the order once and holds its stock", async () => {
    const shop = await onlineShop();
    const customer = await shopper();
    const address = { line: "12 College Road", area: "Sadar", landmark: "Near the mosque" };

    const hidden = await request(app)
      .put("/api/v1/store/cart")
      .set(customer)
      .send({
        branchId: shop.branch.id,
        lines: [{ variantId: shop.hidden.variant.id, qtyMilli: 1000 }],
      });
    expect(hidden.status, JSON.stringify(hidden.body)).toBe(400);
    const cart = await request(app)
      .put("/api/v1/store/cart")
      .set(customer)
      .send({
        branchId: shop.branch.id,
        lines: [{ variantId: shop.oil.variant.id, qtyMilli: 2_000 }],
      });
    expect(cart.status, JSON.stringify(cart.body)).toBe(200);
    expect(cart.body.data).toMatchObject({ subtotalPaisa: 46_000, lines: [{ available: true }] });

    const quote = (body: object) =>
      request(app)
        .post("/api/v1/store/checkout/quote")
        .set(customer)
        .send({ branchId: shop.branch.id, fulfilment: "delivery", ...body });
    const noSlot = await quote({ address });
    expect(noSlot.body.data.problems.map((p: { code: string }) => p.code)).toEqual([
      "slot_required",
    ]);
    const far = await quote({
      address: { line: "x", area: "Elsewhere" },
      slotId: shop.slotId,
      slotDate: shop.tomorrow,
    });
    expect(far.body.data.problems.map((p: { code: string }) => p.code)).toContain(
      "zone_not_served",
    );
    const good = await quote({ address, slotId: shop.slotId, slotDate: shop.tomorrow });
    expect(good.status, JSON.stringify(good.body)).toBe(200);
    expect(good.body.data).toMatchObject({
      canPlace: true,
      subtotalPaisa: 46_000,
      deliveryFeePaisa: 5_000,
      totalPaisa: 51_000,
      zone: { id: shop.zoneId },
      slot: { slotId: shop.slotId },
    });

    const id = newId();
    const body = {
      id,
      branchId: shop.branch.id,
      fulfilment: "delivery",
      address,
      slotId: shop.slotId,
      slotDate: shop.tomorrow,
      note: "Call before coming",
    };
    const placed = await request(app).post("/api/v1/store/checkout").set(customer).send(body);
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    expect(placed.body.data).toMatchObject({
      id,
      status: "placed",
      totalPaisa: 51_000,
      deliveryFeePaisa: 5_000,
      items: [{ variantId: shop.oil.variant.id, qtyMilli: 2_000, unitPricePaisa: 23_000 }],
      slot: { startTime: "18:00", endTime: "20:00" },
    });
    expect(placed.body.data.number).toMatch(/ORD/);
    expect(
      (await request(app).post("/api/v1/store/checkout").set(customer).send(body)).status,
    ).toBe(200);
    const [row] = await db.select().from(orders).where(eq(orders.id, id));
    expect(row).toMatchObject({ source: "web", paymentMethod: "cod", contactName: "Shopper" });
    expect(await db.$count(orderEvents, eq(orderEvents.orderId, id))).toBe(1);
    expect((await request(app).get("/api/v1/store/cart").set(customer)).body.data.lines).toEqual(
      [],
    );

    // The order holds its two: three are offered now, and the slot is full.
    const after = await request(app)
      .get(`/api/v1/store/catalog/products/${shop.slug}`)
      .query({ branchId: shop.branch.id });
    expect(after.body.data.variants[0].stock).toEqual({ state: "low", availableMilli: 3_000 });

    const second = await shopper();
    await request(app)
      .put("/api/v1/store/cart")
      .set(second)
      .send({
        branchId: shop.branch.id,
        lines: [{ variantId: shop.oil.variant.id, qtyMilli: 4_000 }],
      })
      .expect(200);
    const blocked = await request(app)
      .post("/api/v1/store/checkout")
      .set(second)
      .send({ ...body, id: newId() });
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.details.rule).toBe("CHECKOUT_BLOCKED");
    expect(blocked.body.error.details.problems.map((p: { code: string }) => p.code).sort()).toEqual(
      ["out_of_stock", "slot_full"],
    );
    // Pickup needs no zone or slot; three are still too few for four.
    const pickup = await request(app)
      .post("/api/v1/store/checkout/quote")
      .set(second)
      .send({ branchId: shop.branch.id, fulfilment: "pickup" });
    expect(pickup.body.data.problems.map((p: { code: string }) => p.code)).toEqual([
      "out_of_stock",
    ]);

    // Another customer's order is not found; staff cannot use the customer cart.
    expect((await request(app).get(`/api/v1/store/orders/${id}`).set(second)).status).toBe(404);
    expect((await request(app).get(`/api/v1/store/orders/${id}`).set(customer)).status).toBe(200);
    expect((await request(app).get("/api/v1/store/cart").set(shop.owner.headers)).status).toBe(403);
  });
});

describe("saved addresses and the app's cart lines (APP-03, 10.4, D-260)", () => {
  it("keeps the customer's own addresses, checks out with one, and gives cart lines their product", async () => {
    const shop = await onlineShop();
    const customer = await shopper();
    const id = newId();
    const body = {
      id,
      label: "Home",
      isDefault: true,
      address: {
        line: "12 College Road",
        area: "Sadar",
        district: "Sirajganj",
        postcode: "5700",
        landmark: "Near the mosque",
        location: { lat: 24.45, lng: 89.7 },
      },
    };
    const added = await request(app).post("/api/v1/store/addresses").set(customer).send(body);
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(added.body.data).toMatchObject({
      id,
      label: "Home",
      isDefault: true,
      address: body.address,
    });
    // A retry is the same address.
    expect(
      (await request(app).post("/api/v1/store/addresses").set(customer).send(body)).status,
    ).toBe(200);
    const work = await request(app)
      .post("/api/v1/store/addresses")
      .set(customer)
      .send({
        ...body,
        id: newId(),
        label: "Work",
        isDefault: false,
        address: { line: "Shop 4", area: "Sadar" },
      });
    expect(work.status).toBe(201);
    const moved = await request(app)
      .patch(`/api/v1/store/addresses/${work.body.data.id}`)
      .set(customer)
      .send({ isDefault: true });
    expect(moved.body.data.isDefault).toBe(true);
    const list = await request(app).get("/api/v1/store/addresses").set(customer);
    expect(list.body.data.map((a: { label: string }) => a.label)).toEqual(["Work", "Home"]);
    // Another customer cannot see or use them.
    const other = await shopper();
    expect((await request(app).get("/api/v1/store/addresses").set(other)).body.data).toEqual([]);

    const cart = await request(app)
      .put("/api/v1/store/cart")
      .set(customer)
      .send({
        branchId: shop.branch.id,
        lines: [{ variantId: shop.oil.variant.id, qtyMilli: 1_000 }],
      });
    expect(cart.body.data.lines[0]).toMatchObject({
      productId: shop.oil.product.id,
      slug: shop.slug,
      saleType: "piece",
    });
    const quote = await request(app).post("/api/v1/store/checkout/quote").set(customer).send({
      branchId: shop.branch.id,
      fulfilment: "delivery",
      addressId: id,
      slotId: shop.slotId,
      slotDate: shop.tomorrow,
    });
    expect(quote.status, JSON.stringify(quote.body)).toBe(200);
    expect(quote.body.data.problems).toEqual([]);
    const stranger = await request(app)
      .post("/api/v1/store/checkout/quote")
      .set(other)
      .send({ branchId: shop.branch.id, fulfilment: "delivery", addressId: id });
    expect(stranger.status).toBe(404);

    expect((await request(app).delete(`/api/v1/store/addresses/${id}`).set(customer)).status).toBe(
      204,
    );
    expect(
      (await request(app).get("/api/v1/store/addresses").set(customer)).body.data,
    ).toHaveLength(1);
  });
});

describe("the customer's own points and credit statement (APP-05, D-261)", () => {
  it("shows only the caller's points history, newest first, and their own credit statement", async () => {
    const shop = await onlineShop();
    const customer = await shopper();
    const me = await request(app).get("/api/v1/auth/me").set(customer);
    const [account] = await db.select().from(users).where(eq(users.id, me.body.data.user.id));
    const customerId = account?.customerId ?? "";
    for (const points of [50, -20]) {
      const adjusted = await request(app)
        .post(`/api/v1/customers/${customerId}/points/adjust`)
        .set(shop.owner.headers)
        .send({ id: newId(), points, reason: "Welcome bonus" });
      expect(adjusted.status, JSON.stringify(adjusted.body)).toBe(201);
    }
    const history = await request(app).get("/api/v1/store/points?pageSize=1").set(customer);
    expect(history.status, JSON.stringify(history.body)).toBe(200);
    expect(history.body.meta).toMatchObject({ total: 2 });
    expect(history.body.data).toEqual([
      expect.objectContaining({ kind: "adjust", points: -20, balanceAfter: 30, source: null }),
    ]);
    expect(JSON.stringify(history.body.data)).not.toContain("Welcome bonus");
    const other = await shopper();
    expect((await request(app).get("/api/v1/store/points").set(other)).body.data).toEqual([]);

    // No credit account yet: nothing to show.
    expect((await request(app).get("/api/v1/store/credit/statement").set(customer)).status).toBe(
      404,
    );
    const opened = await request(app)
      .post("/api/v1/credit-accounts")
      .set(shop.owner.headers)
      .send({ customerId, limitPaisa: 500_000, reason: "Regular customer" });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    const statement = await request(app).get("/api/v1/store/credit/statement").set(customer);
    expect(statement.status, JSON.stringify(statement.body)).toBe(200);
    expect(statement.body.data.customer).toMatchObject({ id: customerId });
    const pdf = await request(app).get("/api/v1/store/credit/statement.pdf").set(customer);
    expect(pdf.status).toBe(200);
    expect(pdf.headers["content-type"]).toContain("application/pdf");
    expect((await request(app).get("/api/v1/store/credit/statement").set(other)).status).toBe(404);
  });
});

describe("offers (APP-02, D-262)", () => {
  it("lists the products an online promotion touches, and the promotions running now", async () => {
    const shop = await onlineShop();
    const before = await request(app).get(
      `/api/v1/store/catalog/products?branchId=${shop.branch.id}&onOffer=true`,
    );
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    expect(before.body.data).toEqual([]);
    const promotionId = newId();
    const created = await request(app)
      .post("/api/v1/promotions")
      .set(shop.owner.headers)
      .send({
        id: promotionId,
        name: "Oil week",
        description: "10% off cooking oil",
        config: { type: "percent", percentBp: 1000 },
        targets: [{ type: "variant", id: shop.oil.variant.id }],
        startsAt: new Date(Date.now() - 60_000).toISOString(),
      });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const list = await request(app).get(
      `/api/v1/store/catalog/products?branchId=${shop.branch.id}&onOffer=true`,
    );
    expect(list.body.data.map((card: { productId: string }) => card.productId)).toEqual([
      shop.oil.product.id,
    ]);
    expect(list.body.meta).toMatchObject({ total: 1 });
    const offers = await request(app).get(`/api/v1/store/offers?branchId=${shop.branch.id}`);
    expect(offers.status).toBe(200);
    expect(offers.body.data).toEqual([
      expect.objectContaining({
        promotionId,
        name: "Oil week",
        description: "10% off cooking oil",
        products: [expect.objectContaining({ productId: shop.oil.product.id })],
      }),
    ]);
  });
});

describe("the customer names themselves (APP-01, D-263)", () => {
  it("replaces the auto name, and refuses an empty one", async () => {
    const customer = await shopper();
    const renamed = await request(app)
      .patch("/api/v1/store/account")
      .set(customer)
      .send({ name: "Rahima Begum" });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body.data.customer.name).toBe("Rahima Begum");
    expect(
      (await request(app).get("/api/v1/store/account").set(customer)).body.data.customer.name,
    ).toBe("Rahima Begum");
    const empty = await request(app)
      .patch("/api/v1/store/account")
      .set(customer)
      .send({ name: " " });
    expect(empty.status).toBe(400);
  });
});

describe("catalogue changes for the app's cache (APP-08, D-264)", () => {
  it("starts with a full load, then gives only the variants that moved", async () => {
    const shop = await onlineShop();
    const changes = (since: number) =>
      request(app).get(`/api/v1/store/catalog/changes?branchId=${shop.branch.id}&since=${since}`);
    const first = await changes(0);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data).toMatchObject({ fullResync: true, variants: [], hasMore: false });
    let cursor: number = first.body.data.nextCursor;
    // The safe horizon moves once the writes before it have committed.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await changes(cursor);

    await openStock(app, shop.owner.headers, [
      { variantId: shop.oil.variant.id, qtyMilli: 3_000, unitCostPaisa: 18_000 },
    ]);
    const settle = async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      await changes(cursor);
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      return changes(cursor);
    };
    const moved = await settle();
    expect(moved.body.data.fullResync).toBe(false);
    expect(
      moved.body.data.variants.map((v: { variant: { id: string } }) => v.variant.id),
    ).toContain(shop.oil.variant.id);
    expect(moved.body.data.nextCursor).toBeGreaterThan(cursor);
    cursor = moved.body.data.nextCursor;

    // Taken off the online shop: the app drops it.
    await db.update(products).set({ isOnline: false }).where(eq(products.id, shop.oil.product.id));
    const hidden = await settle();
    expect(hidden.body.data.removed).toContain(shop.oil.variant.id);
  });
});
