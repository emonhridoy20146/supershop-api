import { eq } from "drizzle-orm";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { branches, deliverySlots, orders } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { systemRole } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import { devOutbox } from "../sms/provider";
import { onlineShop, shopper, type Headers } from "../store/test-support";

const app = createApp();

beforeAll(async () => {
  for (const role of ["customer", "picker", "delivery"] as const) await systemRole(db, role);
});
beforeEach(() => resetRateLimits());

// The shop in Sylhet and three homes east of it, 1, 2 and 3 km along the same road.
const SHOP_PIN = { lat: 24.8949, lng: 91.8687 };
const km = (n: number) => ({ lat: 24.8949, lng: 91.8687 + n * 0.0099 });

async function world() {
  const shop = await onlineShop();
  await db.update(deliverySlots).set({ capacity: 20 }).where(eq(deliverySlots.id, shop.slotId));
  await db.update(branches).set({ location: SHOP_PIN }).where(eq(branches.id, shop.branch.id));
  const customer = await shopper();
  const picker = await actor({ roles: ["picker"], branchIds: [shop.branch.id] }, shop.branch.id);
  const rider = await actor({ roles: ["delivery"], branchIds: [shop.branch.id] }, shop.branch.id);
  const move = (headers: Headers, id: string, action: string, body: object = {}) =>
    request(app).post(`/api/v1/orders/${id}/${action}`).set(headers).send(body);
  const packed = async (location: { lat: number; lng: number }) => {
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
        address: { line: "Zindabazar", area: "Sadar", location },
        slotId: shop.slotId,
        slotDate: shop.tomorrow,
      });
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const order = placed.body.data as { id: string; number: string };
    const confirmed = await move(shop.owner.headers, order.id, "confirm");
    await move(picker.headers, order.id, "start-picking").expect(200);
    await move(picker.headers, order.id, "pick", {
      lines: [{ itemId: confirmed.body.data.items[0].id, pickedMilli: 1_000 }],
    }).expect(200);
    await move(picker.headers, order.id, "pack").expect(200);
    return order;
  };
  const code = (number: string) =>
    [...devOutbox()]
      .reverse()
      .find((sent) => sent.template === "order_delivery_code" && sent.text.includes(` ${number} `))
      ?.text.match(/code (\d{4,6})/)?.[1] ?? "";
  return { shop, rider, picker, move, packed, code };
}

describe("rider trips (ONL-28, D-209)", () => {
  it("plans stops in the best order, hands over only with every bag scanned, ends with the last stop", async () => {
    const w = await world();
    const far = await w.packed(km(3));
    const near = await w.packed(km(1));
    const middle = await w.packed(km(2));
    const id = newId();
    const body = {
      id,
      branchId: w.shop.branch.id,
      riderId: w.rider.id,
      orderIds: [far.id, near.id, middle.id],
    };
    const created = await request(app)
      .post("/api/v1/rider-trips")
      .set(w.shop.owner.headers)
      .send(body);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const trip = created.body.data;
    expect(trip.status).toBe("planned");
    expect(trip.number).toMatch(/^TRP-/);
    expect(trip.stops.map((stop: { order: { id: string } }) => stop.order.id)).toEqual([
      near.id,
      middle.id,
      far.id,
    ]);
    expect(trip.totalM).toBeGreaterThan(2_900);
    expect(trip.totalM).toBeLessThan(3_100);
    expect(trip.navigationUrl).toContain("waypoints=");
    const onTrip = await request(app)
      .get(`/api/v1/orders/${near.id}`)
      .set(w.shop.owner.headers)
      .expect(200);
    expect(onTrip.body.data.trip).toEqual({ id, number: trip.number, status: "planned" });
    // The same id again is the same trip; an order on a live trip cannot go on another.
    await request(app).post("/api/v1/rider-trips").set(w.shop.owner.headers).send(body).expect(200);
    const again = await request(app)
      .post("/api/v1/rider-trips")
      .set(w.shop.owner.headers)
      .send({ ...body, id: newId(), orderIds: [near.id] });
    expect(again.body.error.details.rule).toBe("RIDER_TRIP_INVALID");
    // Nor go out on its own, nor be given to someone else.
    const alone = await w.move(w.shop.owner.headers, near.id, "dispatch");
    expect(alone.body.error.details.rule).toBe("RIDER_TRIP_INVALID");
    const other = await actor(
      { roles: ["delivery"], branchIds: [w.shop.branch.id] },
      w.shop.branch.id,
    );
    const given = await w.move(w.shop.owner.headers, near.id, "assign", { userId: other.id });
    expect(given.body.error.details.rule).toBe("RIDER_TRIP_INVALID");

    // A bag left behind, or one from elsewhere, stops the handover.
    const short = await request(app)
      .post(`/api/v1/rider-trips/${id}/handover`)
      .set(w.shop.owner.headers)
      .send({ scanned: [near.number, middle.number] });
    expect(short.body.error.details).toMatchObject({
      rule: "RIDER_TRIP_SCAN_MISMATCH",
      missing: [far.number],
    });
    const extra = await request(app)
      .post(`/api/v1/rider-trips/${id}/handover`)
      .set(w.shop.owner.headers)
      .send({ scanned: [near.number, middle.number, far.number, "ORD-XX-1"] });
    expect(extra.body.error.details).toMatchObject({ unknown: ["ORD-XX-1"] });
    const out = await request(app)
      .post(`/api/v1/rider-trips/${id}/handover`)
      .set(w.shop.owner.headers)
      .send({ scanned: [far.number, near.number.toLowerCase(), middle.id] });
    expect(out.status, JSON.stringify(out.body)).toBe(200);
    expect(out.body.data.status).toBe("out");
    expect(out.body.data.handedOverBy.id).toBe(w.shop.owner.id);
    const rows = await db.select().from(orders).where(eq(orders.tripId, id));
    expect(rows.every((row) => row.status === "out_for_delivery")).toBe(true);

    // The rider sees the trip as theirs, then delivers every stop; the trip ends.
    const mine = await request(app)
      .get("/api/v1/rider-trips/mine")
      .set(w.rider.headers)
      .expect(200);
    expect(mine.body.data[0].id).toBe(id);
    for (const stop of out.body.data.stops as {
      order: { id: string; number: string; codDuePaisa: number };
    }[]) {
      const delivered = await w.move(w.rider.headers, stop.order.id, "deliver", {
        codCollectedPaisa: stop.order.codDuePaisa,
        otp: w.code(stop.order.number),
      });
      expect(delivered.status, JSON.stringify(delivered.body)).toBe(200);
    }
    const done = await request(app)
      .get(`/api/v1/rider-trips/${id}`)
      .set(w.shop.owner.headers)
      .expect(200);
    expect(done.body.data.status).toBe("completed");
    expect(done.body.data.completedAt).toBeTruthy();
  });

  it("suggests trips by zone and slot within the stop limit, and a planned trip can be cancelled", async () => {
    const w = await world();
    await request(app)
      .put(`/api/v1/settings/online.tripMaxStops`)
      .set(w.shop.owner.headers)
      .send({ value: 2, branchId: w.shop.branch.id })
      .expect(200);
    const a = await w.packed(km(1));
    const b = await w.packed(km(2));
    const c = await w.packed(km(3));
    const suggested = await request(app)
      .get(`/api/v1/rider-trips/suggestions?branchId=${w.shop.branch.id}`)
      .set(w.shop.owner.headers)
      .expect(200);
    const batches = suggested.body.data.batches as { orderIds: string[] }[];
    expect(batches.flatMap((batch) => batch.orderIds).sort()).toEqual([a.id, b.id, c.id].sort());
    expect(suggested.body.data.maxStops).toBe(2);
    expect(batches.map((batch) => batch.orderIds.length)).toEqual([2, 1]);
    expect(batches[0]?.orderIds).toEqual([a.id, b.id]);
    const id = newId();
    await request(app)
      .post("/api/v1/rider-trips")
      .set(w.shop.owner.headers)
      .send({ id, branchId: w.shop.branch.id, riderId: w.rider.id, orderIds: [a.id] })
      .expect(201);
    const cancelled = await request(app)
      .post(`/api/v1/rider-trips/${id}/cancel`)
      .set(w.shop.owner.headers)
      .send({ reason: "Rain" })
      .expect(200);
    expect(cancelled.body.data).toMatchObject({
      status: "cancelled",
      cancelReason: "Rain",
      stops: [],
    });
    // Off the trip the order goes out on its own again.
    await w.move(w.shop.owner.headers, a.id, "dispatch").expect(200);
  });
});
