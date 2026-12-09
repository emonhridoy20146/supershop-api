import { businessDateOf } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import {
  accounts,
  courierBookings,
  journalEntries,
  journalLines,
  notifications,
  orders,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildTerminal, systemRole } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import {
  refuseNextFakeParcel,
  setFakeParcel,
  setFakePhoneRecord,
} from "../integrations/couriers/fake";
import { devOutbox } from "../sms/provider";
import { onlineShop, shopper, type Headers } from "../store/test-support";
import { trackDue } from "./bookings.service";
import { geocodeDue } from "./geocoding.service";

const app = createApp();
const WEBHOOK_SECRET = "test-courier-webhook-secret-0001";
const MINUTE = 60_000;
// A pin in Mirpur, Dhaka; the shop is at Satmatha, Bogura.
const MIRPUR = { lat: 23.8069, lng: 90.3687 };
const SATMATHA = { lat: 24.8465, lng: 89.3773 };

beforeAll(async () => {
  for (const role of ["customer", "picker", "manager"] as const) await systemRole(db, role);
});
beforeEach(() => resetRateLimits());

async function journalOf(sourceType: string, sourceId: string) {
  const rows = await db
    .select({
      key: accounts.systemKey,
      code: accounts.code,
      debit: journalLines.debitPaisa,
      credit: journalLines.creditPaisa,
    })
    .from(journalLines)
    .innerJoin(journalEntries, eq(journalEntries.id, journalLines.journalEntryId))
    .innerJoin(accounts, eq(accounts.id, journalLines.accountId))
    .where(and(eq(journalEntries.sourceType, sourceType), eq(journalEntries.sourceId, sourceId)));
  const net: Record<string, number> = {};
  for (const row of rows) {
    const key = row.key ?? row.code;
    net[key] = (net[key] ?? 0) + row.debit - row.credit;
  }
  return net;
}

async function setting(headers: Headers, key: string, value: unknown, branchId: string) {
  const res = await request(app)
    .put(`/api/v1/settings/${key}`)
    .set(headers)
    .send({ value, branchId });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

const DHAKA_ADDRESS = {
  line: "House 12, Road 3",
  area: "Mirpur 10",
  district: "Dhaka",
  postcode: "1216",
  location: MIRPUR,
};

/** An online shop sending parcels by Steadfast and Pathao, out-of-district fee ৳130.50. */
async function courierShop() {
  const shop = await onlineShop();
  const customer = await shopper();
  const picker = await actor({ roles: ["picker"], branchIds: [shop.branch.id] }, shop.branch.id);
  const { owner } = shop;
  const checkout = async (address: object = DHAKA_ADDRESS, fulfilment = "courier") => {
    await request(app)
      .put("/api/v1/store/cart")
      .set(customer)
      .send({
        branchId: shop.branch.id,
        lines: [{ variantId: shop.oil.variant.id, qtyMilli: 1_000 }],
      })
      .expect(200);
    return request(app).post("/api/v1/store/checkout").set(customer).send({
      id: newId(),
      branchId: shop.branch.id,
      fulfilment,
      paymentMethod: "cod",
      address,
    });
  };
  const move = (headers: Headers, id: string, action: string, body: object = {}) =>
    request(app).post(`/api/v1/orders/${id}/${action}`).set(headers).send(body);
  const packed = async (address: object = DHAKA_ADDRESS) => {
    const placed = await checkout(address);
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const id = placed.body.data.id as string;
    const confirmed = await move(owner.headers, id, "confirm");
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    await move(picker.headers, id, "start-picking").expect(200);
    const itemId = confirmed.body.data.items[0].id as string;
    await move(picker.headers, id, "pick", { lines: [{ itemId, pickedMilli: 1_000 }] }).expect(200);
    const done = await move(picker.headers, id, "pack");
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    return done.body.data as { id: string; number: string; codDuePaisa: number };
  };
  const book = (orderId: string, courier = "steadfast", id = newId()) =>
    request(app)
      .post("/api/v1/couriers/bookings")
      .set(owner.headers)
      .send({ id, orderId, courier, weightGrams: 1_200, instructions: "Call before coming" });
  const order = async (id: string) =>
    (await request(app).get(`/api/v1/orders/${id}`).set(owner.headers).expect(200)).body.data;
  return { shop, owner, customer, picker, checkout, move, packed, book, order };
}

async function enableCouriers(s: Awaited<ReturnType<typeof courierShop>>) {
  const branchId = s.shop.branch.id;
  await setting(s.owner.headers, "online.couriers", ["steadfast", "pathao"], branchId);
  await setting(s.owner.headers, "online.courierHomeDistrict", "Bogura", branchId);
  await setting(s.owner.headers, "online.courierFeeOutsidePaisa", 13_050, branchId);
  // INT-14 (D-215): Pathao is booked by its own city and zone ids.
  await request(app)
    .post("/api/v1/couriers/locations/sync")
    .set(s.owner.headers)
    .send({ courier: "pathao" })
    .expect(200);
  await request(app)
    .put("/api/v1/couriers/location-maps")
    .set(s.owner.headers)
    .send({ courier: "pathao", district: "Dhaka", cityId: "1", zoneId: "12" })
    .expect(200);
}

const webhook = (courier: string, body: object, secret = WEBHOOK_SECRET) =>
  request(app)
    .post(`/api/v1/webhooks/couriers/${courier}`)
    .set("Authorization", `Bearer ${secret}`)
    .send(body);

describe("courier parcels for out-of-area orders (ONL-18, INT-03, D-171)", () => {
  it("charges by district, books, tracks to delivery and takes the cash in with the remittance", async () => {
    const s = await courierShop();
    const branchId = s.shop.branch.id;

    // Not offered yet: the checkout says so.
    const refused = await s.checkout();
    expect(refused.status).toBe(422);
    expect(JSON.stringify(refused.body)).toContain("courier_unavailable");
    await enableCouriers(s);
    const noDistrict = await s.checkout({ line: "House 1", area: "Mirpur 10" });
    expect(JSON.stringify(noDistrict.body)).toContain("Choose the district");

    // Out of the home district: ৳130.50; the shop's pin gives the distance.
    await request(app)
      .patch(`/api/v1/branches/${branchId}`)
      .set(s.owner.headers)
      .send({ location: SATMATHA })
      .expect(200);
    const placed = await s.checkout();
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    expect(placed.body.data).toMatchObject({
      fulfilment: "courier",
      deliveryFeePaisa: 13_050,
      totalPaisa: 36_050,
    });
    const placedOrder = await s.order(placed.body.data.id as string);
    expect(placedOrder.address).toMatchObject({ district: "Dhaka", location: MIRPUR });
    expect(placedOrder.distanceM).toBeGreaterThan(150_000);
    expect(placedOrder.deliverBy).toBeTruthy();
    await s
      .move(s.owner.headers, placedOrder.id as string, "cancel", { reason: "Test" })
      .expect(200);

    const packed = await s.packed();
    expect(packed.codDuePaisa).toBe(36_050);
    // Not sent out or delivered by our own riders.
    const dispatched = await s.move(s.owner.headers, packed.id, "dispatch");
    expect(dispatched.status).toBe(409);
    expect(dispatched.body.error.message).toContain("courier picks it up");
    const delivered = await s.move(s.owner.headers, packed.id, "deliver", {
      codCollectedPaisa: 36_050,
    });
    expect(delivered.status).toBe(409);

    // A courier the branch does not use is refused; Steadfast books, collecting whole taka.
    const redx = await s.book(packed.id, "redx");
    expect(redx.body.error.details.rule).toBe("COURIER_UNAVAILABLE");
    const bookingId = newId();
    const booked = await s.book(packed.id, "steadfast", bookingId);
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    expect(booked.body.data).toMatchObject({
      status: "booked",
      courier: "steadfast",
      codPaisa: 36_000,
      weightGrams: 1_200,
      recipient: { phone: expect.any(String), district: "Dhaka" },
    });
    const consignment = booked.body.data.consignmentId as string;
    // The fake courier's ids start with its name: "STEADFAST-000001-ab12" matches, "PATHAO-1" not.
    expect(consignment).toMatch(/^STEADFAST-/);
    expect((await s.book(packed.id, "steadfast", bookingId)).status).toBe(200);
    const twice = await s.book(packed.id, "pathao");
    expect(twice.body.error.details.rule).toBe("COURIER_BOOKING_INVALID");

    const label = await request(app)
      .get(`/api/v1/couriers/bookings/${bookingId}/label`)
      .set(s.owner.headers)
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => done(null, Buffer.concat(chunks)));
      });
    expect(label.status).toBe(200);
    expect(label.headers["content-type"]).toBe("application/pdf");
    expect((label.body as Buffer).subarray(0, 4).toString()).toBe("%PDF");
    expect((await s.order(packed.id)).courier).toMatchObject({ id: bookingId, status: "booked" });

    // A webhook is only a nudge: without the secret it is refused; with it we ask the courier.
    setFakeParcel(consignment, { status: "picked_up", note: "Picked up from the shop" });
    expect(
      (await webhook("steadfast", { consignment_id: consignment }, "x".repeat(32))).status,
    ).toBe(401);
    const nudged = await webhook("steadfast", { consignment_id: consignment });
    expect(nudged.status).toBe(202);
    expect(nudged.body.data).toEqual({ received: true });
    expect((await webhook("steadfast", { consignment_id: "UNKNOWN-1" })).body.data).toEqual({
      received: false,
    });
    expect((await s.order(packed.id)).status).toBe("out_for_delivery");
    const shippedSms = [...devOutbox()].reverse().find((sent) => sent.text.includes(consignment));
    expect(shippedSms?.text).toContain("Steadfast");

    // The tracking job finds the delivery; the cash due is owed by the courier now.
    setFakeParcel(consignment, { status: "delivered", collectedPaisa: 36_000, chargePaisa: 6_000 });
    const tracked = await trackDue(new Date(Date.now() + 31 * MINUTE));
    expect(tracked.checked).toBeGreaterThanOrEqual(1);
    const done = await s.order(packed.id);
    expect(done).toMatchObject({ status: "delivered", codCollectedPaisa: 36_050 });
    expect(done.courier).toMatchObject({ status: "delivered", collectedPaisa: 36_000 });
    // Its cash is not handed in at a till: it comes with the courier's remittance.
    const till = await buildTerminal(db, { branchId });
    await request(app)
      .post("/api/v1/shifts")
      .set(s.owner.headers)
      .send({ id: newId(), terminalId: till.id, openingFloatPaisa: 100_000 })
      .expect(201);
    const handIn = await request(app)
      .post("/api/v1/orders/cod-settlements")
      .set(s.owner.headers)
      .send({ id: newId(), orderIds: [packed.id] });
    expect(handIn.status).toBe(409);
    expect(handIn.body.error.message).toContain("courier's remittance");

    // The remittance: our parcel plus a line that is not ours.
    const bankId = newId();
    await request(app)
      .post("/api/v1/cash-accounts")
      .set(s.owner.headers)
      .send({
        id: bankId,
        type: "bank",
        name: `Steadfast payouts ${bankId.slice(-6)}`,
        branchId,
        bankName: "City Bank",
        accountNo: "1100223355",
      })
      .expect(201);
    const reference = `SF-${newId().slice(-8)}`;
    const body = {
      id: newId(),
      courier: "steadfast",
      paidOn: businessDateOf(new Date()),
      reference,
      cashAccountId: bankId,
      netPaisa: 30_500,
      lines: [
        { consignmentId: consignment.toLowerCase(), codPaisa: 36_000, feePaisa: 6_000 },
        { consignmentId: "NOT-OURS-9", codPaisa: 500, feePaisa: 0 },
      ],
    };
    const wrong = await request(app)
      .post("/api/v1/couriers/remittances")
      .set(s.owner.headers)
      .send({ ...body, id: newId(), netPaisa: 30_000 });
    expect(wrong.body.error.details.rule).toBe("SETTLEMENT_MISMATCH");
    const created = await request(app)
      .post("/api/v1/couriers/remittances")
      .set(s.owner.headers)
      .send(body);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({
      status: "draft",
      codPaisa: 36_500,
      feePaisa: 6_000,
      matchedLines: 1,
      exceptionLines: 1,
    });
    expect(created.body.data.lines.map((line: { match: string }) => line.match)).toEqual([
      "matched",
      "unmatched",
    ]);
    const again = await request(app)
      .post("/api/v1/couriers/remittances")
      .set(s.owner.headers)
      .send({ ...body, id: newId() });
    expect(again.status).toBe(409);

    const strict = await request(app)
      .post(`/api/v1/couriers/remittances/${body.id}/post`)
      .set(s.owner.headers)
      .send({});
    expect(strict.body.error.details.rule).toBe("SETTLEMENT_MISMATCH");
    const posted = await request(app)
      .post(`/api/v1/couriers/remittances/${body.id}/post`)
      .set(s.owner.headers)
      .send({ acceptExceptions: true, note: "Unknown ৳5 from Steadfast" });
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    expect(posted.body.data.status).toBe("posted");
    const journal = await journalOf("courier_remittance", body.id);
    expect(journal).toMatchObject({
      cod_receivable: -36_050,
      courier_charges: 6_000,
      cash_rounding: 50,
      other_income: -500,
    });
    expect(Object.values(journal).reduce((sum, value) => sum + value, 0)).toBe(0);
    const [remitted] = await db
      .select()
      .from(courierBookings)
      .where(eq(courierBookings.id, bookingId));
    expect(remitted?.remittanceId).toBe(body.id);
    const repost = await request(app)
      .post(`/api/v1/couriers/remittances/${body.id}/post`)
      .set(s.owner.headers)
      .send({ acceptExceptions: true });
    expect(repost.status).toBe(409);

    const list = await request(app)
      .get(`/api/v1/couriers/bookings?branchId=${branchId}&unremitted=true`)
      .set(s.owner.headers);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.data.map((row: { id: string }) => row.id)).not.toContain(bookingId);
  });

  it("keeps a refused booking, cancels one not picked up and brings a returned parcel back", async () => {
    const s = await courierShop();
    await enableCouriers(s);
    const packed = await s.packed();

    refuseNextFakeParcel();
    const failed = await s.book(packed.id, "pathao");
    expect(failed.status, JSON.stringify(failed.body)).toBe(201);
    expect(failed.body.data).toMatchObject({ status: "failed", error: expect.any(String) });

    const first = await s.book(packed.id, "pathao");
    expect(first.body.data.status).toBe("booked");
    const cancelled = await request(app)
      .post(`/api/v1/couriers/bookings/${first.body.data.id as string}/cancel`)
      .set(s.owner.headers)
      .send({ reason: "Customer will collect from a friend in Bogura" });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body.data.status).toBe("cancelled");

    const second = await s.book(packed.id, "steadfast");
    const bookingId = second.body.data.id as string;
    const consignment = second.body.data.consignmentId as string;
    // Still with the courier: the order cannot come back into stock.
    const early = await s.move(s.owner.headers, packed.id, "return", {
      reason: "Refused",
      restock: true,
    });
    expect(early.status).toBe(409);

    setFakeParcel(consignment, { status: "returned", note: "Customer refused" });
    const refreshed = await request(app)
      .post(`/api/v1/couriers/bookings/${bookingId}/refresh`)
      .set(s.owner.headers)
      .send({});
    expect(refreshed.status, JSON.stringify(refreshed.body)).toBe(200);
    expect(refreshed.body.data.status).toBe("returned");
    const told = await db
      .select()
      .from(notifications)
      .where(eq(notifications.type, "courier.returned"));
    expect(told.some((row) => JSON.stringify(row.data).includes(packed.id))).toBe(true);

    const back = await s.move(s.owner.headers, packed.id, "return", {
      reason: "Refused at the door",
      restock: true,
    });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    const [row] = await db.select().from(orders).where(eq(orders.id, packed.id));
    expect(row?.status).toBe("returned");
  });
});

describe("courier-safe items (CAT-23, D-190)", () => {
  it("keeps liquid, glass, chilled and frozen items out of courier parcels unless allowed", async () => {
    const s = await courierShop();
    await enableCouriers(s);
    const branchId = s.shop.branch.id;
    // Packed while the oil was not yet marked: the booking still checks the items.
    const packed = await s.packed();
    const productId = s.shop.oil.product.id;
    const marked = await request(app)
      .patch(`/api/v1/products/${productId}`)
      .set(s.owner.headers)
      .send({ courierHazards: ["liquid"] });
    expect(marked.status, JSON.stringify(marked.body)).toBe(200);
    expect(marked.body.data).toMatchObject({
      courierSafe: true,
      courierHazards: ["liquid"],
      courierBlockedBy: ["liquid"],
    });
    const listed = await request(app)
      .get(`/api/v1/products?q=${encodeURIComponent(marked.body.data.name)}`)
      .set(s.owner.headers)
      .expect(200);
    expect(
      listed.body.data.find((row: { id: string }) => row.id === productId)?.courierBlockedBy,
    ).toEqual(["liquid"]);

    const refusedBooking = await s.book(packed.id);
    expect(refusedBooking.status).toBe(422);
    expect(refusedBooking.body.error.details).toMatchObject({
      rule: "COURIER_UNSAFE_ITEMS",
      items: [{ reasons: ["liquid"] }],
    });
    const refusedCheckout = await s.checkout();
    expect(refusedCheckout.status).toBe(422);
    expect(JSON.stringify(refusedCheckout.body)).toContain("courier_unsafe");

    // A shop with sturdy packing allows liquids; the manual flag can never be allowed.
    const flagged = await request(app)
      .put("/api/v1/settings/online.courierAllowedHazards")
      .set(s.owner.headers)
      .send({ value: ["flagged"], branchId });
    expect(flagged.status).toBe(400);
    await setting(s.owner.headers, "online.courierAllowedHazards", ["liquid"], branchId);
    const booked = await s.book(packed.id);
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    expect((await s.checkout()).status).toBe(201);

    // Marked not courier-safe: refused whatever the setting allows.
    await request(app)
      .patch(`/api/v1/products/${productId}`)
      .set(s.owner.headers)
      .send({ courierSafe: false })
      .expect(200);
    const blocked = await s.checkout();
    expect(blocked.status).toBe(422);
    expect(JSON.stringify(blocked.body)).toContain("courier_unsafe");
    // Delivery by the shop's own riders and pickup are not affected.
    const pickup = await s.checkout(DHAKA_ADDRESS, "pickup");
    expect(JSON.stringify(pickup.body)).not.toContain("courier_unsafe");
  });
});

describe("map search and drawn zones (INT-11, ONL-03, D-171)", () => {
  it("finds places through the server and routes a pinned address to the zone drawn around it", async () => {
    const suggestions = await request(app).get("/api/v1/maps/autocomplete?q=satm");
    expect(suggestions.status).toBe(200);
    expect(suggestions.body.data).toEqual([
      { placeId: "fake-satmatha", text: "Satmatha, Bogura", secondary: "Bogura" },
    ]);
    const place = await request(app).get("/api/v1/maps/places/fake-satmatha");
    expect(place.body.data).toMatchObject({ district: "Bogura", location: SATMATHA });
    expect((await request(app).get("/api/v1/maps/places/nowhere")).status).toBe(404);
    const reverse = await request(app).get("/api/v1/maps/reverse?lat=24.85&lng=89.37");
    expect(reverse.body.data.location).toEqual({ lat: 24.85, lng: 89.37 });

    const shop = await onlineShop();
    const square = [
      { lat: 24.83, lng: 89.36 },
      { lat: 24.83, lng: 89.4 },
      { lat: 24.87, lng: 89.4 },
      { lat: 24.87, lng: 89.36 },
    ];
    const zone = await request(app).post("/api/v1/delivery-zones").set(shop.owner.headers).send({
      branchId: shop.branch.id,
      name: "Town centre (drawn)",
      areas: [],
      postcodes: [],
      polygon: square,
      feePaisa: 3_000,
    });
    expect(zone.status, JSON.stringify(zone.body)).toBe(201);
    expect(zone.body.data.polygon).toEqual(square);
    const nothing = await request(app)
      .post("/api/v1/delivery-zones")
      .set(shop.owner.headers)
      .send({ branchId: shop.branch.id, name: "Empty", areas: [], postcodes: [], feePaisa: 3_000 });
    expect(nothing.status).toBe(400);

    const matched = await request(app).get(
      `/api/v1/store/zones/match?lat=${SATMATHA.lat}&lng=${SATMATHA.lng}`,
    );
    expect(matched.status, JSON.stringify(matched.body)).toBe(200);
    expect(matched.body.data).toMatchObject({ polygon: square, feePaisa: 3_000 });
  });
});

describe("courier locations and the phone risk check (INT-13, INT-14, D-215)", () => {
  const API = "/api/v1/couriers";

  it("pulls and imports location lists and maps places to them, most specific first", async () => {
    const { owner } = await onlineShop();
    const synced = await request(app)
      .post(`${API}/locations/sync`)
      .set(owner.headers)
      .send({ courier: "ecourier" });
    expect(synced.status, JSON.stringify(synced.body)).toBe(200);
    expect(synced.body.data).toMatchObject({ courier: "ecourier", deactivated: 0 });
    const zones = await request(app)
      .get(`${API}/locations?courier=ecourier&level=zone&parentId=1`)
      .set(owner.headers);
    expect(zones.body.data.map((zone: { name: string }) => zone.name)).toEqual([
      "Gulshan",
      "Mirpur",
    ]);

    const tag = newId().slice(-6);
    const badNest = await request(app)
      .put(`${API}/location-maps`)
      .set(owner.headers)
      .send({ courier: "ecourier", district: "Gazipur", cityId: "1", zoneId: "11", areaId: "121" });
    expect(badNest.status).toBe(400);
    expect(JSON.stringify(badNest.body)).toContain("not in the chosen zone");
    const district = await request(app)
      .put(`${API}/location-maps`)
      .set(owner.headers)
      .send({ courier: "ecourier", district: "Gazipur", cityId: "1" });
    expect(district.status, JSON.stringify(district.body)).toBe(200);
    const area = await request(app)
      .put(`${API}/location-maps`)
      .set(owner.headers)
      .send({
        courier: "ecourier",
        district: "Gazipur",
        upazila: `Tongi ${tag}`,
        area: `Station Road ${tag}`,
        zoneId: "12",
        areaId: "121",
      });
    expect(area.status, JSON.stringify(area.body)).toBe(200);
    expect(area.body.data).toMatchObject({
      city: null,
      zone: { id: "12", name: "Mirpur", isActive: true },
      courierArea: { id: "121", name: "Mirpur 10" },
    });
    const resolved = await request(app)
      .get(
        `${API}/location-maps/resolve?courier=ecourier&district=Gazipur&upazila=${encodeURIComponent(`tongi ${tag}`)}&area=${encodeURIComponent(`  station road ${tag}`)}`,
      )
      .set(owner.headers);
    expect(resolved.body.data).toMatchObject({
      mapId: area.body.data.id,
      cityId: "1",
      zoneId: "12",
      areaId: "121",
      missing: [],
    });
    const upazilaOnly = await request(app)
      .get(`${API}/location-maps/resolve?courier=ecourier&district=Gazipur&upazila=Kaliakair`)
      .set(owner.headers);
    expect(upazilaOnly.body.data).toMatchObject({ cityId: "1", missing: ["zone", "area"] });
    await request(app)
      .delete(`${API}/location-maps/${area.body.data.id}`)
      .set(owner.headers)
      .expect(204);

    // A file for a courier with no list API: rows left out of the next file are switched off.
    const rows = [
      { level: "city", externalId: `C-${tag}`, name: `City ${tag}` },
      { level: "zone", externalId: `Z-${tag}`, name: `Zone ${tag}`, parentId: `C-${tag}` },
    ];
    const first = await request(app)
      .post(`${API}/locations/import`)
      .set(owner.headers)
      .send({ courier: "paperfly", rows });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data).toMatchObject({ added: 2, updated: 0 });
    const second = await request(app)
      .post(`${API}/locations/import`)
      .set(owner.headers)
      .send({ courier: "paperfly", rows: [{ ...rows[0], name: `Renamed ${tag}` }] });
    expect(second.body.data).toMatchObject({ added: 0, updated: 1, deactivated: 1 });
    const gaps = await request(app)
      .get(`${API}/location-maps/gaps?courier=ecourier`)
      .set(owner.headers);
    expect(gaps.status).toBe(200);
  });

  it("holds a COD parcel for a high-risk phone until someone with the right accepts it", async () => {
    const s = await courierShop();
    await enableCouriers(s);
    const packed = await s.packed();
    const phone = (await s.order(packed.id)).contactPhone as string;
    setFakePhoneRecord(phone, { parcels: 10, delivered: 3, returned: 7, note: null });
    const check = await request(app)
      .post(`${API}/risk-checks`)
      .set(s.owner.headers)
      .send({ branchId: s.shop.branch.id, phone, fresh: true });
    expect(check.status, JSON.stringify(check.body)).toBe(200);
    expect(check.body.data).toMatchObject({ level: "high", successBp: 3000, cached: false });
    expect(check.body.data.phone).not.toBe(phone);
    // End-to-end runs reach fixed records by the last digits (D-227).
    const fixed = async (suffix: string) => {
      const res = await request(app)
        .post(`${API}/risk-checks`)
        .set(s.owner.headers)
        .send({
          branchId: s.shop.branch.id,
          phone: `017${newId().replace(/\D/g, "").slice(-4)}${suffix}`,
          fresh: true,
        });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body.data;
    };
    // (Digits of a fresh id, e.g. "0190f0a0" gives "01900"; https://regex101.com/?regex=%5CD)
    expect(await fixed("9990")).toMatchObject({ level: "high", successBp: 2000 });
    expect(await fixed("9991")).toMatchObject({ successBp: 8000 });
    expect((await fixed("9991")).level).not.toBe("high");

    const held = await s.book(packed.id, "pathao");
    expect(held.status).toBe(422);
    expect(held.body.error.details).toMatchObject({
      rule: "COURIER_RISK_HIGH",
      riskCheck: { level: "high" },
    });
    const keeper = await actor(
      { roles: ["warehouse"], branchIds: [s.shop.branch.id] },
      s.shop.branch.id,
    );
    const refused = await request(app).post(`${API}/bookings`).set(keeper.headers).send({
      id: newId(),
      orderId: packed.id,
      courier: "pathao",
      weightGrams: 900,
      acceptRisk: true,
    });
    expect(refused.status).toBe(403);
    const accepted = await request(app).post(`${API}/bookings`).set(s.owner.headers).send({
      id: newId(),
      orderId: packed.id,
      courier: "pathao",
      weightGrams: 900,
      acceptRisk: true,
    });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
    expect(accepted.body.data).toMatchObject({
      status: "booked",
      riskCheck: { level: "high", cached: false },
      riskAcceptedBy: { id: s.owner.id },
    });

    // An address the courier is not mapped for is refused before the courier is asked.
    const far = await s.packed({ ...DHAKA_ADDRESS, district: "Khulna", area: "Sonadanga" });
    const unmapped = await s.book(far.id, "pathao");
    expect(unmapped.status).toBe(422);
    expect(unmapped.body.error.details).toMatchObject({
      rule: "COURIER_LOCATION_UNMAPPED",
      missing: ["city", "zone"],
    });
  });
});

describe("address geocoding with admin levels (INT-15, D-216)", () => {
  it("reads an address once, keeps it beside the typed address and never over it", async () => {
    const s = await courierShop();
    await enableCouriers(s);
    const tag = newId().slice(-6);
    const address = `House ${tag}, Road 3, Mirpur 10, Dhaka`;
    const first = await request(app)
      .post("/api/v1/couriers/geocode")
      .set(s.owner.headers)
      .send({ address });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data).toMatchObject({
      cached: false,
      result: { provider: "fake", district: "Dhaka", upazila: "Mirpur", postcode: "1216" },
    });
    const again = await request(app)
      .post("/api/v1/couriers/geocode")
      .set(s.owner.headers)
      .send({ address: `  house ${tag},road 3, MIRPUR 10,  dhaka ` });
    expect(again.body.data.cached).toBe(true);
    const unknown = await request(app)
      .post("/api/v1/couriers/geocode")
      .set(s.owner.headers)
      .send({ address: `Nowhere ${tag}` });
    expect(unknown.body.data).toEqual({ result: null, cached: false });

    const placed = await s.checkout();
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const orderId = placed.body.data.id as string;
    // The job reads 25 orders a run, oldest first: run until this one has been read.
    const read = async (runs: number): Promise<void> => {
      const order = await s.order(orderId);
      if (order.geocoded !== null || runs === 0) return;
      await geocodeDue();
      await read(runs - 1);
    };
    await read(40);
    const order = await s.order(orderId);
    expect(order.geocoded).toMatchObject({ upazila: "Mirpur", area: "Mirpur 10" });
    // The typed address, which the order was priced on, is untouched.
    expect(order.address).not.toHaveProperty("upazila");
  });
});
