import { eq } from "drizzle-orm";
import sharp from "sharp";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, files, orders } from "../../db/schema";
import { devOutbox } from "../sms/provider";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch, buildProduct, buildRole, systemRole } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import { onlineShop, shopper } from "./test-support";

const app = createApp();

beforeAll(async () => {
  await systemRole(db, "customer");
});
beforeEach(() => resetRateLimits());

async function picture(): Promise<Buffer> {
  return sharp({ create: { width: 80, height: 30, channels: 3, background: "#225588" } })
    .png()
    .toBuffer();
}

function upload(headers: Record<string, string>, purpose: string, data: Buffer) {
  return request(app)
    .post("/api/v1/files")
    .set(headers)
    .field("purpose", purpose)
    .attach("file", data, { filename: "banner.png", contentType: "image/png" });
}

describe("delivery zones and slots (ONL-02, ONL-03)", () => {
  it("are managed per branch, audited, and hidden from other branches", async () => {
    const shop = await onlineShop();
    const other = await buildBranch(db);
    const managerRole = await buildRole(db, {
      permissions: ["delivery_zone.manage", "order.view"],
    });
    const manager = await actor(
      { roles: [managerRole], branchIds: [shop.branch.id] },
      shop.branch.id,
    );
    const outsider = await actor({ roles: [managerRole], branchIds: [other.id] }, other.id);
    const viewer = await actor(
      { roles: ["delivery"], branchIds: [shop.branch.id] },
      shop.branch.id,
    );

    const created = await request(app)
      .post("/api/v1/delivery-zones")
      .set(manager.headers)
      .send({
        id: newId(),
        branchId: shop.branch.id,
        name: "Station Road",
        areas: [" Station Road ", "Bazar"],
        postcodes: ["5701"],
        feePaisa: 6_000,
        minOrderPaisa: 20_000,
      });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({
      branch: { id: shop.branch.id },
      areas: ["Station Road", "Bazar"],
      feePaisa: 6_000,
      isActive: true,
      openOrders: 0,
    });
    const zoneId = created.body.data.id as string;
    // Same name in another letter case is a duplicate.
    const dup = await request(app)
      .post("/api/v1/delivery-zones")
      .set(manager.headers)
      .send({
        branchId: shop.branch.id,
        name: "station road",
        areas: ["X"],
        postcodes: [],
        feePaisa: 0,
      });
    expect(dup.status).toBe(409);
    // Another branch's manager cannot create here, see it, or change it.
    expect(
      (
        await request(app)
          .post("/api/v1/delivery-zones")
          .set(outsider.headers)
          .send({ branchId: shop.branch.id, name: "Z", areas: ["Z"], postcodes: [], feePaisa: 0 })
      ).status,
    ).toBe(403);
    expect(
      (await request(app).get(`/api/v1/delivery-zones/${zoneId}`).set(outsider.headers)).status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .patch(`/api/v1/delivery-zones/${zoneId}`)
          .set(outsider.headers)
          .send({ feePaisa: 1 })
      ).status,
    ).toBe(404);
    const outsiderList = await request(app).get("/api/v1/delivery-zones").set(outsider.headers);
    expect(outsiderList.body.data.map((zone: { id: string }) => zone.id)).not.toContain(zoneId);
    // Delivery staff can read, not change.
    const list = await request(app)
      .get(`/api/v1/delivery-zones?branchId=${shop.branch.id}`)
      .set(viewer.headers);
    expect(list.status).toBe(200);
    expect(list.body.data.map((zone: { name: string }) => zone.name).sort()).toEqual([
      "Sadar",
      "Station Road",
    ]);
    expect(
      (
        await request(app)
          .patch(`/api/v1/delivery-zones/${zoneId}`)
          .set(viewer.headers)
          .send({ feePaisa: 1 })
      ).status,
    ).toBe(403);

    const edited = await request(app)
      .patch(`/api/v1/delivery-zones/${zoneId}`)
      .set(manager.headers)
      .send({ feePaisa: 7_000, areas: [], postcodes: ["5701"] });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body.data).toMatchObject({ feePaisa: 7_000, areas: [] });
    const empty = await request(app)
      .patch(`/api/v1/delivery-zones/${zoneId}`)
      .set(manager.headers)
      .send({ postcodes: [] });
    expect(empty.status).toBe(400);
    const stale = await request(app)
      .patch(`/api/v1/delivery-zones/${zoneId}`)
      .set(manager.headers)
      .send({ feePaisa: 8_000, ifUnmodifiedSince: "2020-01-01T00:00:00.000Z" });
    expect(stale.status).toBe(409);

    // A deactivated zone is no longer offered on the storefront.
    const off = await request(app)
      .post(`/api/v1/delivery-zones/${zoneId}/deactivate`)
      .set(manager.headers)
      .send({ reason: "Road works" });
    expect(off.body.data.isActive).toBe(false);
    const publicZones = await request(app).get(`/api/v1/store/zones?branchId=${shop.branch.id}`);
    expect(publicZones.body.data.map((zone: { id: string }) => zone.id)).not.toContain(zoneId);
    const actions = await db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(eq(auditLog.entityId, zoneId));
    expect(actions.map((row) => row.action).sort()).toEqual([
      "delivery_zone.created",
      "delivery_zone.deactivated",
      "delivery_zone.updated",
    ]);
  });

  it("keeps the window of a slot that open orders are booked into", async () => {
    const shop = await onlineShop();
    const slot = await request(app).post("/api/v1/delivery-slots").set(shop.owner.headers).send({
      branchId: shop.branch.id,
      weekday: 5,
      startTime: "10:00",
      endTime: "12:00",
      capacity: 5,
    });
    expect(slot.status, JSON.stringify(slot.body)).toBe(201);
    expect(slot.body.data).toMatchObject({ weekday: 5, startTime: "10:00", cutoffMinutes: 60 });
    const clash = await request(app).post("/api/v1/delivery-slots").set(shop.owner.headers).send({
      branchId: shop.branch.id,
      weekday: 5,
      startTime: "10:00",
      endTime: "11:00",
      capacity: 5,
    });
    expect(clash.status).toBe(409);
    // A free slot may move.
    const moved = await request(app)
      .patch(`/api/v1/delivery-slots/${slot.body.data.id}`)
      .set(shop.owner.headers)
      .send({ startTime: "09:00" });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body.data.startTime).toBe("09:00");
    const backwards = await request(app)
      .patch(`/api/v1/delivery-slots/${slot.body.data.id}`)
      .set(shop.owner.headers)
      .send({ startTime: "13:00" });
    expect(backwards.status).toBe(400);

    // Book the shop's own slot with an order, then try to move it.
    const customer = await shopper();
    await request(app)
      .put("/api/v1/store/cart")
      .set(customer)
      .send({
        branchId: shop.branch.id,
        lines: [{ variantId: shop.oil.variant.id, qtyMilli: 1_000 }],
      })
      .expect(200);
    const placed = await request(app)
      .post("/api/v1/store/checkout")
      .set(customer)
      .send({
        id: newId(),
        branchId: shop.branch.id,
        fulfilment: "delivery",
        address: { line: "House 4", area: "Sadar" },
        slotId: shop.slotId,
        slotDate: shop.tomorrow,
      });
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const booked = await request(app)
      .patch(`/api/v1/delivery-slots/${shop.slotId}`)
      .set(shop.owner.headers)
      .send({ startTime: "17:00" });
    expect(booked.status).toBe(422);
    expect(booked.body.error.details).toMatchObject({
      rule: "DELIVERY_SLOT_BOOKED",
      openOrders: 1,
    });
    // Capacity may still change, and the open order is counted.
    const bigger = await request(app)
      .patch(`/api/v1/delivery-slots/${shop.slotId}`)
      .set(shop.owner.headers)
      .send({ capacity: 3 });
    expect(bigger.body.data).toMatchObject({ capacity: 3, openOrders: 1 });
    const zones = await request(app)
      .get(`/api/v1/delivery-zones?branchId=${shop.branch.id}`)
      .set(shop.owner.headers);
    expect(zones.body.data.find((zone: { id: string }) => zone.id === shop.zoneId).openOrders).toBe(
      1,
    );

    const off = await request(app)
      .post(`/api/v1/delivery-slots/${shop.slotId}/deactivate`)
      .set(shop.owner.headers)
      .send({ reason: "No rider" });
    expect(off.body.data.isActive).toBe(false);
    const offered = await request(app).get(`/api/v1/store/slots?branchId=${shop.branch.id}`);
    expect(offered.body.data.map((s: { slotId: string }) => s.slotId)).not.toContain(shop.slotId);
  });
});

describe("banners and featured products (ONL-13)", () => {
  it("schedules banners for the storefront and features online products in order", async () => {
    const shop = await onlineShop();
    const marketing = await buildRole(db, { permissions: ["storefront.manage"] });
    const editor = await actor({ roles: [marketing] }, shop.branch.id);
    const cashier = await actor(
      { roles: ["cashier"], branchIds: [shop.branch.id] },
      shop.branch.id,
    );
    const image = await picture();
    expect((await upload(cashier.headers, "banner_image", image)).status).toBe(403);
    const file = await upload(editor.headers, "banner_image", image);
    expect(file.status, JSON.stringify(file.body)).toBe(201);
    const later = await upload(editor.headers, "banner_image", image);

    const live = await request(app).post("/api/v1/banners").set(editor.headers).send({
      title: "Winter sale",
      imageFileId: file.body.data.id,
      link: "/c/winter",
      placement: "store_home",
    });
    expect(live.status, JSON.stringify(live.body)).toBe(201);
    expect(live.body.data).toMatchObject({ state: "live", image: { id: file.body.data.id } });
    const [owned] = await db.select().from(files).where(eq(files.id, file.body.data.id));
    expect(owned).toMatchObject({ ownerType: "banner", ownerId: live.body.data.id });
    // The same picture cannot back a second banner.
    const reused = await request(app)
      .post("/api/v1/banners")
      .set(editor.headers)
      .send({ title: "Again", imageFileId: file.body.data.id, placement: "store_home" });
    expect(reused.status).toBe(400);
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const scheduled = await request(app).post("/api/v1/banners").set(editor.headers).send({
      title: "New year",
      imageFileId: later.body.data.id,
      placement: "store_home",
      sortOrder: 1,
      startsAt: future,
    });
    expect(scheduled.body.data.state).toBe("scheduled");
    expect(
      (
        await request(app).post("/api/v1/banners").set(editor.headers).send({
          title: "Bad",
          imageFileId: later.body.data.id,
          placement: "store_home",
          link: "javascript:x",
        })
      ).status,
    ).toBe(400);
    expect((await request(app).get("/api/v1/banners").set(cashier.headers)).status).toBe(403);

    const shown = await request(app).get("/api/v1/store/banners");
    expect(shown.status).toBe(200);
    const ids = shown.body.data.map((banner: { id: string }) => banner.id);
    expect(ids).toContain(live.body.data.id);
    expect(ids).not.toContain(scheduled.body.data.id);
    expect(shown.body.data.find((b: { id: string }) => b.id === live.body.data.id)).toMatchObject({
      title: "Winter sale",
      link: "/c/winter",
      imageUrl: file.body.data.url,
    });
    const scheduledList = await request(app)
      .get("/api/v1/banners?state=scheduled")
      .set(editor.headers);
    expect(scheduledList.body.data.map((b: { id: string }) => b.id)).toContain(
      scheduled.body.data.id,
    );

    const inverted = await request(app)
      .patch(`/api/v1/banners/${scheduled.body.data.id}`)
      .set(editor.headers)
      .send({ endsAt: new Date(Date.now() + 3_600_000).toISOString() });
    expect(inverted.status).toBe(400);
    const off = await request(app)
      .post(`/api/v1/banners/${live.body.data.id}/deactivate`)
      .set(editor.headers);
    expect(off.body.data.state).toBe("inactive");
    expect(
      (await request(app).get("/api/v1/store/banners")).body.data.map((b: { id: string }) => b.id),
    ).not.toContain(live.body.data.id);
    expect(
      (await request(app).delete(`/api/v1/banners/${live.body.data.id}`).set(editor.headers))
        .status,
    ).toBe(204);
    expect(
      (await request(app).get(`/api/v1/banners/${live.body.data.id}`).set(editor.headers)).status,
    ).toBe(404);
    const [freed] = await db.select().from(files).where(eq(files.id, file.body.data.id));
    expect(freed?.ownerType).toBeNull();

    // Featured products: online ones only, in the order given.
    const second = await buildProduct(db, {
      name: "Aromatic Rice 1kg",
      isOnline: true,
      variant: { pricePaisa: 15_000 },
    });
    const refused = await request(app)
      .put("/api/v1/featured-products")
      .set(editor.headers)
      .send({ productIds: [shop.hidden.product.id] });
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.rule).toBe("PRODUCT_NOT_ONLINE");
    const put = await request(app)
      .put("/api/v1/featured-products")
      .set(editor.headers)
      .send({ productIds: [second.product.id, shop.oil.product.id] });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.data.map((row: { productId: string }) => row.productId)).toEqual([
      second.product.id,
      shop.oil.product.id,
    ]);
    const featured = await request(app).get(`/api/v1/store/featured?branchId=${shop.branch.id}`);
    expect(featured.status).toBe(200);
    expect(featured.body.data.map((card: { productId: string }) => card.productId)).toEqual([
      second.product.id,
      shop.oil.product.id,
    ]);
    expect(featured.body.data[1].variant.pricePaisa).toBe(23_000);
    await request(app)
      .put("/api/v1/featured-products")
      .set(editor.headers)
      .send({ productIds: [] })
      .expect(200);
  });
});

describe("shop details and the customer's account", () => {
  it("shows the shop to anyone and points and credit to the signed-in customer", async () => {
    const info = await request(app).get("/api/v1/store/info");
    expect(info.status).toBe(200);
    expect(info.body.data).toHaveProperty("name");
    expect(info.body.data).toHaveProperty("logoUrl");
    // ONL-34: legal identity and published terms.
    expect(info.body.data.legal).toMatchObject({
      vatRegistered: expect.any(Boolean),
      refundPolicy: expect.any(String),
      returnPolicy: expect.any(String),
      deliveryTerms: expect.any(String),
    });
    expect(info.body.data.legal).toHaveProperty("dbid");

    expect((await request(app).get("/api/v1/store/account")).status).toBe(401);
    const customer = await shopper();
    const account = await request(app).get("/api/v1/store/account").set(customer);
    expect(account.status, JSON.stringify(account.body)).toBe(200);
    expect(account.body.data).toMatchObject({
      customer: { name: "Shopper" },
      points: { balance: 0, expiringSoon: 0, redeemValuePaisa: expect.any(Number) },
      credit: null,
      membership: {
        enabled: expect.any(Boolean),
        qualifyingSpendPaisa: 0,
        windowMonths: expect.any(Number),
      },
    });
    const tiers = await request(app).get("/api/v1/store/tiers");
    expect(tiers.status).toBe(200);
    expect(Array.isArray(tiers.body.data)).toBe(true);
  });
});

describe("structured address (ONL-35)", () => {
  it("checks the district against its division and finds the zone by upazila", async () => {
    const shop = await onlineShop();
    const customer = await shopper();
    await request(app)
      .put("/api/v1/store/cart")
      .set(customer)
      .send({
        branchId: shop.branch.id,
        lines: [{ variantId: shop.oil.variant.id, qtyMilli: 1_000 }],
      })
      .expect(200);
    const quote = (address: object) =>
      request(app).post("/api/v1/store/checkout/quote").set(customer).send({
        branchId: shop.branch.id,
        fulfilment: "delivery",
        address,
        slotId: shop.slotId,
        slotDate: shop.tomorrow,
      });
    const wrong = await quote({
      line: "House 4",
      area: "Ward 3",
      division: "Sylhet",
      district: "Tangail",
    });
    expect(wrong.status).toBe(400);
    // "Sadar" is a zone area name: an unknown area falls back to the upazila.
    const byUpazila = await quote({
      line: "House 4",
      area: "Ward 3",
      upazila: "Sadar",
      district: "Tangail",
      division: "Dhaka",
      postcode: "1900",
      landmark: "Near the school",
    });
    expect(byUpazila.status, JSON.stringify(byUpazila.body)).toBe(200);
    expect(byUpazila.body.data.zone).toMatchObject({ id: shop.zoneId });
    const match = await request(app).get("/api/v1/store/zones/match?upazila=Sadar");
    expect(match.status).toBe(200);
  });
});

describe("order source (ONL-25)", () => {
  it("records app for orders placed from a mobile session", async () => {
    const shop = await onlineShop();
    const phone = `017${String(Date.now()).slice(-8)}`;
    await request(app).post("/api/v1/auth/otp/request").send({ phone }).expect(202);
    const code = [...devOutbox()]
      .reverse()
      .find((sent) => sent.to === phone)
      ?.text.match(/\b(\d{6})\b/)?.[1];
    const signedIn = await request(app)
      .post("/api/v1/auth/otp/verify")
      .send({ phone, code, client: "mobile", name: "App user" });
    expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);
    const auth = { Authorization: `Bearer ${signedIn.body.data.token as string}` };
    await request(app)
      .put("/api/v1/store/cart")
      .set(auth)
      .send({
        branchId: shop.branch.id,
        lines: [{ variantId: shop.oil.variant.id, qtyMilli: 1_000 }],
      })
      .expect(200);
    const id = newId();
    const placed = await request(app)
      .post("/api/v1/store/checkout")
      .set(auth)
      .send({ id, branchId: shop.branch.id, fulfilment: "pickup" });
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const [row] = await db.select().from(orders).where(eq(orders.id, id));
    expect(row?.source).toBe("app");
  });
});
