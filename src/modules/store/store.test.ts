import { addBusinessDays, businessDateOf } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { deliverySlots, deliveryZones, orderEvents, orders } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch, buildProduct, systemRole, uniquePhone } from "../../test/builders";
import { actor, openStock } from "../inventory/doc-test-helpers";
import { devOutbox } from "../sms/provider";

const app = createApp();
type Headers = Record<string, string>;

beforeAll(async () => {
  await systemRole(db, "customer");
});
beforeEach(() => resetRateLimits());

/** A customer signed in by SMS code; returns the cookie header. */
async function shopper(): Promise<Headers> {
  const phone = uniquePhone();
  await request(app).post("/api/v1/auth/otp/request").send({ phone }).expect(202);
  const code = [...devOutbox()]
    .reverse()
    .find((sent) => sent.to === phone)
    ?.text.match(/\b(\d{6})\b/)?.[1];
  const res = await request(app)
    .post("/api/v1/auth/otp/verify")
    .send({ phone, code, name: "Shopper" });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const cookie = String(res.headers["set-cookie"]).split(";")[0] ?? "";
  // A browser sends its Origin with every state-changing request (CSRF check, docs/06 §5).
  return { Cookie: cookie, Origin: "http://localhost:3000" };
}

async function onlineShop() {
  const branch = await buildBranch(db);
  const owner = await actor({ roles: ["owner"] }, branch.id);
  for (const [key, value] of [
    ["online.enabled", true],
    ["online.stockBufferMilli", 1_000],
    ["online.lowStockMilli", 5_000],
  ] as const) {
    const res = await request(app)
      .put(`/api/v1/settings/${key}`)
      .set(owner.headers)
      .send({ value, branchId: branch.id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }
  const zoneId = newId();
  await db.insert(deliveryZones).values({
    id: zoneId,
    branchId: branch.id,
    name: "Sadar",
    areas: ["Sadar", "College Road"],
    postcodes: ["5700"],
    feePaisa: 5_000,
    minOrderPaisa: 10_000,
  });
  const tomorrow = addBusinessDays(businessDateOf(new Date()), 1);
  const slotId = newId();
  await db.insert(deliverySlots).values({
    id: slotId,
    branchId: branch.id,
    weekday: new Date(`${tomorrow}T00:00:00Z`).getUTCDay(),
    startTime: "18:00",
    endTime: "20:00",
    capacity: 1,
  });
  const slug = `oil-${newId().slice(-8)}`;
  const oil = await buildProduct(db, {
    name: "Soybean Oil 1L",
    slug,
    isOnline: true,
    vatRateBp: 1500,
    variant: { pricePaisa: 23_000 },
  });
  const hidden = await buildProduct(db, { isOnline: false, variant: { pricePaisa: 10_000 } });
  await openStock(app, owner.headers, [
    { variantId: oil.variant.id, qtyMilli: 6_000, unitCostPaisa: 18_000 },
    { variantId: hidden.variant.id, qtyMilli: 6_000, unitCostPaisa: 8_000 },
  ]);
  return { branch, owner, zoneId, slotId, tomorrow, oil, hidden, slug };
}

describe("storefront catalog (ONL-01, ONL-03, ONL-04)", () => {
  it("shows online branches, zones, slots and products with buffered stock", async () => {
    const shop = await onlineShop();
    const branches = await request(app).get("/api/v1/store/branches");
    expect(branches.status).toBe(200);
    expect(branches.body.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: shop.branch.id, pickup: true, zones: 1 }),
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
