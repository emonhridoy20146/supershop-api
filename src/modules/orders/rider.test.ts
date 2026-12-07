import {
  addBusinessDays,
  businessDateStart,
  priceCart,
  type PosCatalogDto,
} from "@supershop/shared";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import {
  branches,
  deliverySlots,
  orderScheduleRuns,
  orders,
  products,
  riderLocations,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildProduct, buildTerminal, systemRole } from "../../test/builders";
import { actor, openStock } from "../inventory/doc-test-helpers";
import { runOne } from "../order-schedules/order-schedules.service";
import { devOutbox } from "../sms/provider";
import { rebuildAffinities } from "../store/recommendations.service";
import { onlineShop, shopper, type Headers } from "../store/test-support";
import { purgeOldLocations } from "./rider.service";

const app = createApp();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

beforeAll(async () => {
  for (const role of ["customer", "picker", "delivery"] as const) await systemRole(db, role);
});
beforeEach(() => resetRateLimits());

const SHOP_PIN = { lat: 24.8949, lng: 91.8687 };
const NEAR = { lat: 24.8969, lng: 91.8707 };
const FAR = { lat: 24.9349, lng: 91.9087 };

async function world() {
  const shop = await onlineShop();
  await db.update(deliverySlots).set({ capacity: 20 }).where(eq(deliverySlots.id, shop.slotId));
  await db.update(branches).set({ location: SHOP_PIN }).where(eq(branches.id, shop.branch.id));
  const customer = await shopper();
  const picker = await actor({ roles: ["picker"], branchIds: [shop.branch.id] }, shop.branch.id);
  const rider = await actor({ roles: ["delivery"], branchIds: [shop.branch.id] }, shop.branch.id);
  const move = (headers: Headers, id: string, action: string, body: object = {}) =>
    request(app).post(`/api/v1/orders/${id}/${action}`).set(headers).send(body);
  const place = async (location?: { lat: number; lng: number }) => {
    await request(app)
      .put("/api/v1/store/cart")
      .set(customer)
      .send({
        branchId: shop.branch.id,
        lines: [{ variantId: shop.oil.variant.id, qtyMilli: 1_000 }],
      })
      .expect(200);
    const res = await request(app)
      .post("/api/v1/store/checkout")
      .set(customer)
      .send({
        id: newId(),
        branchId: shop.branch.id,
        fulfilment: "delivery",
        address: { line: "12 College Road", area: "Sadar", ...(location ? { location } : {}) },
        slotId: shop.slotId,
        slotDate: shop.tomorrow,
      });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data as { id: string; number: string };
  };
  /** Places, confirms, picks, packs, assigns to the rider and sends out. */
  const outForDelivery = async (location?: { lat: number; lng: number }) => {
    const order = await place(location);
    const confirmed = await move(shop.owner.headers, order.id, "confirm");
    await move(picker.headers, order.id, "start-picking").expect(200);
    await move(picker.headers, order.id, "pick", {
      lines: [{ itemId: confirmed.body.data.items[0].id, pickedMilli: 1_000 }],
    }).expect(200);
    await move(picker.headers, order.id, "pack").expect(200);
    await move(shop.owner.headers, order.id, "assign", { userId: rider.id }).expect(200);
    return order;
  };
  const lastSms = (template: string, number: string) =>
    [...devOutbox()]
      .reverse()
      .find((sent) => sent.template === template && sent.text.includes(` ${number} `))?.text ?? "";
  const code = (number: string) =>
    lastSms("order_delivery_code", number).match(/code (\d{4,6})/)?.[1] ?? "";
  return { shop, customer, picker, rider, move, place, outForDelivery, lastSms, code };
}

describe("proof of delivery (ONL-16, D-172)", () => {
  it("needs the customer's door code, counts wrong tries and can send a fresh one", async () => {
    const w = await world();
    const order = await w.outForDelivery();
    await w.move(w.rider.headers, order.id, "dispatch").expect(200);
    const first = w.code(order.number);
    expect(first).toMatch(/^\d{4}$/);
    // Only a hash is kept.
    const [row] = await db.select().from(orders).where(eq(orders.id, order.id));
    expect(row?.deliveryOtpHash).toBeTruthy();
    expect(row?.deliveryOtpHash).not.toContain(first);

    const none = await w.move(w.rider.headers, order.id, "deliver", { codCollectedPaisa: 28_000 });
    expect(none.body.error.details.rule).toBe("DELIVERY_PROOF_REQUIRED");
    const wrong = first === "0000" ? "1111" : "0000";
    const bad = await w.move(w.rider.headers, order.id, "deliver", {
      codCollectedPaisa: 28_000,
      otp: wrong,
    });
    expect(bad.status).toBe(422);
    expect(bad.body.error.details).toMatchObject({
      rule: "DELIVERY_CODE_INVALID",
      attemptsLeft: 4,
    });

    // A fresh code: the old one stops working.
    const resent = await w.move(w.rider.headers, order.id, "delivery-code");
    expect(resent.status, JSON.stringify(resent.body)).toBe(200);
    const second = w.code(order.number);
    if (second !== first) {
      const old = await w.move(w.rider.headers, order.id, "deliver", {
        codCollectedPaisa: 28_000,
        otp: first,
      });
      expect(old.body.error.details.rule).toBe("DELIVERY_CODE_INVALID");
    }
    const delivered = await w.move(w.rider.headers, order.id, "deliver", {
      codCollectedPaisa: 28_000,
      otp: second,
      location: NEAR,
    });
    expect(delivered.status, JSON.stringify(delivered.body)).toBe(200);
    expect(delivered.body.data.deliveryProof).toMatchObject({
      type: "otp",
      photo: null,
      location: NEAR,
    });
  });

  it("takes a doorstep photo instead when the setting allows it, and none when switched off", async () => {
    const w = await world();
    const order = await w.outForDelivery();
    await w.move(w.rider.headers, order.id, "dispatch").expect(200);
    const image = await sharp({
      create: { width: 64, height: 48, channels: 3, background: { r: 10, g: 90, b: 40 } },
    })
      .jpeg()
      .toBuffer();
    const upload = await request(app)
      .post("/api/v1/files")
      .set(w.rider.headers)
      .field("purpose", "delivery_proof")
      .attach("file", image, { filename: "door.jpg", contentType: "image/jpeg" });
    expect(upload.status, JSON.stringify(upload.body)).toBe(201);
    const delivered = await w.move(w.rider.headers, order.id, "deliver", {
      codCollectedPaisa: 28_000,
      proofFileId: upload.body.data.id,
    });
    expect(delivered.status, JSON.stringify(delivered.body)).toBe(200);
    expect(delivered.body.data.deliveryProof).toMatchObject({
      type: "photo",
      photo: { id: upload.body.data.id },
    });
    // The photo is private: staff who see orders may open it, the customer may not.
    const content = await request(app)
      .get(`/api/v1/files/${upload.body.data.id}/content`)
      .set(w.shop.owner.headers);
    expect(content.status).toBe(200);

    await request(app)
      .put("/api/v1/settings/online.deliveryProof")
      .set(w.shop.owner.headers)
      .send({ value: "none", branchId: w.shop.branch.id })
      .expect(200);
    const next = await w.outForDelivery();
    await w.move(w.rider.headers, next.id, "dispatch").expect(200);
    // No code is sent when none is asked for.
    expect(w.code(next.number)).toBe("");
    await w.move(w.rider.headers, next.id, "deliver", { codCollectedPaisa: 28_000 }).expect(200);
  });
});

describe("the rider's route and position (ONL-15, D-172)", () => {
  it("suggests the nearest stop first, keeps the rider's own order and shares the position", async () => {
    const w = await world();
    const far = await w.outForDelivery(FAR);
    const near = await w.outForDelivery(NEAR);

    // Not out yet: the position is not kept.
    const early = await request(app)
      .post("/api/v1/orders/rider-locations")
      .set(w.rider.headers)
      .send({ lat: SHOP_PIN.lat, lng: SHOP_PIN.lng });
    expect(early.status).toBe(200);
    expect(early.body.data).toEqual({ stored: false });

    const route = await request(app).get("/api/v1/orders/my-route").set(w.rider.headers);
    expect(route.status, JSON.stringify(route.body)).toBe(200);
    expect(route.body.data.ordering).toBe("suggested");
    expect(route.body.data.stops.map((stop: { order: { id: string } }) => stop.order.id)).toEqual([
      near.id,
      far.id,
    ]);
    expect(route.body.data.stops[0]).toMatchObject({
      position: 1,
      location: NEAR,
      legM: expect.any(Number),
      navigationUrl: expect.stringContaining("google.com/maps/dir"),
    });
    expect(route.body.data.totalM).toBeGreaterThan(route.body.data.stops[0].legM);
    expect(route.body.data.proof).toBe("otp_or_photo");

    const wrong = await request(app)
      .put("/api/v1/orders/my-route")
      .set(w.rider.headers)
      .send({ orderIds: [far.id] });
    expect(wrong.body.error.details.rule).toBe("RIDER_ROUTE_INVALID");
    const own = await request(app)
      .put("/api/v1/orders/my-route")
      .set(w.rider.headers)
      .send({ orderIds: [far.id, near.id] });
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(own.body.data.ordering).toBe("rider");
    expect(own.body.data.stops[0].order.id).toBe(far.id);

    await w.move(w.rider.headers, far.id, "dispatch").expect(200);
    const kept = await request(app)
      .post("/api/v1/orders/rider-locations")
      .set(w.rider.headers)
      .send({ lat: NEAR.lat, lng: NEAR.lng, accuracyM: 12 });
    expect(kept.status).toBe(201);

    // The public tracking link from the SMS shows the rider's first name and position.
    const token = w.lastSms("order_delivery_code", far.number).match(/track\/([0-9a-f]{56})/)?.[1];
    expect(token).toBeTruthy();
    const tracked = await request(app).get(`/api/v1/public/order-tracking/${token}`);
    expect(tracked.status, JSON.stringify(tracked.body)).toBe(200);
    expect(tracked.headers["cache-control"]).toContain("no-store");
    expect(tracked.body.data).toMatchObject({
      orderNumber: far.number,
      status: "out_for_delivery",
      rider: { location: { lat: NEAR.lat, lng: NEAR.lng, accuracyM: 12 } },
      courier: null,
    });
    expect(tracked.body.data.rider.name).not.toContain(" ");
    expect(JSON.stringify(tracked.body.data)).not.toContain("College Road");
    // A forged or other-purpose token opens nothing.
    const forged = `${token?.slice(0, 55)}${token?.endsWith("0") ? "1" : "0"}`;
    expect((await request(app).get(`/api/v1/public/order-tracking/${forged}`)).status).toBe(404);

    // The customer's own order shows the same; staff see the position too.
    const mine = await request(app).get(`/api/v1/store/orders/${far.id}`).set(w.customer);
    expect(mine.body.data.rider.location).toMatchObject(NEAR);
    expect(mine.body.data.trackingUrl).toContain(`/track/${token}`);
    const staff = await request(app).get(`/api/v1/orders/${far.id}`).set(w.shop.owner.headers);
    expect(staff.body.data.riderLocation).toMatchObject(NEAR);

    // Sharing off: the customer no longer sees where the rider is.
    await request(app)
      .put("/api/v1/settings/online.riderLocationSharing")
      .set(w.shop.owner.headers)
      .send({ value: false, branchId: w.shop.branch.id })
      .expect(200);
    const hidden = await request(app).get(`/api/v1/public/order-tracking/${token}`);
    expect(hidden.body.data.rider.location).toBeNull();

    // Old positions go after the retention period.
    await db.insert(riderLocations).values({
      id: newId(),
      riderId: w.rider.id,
      branchId: w.shop.branch.id,
      latE6: 24_000_000,
      lngE6: 91_000_000,
      accuracyM: null,
      recordedAt: new Date(Date.now() - 400 * DAY),
    });
    const purged = await purgeOldLocations();
    expect(purged.deleted).toBeGreaterThanOrEqual(1);
    expect(await db.$count(riderLocations, eq(riderLocations.riderId, w.rider.id))).toBe(1);
  });
});

describe("scheduled orders (ONL-17, D-172)", () => {
  it("places the order on its day, leaves out what is not sold and moves to the next run", async () => {
    const w = await world();
    const rice = await buildProduct(db, {
      name: "Miniket Rice 5kg",
      isOnline: true,
      variant: { pricePaisa: 40_000 },
    });
    await openStock(app, w.shop.owner.headers, [
      { variantId: rice.variant.id, qtyMilli: 10_000, unitCostPaisa: 30_000 },
    ]);
    const base = {
      branchId: w.shop.branch.id,
      name: "Weekly groceries",
      fulfilment: "delivery",
      address: { line: "12 College Road", area: "Sadar" },
      slotId: w.shop.slotId,
      frequency: "weekly",
    };
    const post = (body: object) =>
      request(app).post("/api/v1/store/schedules").set(w.customer).send(body);

    const today = addBusinessDays(w.shop.tomorrow, -1);
    const tooSoon = await post({
      ...base,
      id: newId(),
      firstDate: today,
      lines: [{ variantId: w.shop.oil.variant.id, qtyMilli: 1_000 }],
    });
    expect(tooSoon.body.error.details.rule).toBe("ORDER_SCHEDULE_INVALID");
    const offline = await post({
      ...base,
      id: newId(),
      firstDate: w.shop.tomorrow,
      lines: [{ variantId: w.shop.hidden.variant.id, qtyMilli: 1_000 }],
    });
    expect(offline.body.error.details.rule).toBe("ORDER_SCHEDULE_INVALID");

    const id = newId();
    const body = {
      ...base,
      id,
      firstDate: w.shop.tomorrow,
      lines: [
        { variantId: w.shop.oil.variant.id, qtyMilli: 1_000 },
        { variantId: rice.variant.id, qtyMilli: 1_000 },
      ],
    };
    const created = await post(body);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({
      status: "active",
      nextRunOn: w.shop.tomorrow,
      slot: { id: w.shop.slotId },
      lines: [{ variantId: w.shop.oil.variant.id }, { variantId: rice.variant.id }],
    });
    expect((await post(body)).status).toBe(200);

    // Rice is taken off the online shop before the day comes.
    await db.update(products).set({ isOnline: false }).where(eq(products.id, rice.product.id));
    const morning = new Date(businessDateStart(w.shop.tomorrow).getTime() + 6 * HOUR);
    expect(await runOne(id, morning)).toBe("partial");
    expect(await runOne(id, morning)).toBeNull();
    const [run] = await db
      .select()
      .from(orderScheduleRuns)
      .where(eq(orderScheduleRuns.scheduleId, id));
    expect(run).toMatchObject({ runOn: w.shop.tomorrow, outcome: "partial" });
    expect(run?.message).toContain("Miniket Rice");
    const [placed] = await db
      .select()
      .from(orders)
      .where(eq(orders.id, run?.orderId ?? ""));
    expect(placed).toMatchObject({
      source: "schedule",
      scheduleId: id,
      slotId: w.shop.slotId,
      slotDate: w.shop.tomorrow,
      // ৳230 oil + ৳50 delivery.
      totalPaisa: 28_000,
    });
    const sms = [...devOutbox()]
      .reverse()
      .find((sent) => sent.template === "order_schedule_placed");
    expect(sms?.text).toContain(placed?.number ?? "?");

    const shown = await request(app).get(`/api/v1/store/schedules/${id}`).set(w.customer);
    expect(shown.body.data).toMatchObject({
      nextRunOn: addBusinessDays(w.shop.tomorrow, 7),
      runs: [{ outcome: "partial", order: { id: placed?.id, number: placed?.number } }],
    });
    const order = await request(app).get(`/api/v1/store/orders/${placed?.id}`).set(w.customer);
    expect(order.body.data.scheduleId).toBe(id);

    // Skip the next one: the day is recorded as skipped and the schedule moves on.
    const skipped = await request(app).post(`/api/v1/store/schedules/${id}/skip`).set(w.customer);
    expect(skipped.body.data.skipNext).toBe(true);
    const nextWeek = new Date(morning.getTime() + 7 * DAY);
    expect(await runOne(id, nextWeek)).toBe("skipped");

    // Staff see it and may pause it, with a reason; a paused schedule does not run.
    const list = await request(app)
      .get("/api/v1/order-schedules")
      .query({ branchId: w.shop.branch.id, status: "active" })
      .set(w.shop.owner.headers);
    expect(list.body.data.map((row: { id: string }) => row.id)).toContain(id);
    const paused = await request(app)
      .post(`/api/v1/order-schedules/${id}/pause`)
      .set(w.shop.owner.headers)
      .send({ reason: "Customer is travelling" });
    expect(paused.status, JSON.stringify(paused.body)).toBe(200);
    expect(paused.body.data.status).toBe("paused");
    expect(await runOne(id, new Date(nextWeek.getTime() + 7 * DAY))).toBeNull();
    const resumed = await request(app).post(`/api/v1/store/schedules/${id}/resume`).set(w.customer);
    expect(resumed.body.data.status).toBe("active");
    const cancelled = await request(app)
      .post(`/api/v1/store/schedules/${id}/cancel`)
      .set(w.customer);
    expect(cancelled.body.data).toMatchObject({ status: "cancelled", nextRunOn: null });

    // Another customer cannot see it.
    const stranger = await shopper();
    expect((await request(app).get(`/api/v1/store/schedules/${id}`).set(stranger)).status).toBe(
      404,
    );
  });

  it("limits how many a customer keeps", async () => {
    const w = await world();
    await request(app)
      .put("/api/v1/settings/online.scheduleMaxActive")
      .set(w.shop.owner.headers)
      .send({ value: 1 })
      .expect(200);
    try {
      const make = () =>
        request(app)
          .post("/api/v1/store/schedules")
          .set(w.customer)
          .send({
            id: newId(),
            branchId: w.shop.branch.id,
            name: "Pickup",
            fulfilment: "pickup",
            frequency: "monthly",
            firstDate: w.shop.tomorrow,
            lines: [{ variantId: w.shop.oil.variant.id, qtyMilli: 1_000 }],
          });
      expect((await make()).status).toBe(201);
      expect((await make()).body.error.details.rule).toBe("ORDER_SCHEDULE_LIMIT");
    } finally {
      await request(app)
        .put("/api/v1/settings/online.scheduleMaxActive")
        .set(w.shop.owner.headers)
        .send({ value: 10 })
        .expect(200);
    }
  });
});

describe("storefront recommendations (ONL-16, D-172)", () => {
  it("learns what is bought together and builds the home sections", async () => {
    const w = await world();
    const cashier = await actor(
      { roles: ["cashier"], branchIds: [w.shop.branch.id] },
      w.shop.branch.id,
    );
    const terminal = await buildTerminal(db, { branchId: w.shop.branch.id });
    await request(app)
      .post("/api/v1/shifts")
      .set(cashier.headers)
      .send({ id: newId(), terminalId: terminal.id, openingFloatPaisa: 0 })
      .expect(201);
    const make = (name: string) =>
      buildProduct(db, { name, isOnline: true, variant: { pricePaisa: 5_000 } });
    const bread = await make("Bread");
    const butter = await make("Butter");
    const jam = await make("Jam");
    await openStock(
      app,
      w.shop.owner.headers,
      [bread, butter, jam].map((p) => ({
        variantId: p.variant.id,
        qtyMilli: 20_000,
        unitCostPaisa: 3_000,
      })),
    );
    const account = await request(app).get("/api/v1/store/account").set(w.customer);
    const customerId = account.body.data.customer.id as string;
    const sell = async (variantIds: string[], buyer: string | null = null) => {
      const catalog: PosCatalogDto = (
        await request(app).get("/api/v1/pos/catalog").set(cashier.headers)
      ).body.data;
      const lines = variantIds.map((variantId) => ({ id: newId(), variantId, qtyMilli: 1_000 }));
      const payments = [{ method: "cash", amountPaisa: 100_000 }];
      const priced = priceCart(
        {
          branchId: catalog.branchId,
          channel: "pos",
          at: new Date().toISOString(),
          lines,
          payments: payments as never,
        },
        { items: catalog.items, promotions: catalog.promotions },
        catalog.rules,
      );
      const res = await request(app).post("/api/v1/sales").set(cashier.headers).send({
        id: newId(),
        customerId: buyer,
        lines,
        payments,
        expectedTotalPaisa: priced.totals.totalPaisa,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
    };
    await sell([bread.variant.id, butter.variant.id], customerId);
    await sell([bread.variant.id, butter.variant.id]);
    await sell([bread.variant.id, jam.variant.id]);

    const public0 = await request(app)
      .get("/api/v1/store/home")
      .query({ branchId: w.shop.branch.id });
    expect(public0.status, JSON.stringify(public0.body)).toBe(200);
    expect(public0.body.data.personalised).toBe(false);
    const popular = public0.body.data.sections.find((s: { key: string }) => s.key === "popular");
    expect(popular.products[0].productId).toBe(bread.product.id);

    expect((await rebuildAffinities()).pairs).toBeGreaterThanOrEqual(2);
    const together = await request(app)
      .get("/api/v1/store/recommendations")
      .query({ branchId: w.shop.branch.id, productId: bread.product.id });
    expect(together.status, JSON.stringify(together.body)).toBe(200);
    const ids = together.body.data.map((card: { productId: string }) => card.productId);
    // Butter twice with bread; jam once is chance.
    expect(ids).toContain(butter.product.id);
    expect(ids).not.toContain(jam.product.id);

    const mine = await request(app)
      .get("/api/v1/store/home/for-me")
      .query({ branchId: w.shop.branch.id })
      .set(w.customer);
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    expect(mine.body.data.personalised).toBe(true);
    const again = mine.body.data.sections.find((s: { key: string }) => s.key === "buy_again");
    expect(again.products.map((card: { productId: string }) => card.productId)).toEqual(
      expect.arrayContaining([bread.product.id, butter.product.id]),
    );
    expect(
      (await request(app).get("/api/v1/store/home/for-me").query({ branchId: w.shop.branch.id }))
        .status,
    ).toBe(401);
  });
});
