import { businessDateOf } from "@supershop/shared";
import { and, eq, sql } from "drizzle-orm";
import sharp from "sharp";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { adEvents, displayPlaylists } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildSupplier } from "../../test/builders";
import { app, staff } from "../purchasing/test-support";
import { onlineShop } from "../store/test-support";

beforeEach(() => {
  resetRateLimits();
});

async function uploadImage(headers: Record<string, string>): Promise<string> {
  const picture = await sharp({
    create: { width: 40, height: 30, channels: 3, background: "#884422" },
  })
    .png()
    .toBuffer();
  const res = await request(app)
    .post("/api/v1/files")
    .set(headers)
    .field("purpose", "display_image")
    .attach("file", picture, { filename: "ad.png", contentType: "image/png" });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.id as string;
}

async function events(bookingId: string, kind: "impression" | "click"): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(adEvents)
    .where(and(eq(adEvents.bookingId, bookingId), eq(adEvents.kind, kind)));
  return row?.count ?? 0;
}

describe("supplier ad bookings (ADS-01, D-224)", () => {
  it("books screen ads into a playlist and switches it off when cancelled", async () => {
    const shop = await onlineShop();
    const supplier = await buildSupplier(db);
    const file = await uploadImage(shop.owner.headers);
    const today = businessDateOf(new Date());
    const creativeId = newId();
    const body = {
      id: newId(),
      supplierId: supplier.id,
      branchId: shop.branch.id,
      name: "Winter tea on the aisle screens",
      placement: "in_store_screen",
      startsOn: today,
      endsOn: "2099-12-31",
      branchIds: [shop.branch.id],
      pricing: "flat",
      amountPaisa: 5_000_000,
      guaranteedUnits: 10_000,
      creatives: [{ id: creativeId, fileId: file, durationSeconds: 15, title: "Tea" }],
    };

    // Viewers see bookings; only managers of ads make them.
    const viewer = await staff(shop.branch.id, ["ad_booking.view"]);
    expect(
      (await request(app).post("/api/v1/ad-bookings").set(viewer.headers).send(body)).status,
    ).toBe(403);
    const made = await request(app).post("/api/v1/ad-bookings").set(shop.owner.headers).send(body);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.data).toMatchObject({
      status: "draft",
      live: false,
      playlistId: null,
      branch: { id: shop.branch.id },
      branches: [{ id: shop.branch.id }],
      supplier: { id: supplier.id },
      creatives: [{ id: creativeId, durationSeconds: 15, title: "Tea" }],
    });
    expect(String(made.body.data.number).startsWith("ADB")).toBe(true);
    const id = made.body.data.id as string;
    const replay = await request(app)
      .post("/api/v1/ad-bookings")
      .set(shop.owner.headers)
      .send(body);
    expect(replay.status).toBe(200);
    expect(
      (await request(app).get(`/api/v1/ad-bookings/${id}`).set(viewer.headers)).body.data.number,
    ).toBe(made.body.data.number);

    // A branch-limited manager cannot book an ad at every branch.
    const local = await staff(shop.branch.id, ["ad_booking.view", "ad_booking.manage"]);
    const everywhere = await request(app)
      .post("/api/v1/ad-bookings")
      .set(local.headers)
      .send({ ...body, id: newId(), branchIds: [], creatives: [] });
    expect(everywhere.status).toBe(400);
    const everywhereWithPicture = await request(app)
      .post("/api/v1/ad-bookings")
      .set(local.headers)
      .send({
        ...body,
        id: newId(),
        branchIds: [],
        creatives: [{ ...body.creatives[0], id: newId() }],
      });
    expect(everywhereWithPicture.status).toBe(403);

    // A draft changes; the result must still be a consistent booking.
    const changed = await request(app)
      .patch(`/api/v1/ad-bookings/${id}`)
      .set(shop.owner.headers)
      .send({ priority: 80 });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body.data.priority).toBe(80);
    const broken = await request(app)
      .patch(`/api/v1/ad-bookings/${id}`)
      .set(shop.owner.headers)
      .send({ placement: "sponsored_product" });
    expect(broken.status).toBe(400);
    expect(broken.body.error.details.map((issue: { path: string }) => issue.path)).toContain(
      "productIds",
    );

    // Confirming makes the playlist: the booking's pictures, branches, dates and priority.
    const confirmed = await request(app)
      .post(`/api/v1/ad-bookings/${id}/confirm`)
      .set(shop.owner.headers)
      .send({ note: "Signed by the supplier" });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect(confirmed.body.data).toMatchObject({ status: "confirmed", live: true });
    const playlistId = confirmed.body.data.playlistId as string;
    const playlist = await request(app)
      .get(`/api/v1/display-playlists/${playlistId}`)
      .set(shop.owner.headers);
    expect(playlist.body.data).toMatchObject({
      isActive: true,
      surfaces: ["in_store_screen"],
      items: [{ id: creativeId, durationSeconds: 15 }],
      schedules: [
        { branch: { id: shop.branch.id }, startsOn: today, endsOn: "2099-12-31", priority: 80 },
      ],
    });
    expect(playlist.body.data.name).toContain(made.body.data.number);

    // The playlist and the booking change only through the booking.
    const edit = await request(app)
      .patch(`/api/v1/display-playlists/${playlistId}`)
      .set(shop.owner.headers)
      .send({ name: "Mine now" });
    expect(edit.status).toBe(409);
    expect(
      (
        await request(app)
          .patch(`/api/v1/ad-bookings/${id}`)
          .set(shop.owner.headers)
          .send({ priority: 10 })
      ).status,
    ).toBe(409);

    const live = await request(app)
      .get(`/api/v1/ad-bookings?live=true&branchId=${shop.branch.id}`)
      .set(viewer.headers);
    expect(live.body.data.map((row: { id: string }) => row.id)).toEqual([id]);

    const cancelled = await request(app)
      .post(`/api/v1/ad-bookings/${id}/cancel`)
      .set(shop.owner.headers)
      .send({ reason: "Supplier withdrew" });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body.data).toMatchObject({
      status: "cancelled",
      live: false,
      cancelReason: "Supplier withdrew",
    });
    const [off] = await db
      .select({ isActive: displayPlaylists.isActive })
      .from(displayPlaylists)
      .where(eq(displayPlaylists.id, playlistId));
    expect(off?.isActive).toBe(false);
    expect(
      (
        await request(app)
          .post(`/api/v1/ad-bookings/${id}/cancel`)
          .set(shop.owner.headers)
          .send({ reason: "Again" })
      ).status,
    ).toBe(409);
  });

  it("serves sponsored products as counted views within budget and counts taps on them", async () => {
    const shop = await onlineShop();
    const supplier = await buildSupplier(db);
    const today = businessDateOf(new Date());
    const body = {
      id: newId(),
      supplierId: supplier.id,
      branchId: shop.branch.id,
      name: "Oil in search",
      placement: "sponsored_product",
      startsOn: today,
      endsOn: "2099-12-31",
      branchIds: [shop.branch.id],
      pricing: "per_thousand",
      // 1 taka at 500 taka per 1,000 views buys two views.
      amountPaisa: 100,
      ratePerThousandPaisa: 50_000,
      productIds: [shop.oil.product.id],
      slots: ["search", "home"],
      keywords: ["Cooking"],
    };
    const hiddenProduct = await request(app)
      .post("/api/v1/ad-bookings")
      .set(shop.owner.headers)
      .send({ ...body, id: newId(), productIds: [shop.hidden.product.id] });
    expect(hiddenProduct.status).toBe(400);
    const made = await request(app).post("/api/v1/ad-bookings").set(shop.owner.headers).send(body);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.data.keywords).toEqual(["cooking"]);
    const id = made.body.data.id as string;
    const sponsored = (query: string) =>
      request(app).get(`/api/v1/store/sponsored?branchId=${shop.branch.id}&${query}`);

    // Nothing is served before the booking is confirmed.
    expect((await sponsored("slot=home")).body.data).toEqual([]);
    await request(app)
      .post(`/api/v1/ad-bookings/${id}/confirm`)
      .set(shop.owner.headers)
      .send({})
      .expect(200);

    const home = await sponsored("slot=home");
    expect(home.status, JSON.stringify(home.body)).toBe(200);
    expect(home.headers["cache-control"]).toContain("no-store");
    expect(home.body.data).toHaveLength(1);
    expect(home.body.data[0]).toMatchObject({
      bookingId: id,
      slot: "home",
      label: "Sponsored",
      product: { productId: shop.oil.product.id },
    });
    // A page without a category or a search has nothing for those places.
    expect((await sponsored("slot=category")).body.data).toEqual([]);
    expect((await sponsored("slot=search")).body.data).toEqual([]);
    // A search word of the booking shows it even when the product name does not match.
    const search = await sponsored("slot=search&q=cooking%20oil");
    expect(search.body.data.map((item: { bookingId: string }) => item.bookingId)).toEqual([id]);
    expect(await events(id, "impression")).toBe(2);
    // The budget bought two views: the booking stops being served.
    expect((await sponsored("slot=home")).body.data).toEqual([]);

    // Taps count once, only on views the server served, within a day of the view.
    const impressionId = home.body.data[0].impressionId as string;
    const now = new Date().toISOString();
    const tapped = await request(app)
      .post("/api/v1/store/ad-clicks")
      .send({
        clicks: [
          { impressionId, occurredAt: now },
          { impressionId: newId(), occurredAt: now },
          {
            impressionId: search.body.data[0].impressionId,
            occurredAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
          },
        ],
      });
    expect(tapped.status, JSON.stringify(tapped.body)).toBe(200);
    expect(tapped.body.data).toEqual({ recorded: 1, duplicates: 0, ignored: 2 });
    const again = await request(app)
      .post("/api/v1/store/ad-clicks")
      .send({ clicks: [{ impressionId, occurredAt: now }] });
    expect(again.body.data).toEqual({ recorded: 0, duplicates: 1, ignored: 0 });
    expect(await events(id, "click")).toBe(1);

    // The event log is append-only.
    await expect(
      db.update(adEvents).set({ branchId: shop.branch.id }).where(eq(adEvents.id, impressionId)),
    ).rejects.toThrow();
  });
});
