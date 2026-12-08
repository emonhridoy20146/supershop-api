import { and, eq } from "drizzle-orm";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { bins, deliverySlots, locations, orderSlaBreaches } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildProduct, systemRole } from "../../test/builders";
import { actor, openStock } from "../inventory/doc-test-helpers";
import { onlineShop, shopper, type Headers } from "../store/test-support";
import { checkSla } from "./dark-store.service";

const app = createApp();
const MINUTE = 60_000;

beforeAll(async () => {
  for (const role of ["customer", "picker", "delivery"] as const) await systemRole(db, role);
});
beforeEach(() => resetRateLimits());

async function world() {
  const shop = await onlineShop();
  await db.update(deliverySlots).set({ capacity: 20 }).where(eq(deliverySlots.id, shop.slotId));
  const rice = await buildProduct(db, {
    name: "Miniket Rice 5kg",
    isOnline: true,
    variant: { pricePaisa: 42_000 },
  });
  await openStock(app, shop.owner.headers, [
    { variantId: rice.variant.id, qtyMilli: 10_000, unitCostPaisa: 38_000 },
  ]);
  const [shelf] = await db
    .select()
    .from(locations)
    .where(and(eq(locations.branchId, shop.branch.id), eq(locations.isSellable, true)));
  if (!shelf) throw new Error("no sellable location");
  const bin = async (code: string, sortOrder: number, isPickable = true) => {
    const id = newId();
    await db.insert(bins).values({
      id,
      branchId: shop.branch.id,
      locationId: shelf.id,
      code,
      zone: "AMBIENT",
      sortOrder,
      isPickable,
    });
    return id;
  };
  const near = await bin("A-01", 1);
  const far = await bin("A-09", 9);
  const overflow = await bin("RES-1", 50, false);
  const customer = await shopper();
  const picker = await actor({ roles: ["picker"], branchIds: [shop.branch.id] }, shop.branch.id);
  const move = (headers: Headers, id: string, action: string, body: object = {}) =>
    request(app).post(`/api/v1/orders/${id}/${action}`).set(headers).send(body);
  const confirmed = async (lines: { variantId: string; qtyMilli: number }[]) => {
    await request(app)
      .put("/api/v1/store/cart")
      .set(customer)
      .send({ branchId: shop.branch.id, lines })
      .expect(200);
    const placed = await request(app)
      .post("/api/v1/store/checkout")
      .set(customer)
      .send({
        id: newId(),
        branchId: shop.branch.id,
        fulfilment: "delivery",
        address: { line: "Kazir Bazar", area: "Sadar" },
        slotId: shop.slotId,
        slotDate: shop.tomorrow,
      });
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const order = placed.body.data as { id: string; number: string };
    const done = await move(shop.owner.headers, order.id, "confirm").expect(200);
    return { ...order, items: done.body.data.items as { id: string; variantId: string }[] };
  };
  const setting = (key: string, value: unknown) =>
    request(app)
      .put(`/api/v1/settings/${key}`)
      .set(shop.owner.headers)
      .send({ value, branchId: shop.branch.id })
      .expect(200);
  return { shop, rice, near, far, overflow, picker, move, confirmed, setting };
}

describe("dark store (ONL-27, D-209)", () => {
  it("slots products in pick bins and walks one or several orders bin by bin", async () => {
    const w = await world();
    const slots = (body: object) =>
      request(app).put("/api/v1/dark-store/slots").set(w.shop.owner.headers).send(body);
    const refused = await slots({
      branchId: w.shop.branch.id,
      slots: [{ variantId: w.rice.variant.id, binId: w.overflow }],
    });
    expect(refused.body.error.details.rule).toBe("DARK_STORE_SLOT_INVALID");
    await slots({
      branchId: w.shop.branch.id,
      slots: [
        { variantId: w.rice.variant.id, binId: w.near },
        { variantId: w.shop.oil.variant.id, binId: w.far },
      ],
    }).expect(200);
    const listed = await request(app)
      .get(`/api/v1/dark-store/slots?branchId=${w.shop.branch.id}`)
      .set(w.shop.owner.headers)
      .expect(200);
    expect(listed.body.data.map((slot: { bin: { code: string } }) => slot.bin.code)).toEqual([
      "A-01",
      "A-09",
    ]);

    const first = await w.confirmed([
      { variantId: w.shop.oil.variant.id, qtyMilli: 1_000 },
      { variantId: w.rice.variant.id, qtyMilli: 1_000 },
    ]);
    const second = await w.confirmed([{ variantId: w.shop.oil.variant.id, qtyMilli: 2_000 }]);
    const path = await request(app)
      .get(`/api/v1/dark-store/pick-path?orderIds=${first.id},${second.id}`)
      .set(w.picker.headers)
      .expect(200);
    expect(path.body.data.orders.map((order: { tote: string }) => order.tote)).toEqual(["A", "B"]);
    const stops = path.body.data.stops as {
      bin: { code: string } | null;
      lines: { tote: string; variant: { id: string }; qtyMilli: number }[];
    }[];
    expect(stops.map((stop) => stop.bin?.code ?? null)).toEqual(["A-01", "A-09"]);
    expect(stops[0]?.lines.map((line) => line.variant.id)).toEqual([w.rice.variant.id]);
    expect(stops[1]?.lines.map((line) => [line.tote, line.qtyMilli])).toEqual([
      ["A", 1_000],
      ["B", 2_000],
    ]);
    // Out of its slot, a product without bin stock is picked last.
    await slots({
      branchId: w.shop.branch.id,
      slots: [{ variantId: w.rice.variant.id, binId: null }],
    }).expect(200);
    const after = await request(app)
      .get(`/api/v1/dark-store/pick-path?orderIds=${first.id}`)
      .set(w.picker.headers)
      .expect(200);
    expect(
      after.body.data.stops.map((stop: { bin: { code: string } | null }) => stop.bin?.code ?? null),
    ).toEqual(["A-09", null]);

    // Once oil sells online, slotting suggests the first bin of the walk for it.
    await w.move(w.picker.headers, second.id, "start-picking").expect(200);
    await w
      .move(w.picker.headers, second.id, "pick", {
        lines: [{ itemId: second.items[0]?.id, pickedMilli: 2_000 }],
      })
      .expect(200);
    await w.move(w.picker.headers, second.id, "pack").expect(200);
    const suggested = await request(app)
      .get(`/api/v1/dark-store/slotting?branchId=${w.shop.branch.id}`)
      .set(w.shop.owner.headers)
      .expect(200);
    expect(suggested.body.data.lines[0]).toMatchObject({
      rank: 1,
      variant: { id: w.shop.oil.variant.id },
      soldMilli: 2_000,
      currentBin: { code: "A-09" },
      suggestedBin: { code: "A-01" },
      moves: true,
    });
  });

  it("times each stage against the SLA, records a late stage once, and keeps packed orders in a bay", async () => {
    const w = await world();
    await w.setting("online.darkStore", true);
    await w.setting("online.darkStoreSla", {
      acceptMinutes: 2,
      pickMinutes: 10,
      handoverMinutes: 5,
      scheduledLeadMinutes: 90,
    });
    const order = await w.confirmed([{ variantId: w.shop.oil.variant.id, qtyMilli: 1_000 }]);
    const early = await request(app)
      .put(`/api/v1/dark-store/orders/${order.id}/bay`)
      .set(w.picker.headers)
      .send({ bay: "B-2" });
    expect(early.status).toBe(409);
    await w.move(w.picker.headers, order.id, "start-picking").expect(200);
    const board = await request(app)
      .get(`/api/v1/dark-store/board?branchId=${w.shop.branch.id}`)
      .set(w.shop.owner.headers)
      .expect(200);
    expect(board.body.data.darkStore).toBe(true);
    const row = board.body.data.orders.find(
      (candidate: { id: string }) => candidate.id === order.id,
    );
    expect(row).toMatchObject({ stage: "pick", late: false });
    expect(Date.parse(row.dueAt) - Date.parse(row.stageStartedAt)).toBe(10 * MINUTE);

    const later = new Date(Date.now() + 11 * MINUTE);
    expect((await checkSla(later)).late).toBeGreaterThanOrEqual(1);
    await checkSla(later);
    const breaches = await db
      .select()
      .from(orderSlaBreaches)
      .where(eq(orderSlaBreaches.orderId, order.id));
    expect(breaches.map((breach) => breach.stage)).toEqual(["pick"]);

    await w
      .move(w.picker.headers, order.id, "pick", {
        lines: [{ itemId: order.items[0]?.id, pickedMilli: 1_000 }],
      })
      .expect(200);
    await w.move(w.picker.headers, order.id, "pack").expect(200);
    const bay = await request(app)
      .put(`/api/v1/dark-store/orders/${order.id}/bay`)
      .set(w.picker.headers)
      .send({ bay: "b-2" })
      .expect(200);
    expect(bay.body.data.bay).toBe("B-2");
    const page = await request(app)
      .get(`/api/v1/orders/${order.id}`)
      .set(w.shop.owner.headers)
      .expect(200);
    expect(page.body.data).toMatchObject({ bay: "B-2", trip: null });
    const waiting = await request(app)
      .get(`/api/v1/dark-store/board?branchId=${w.shop.branch.id}`)
      .set(w.shop.owner.headers)
      .expect(200);
    expect(
      waiting.body.data.orders.find((candidate: { id: string }) => candidate.id === order.id),
    ).toMatchObject({
      stage: "handover",
      bay: "B-2",
    });
    expect(waiting.body.data.today.pick).toEqual({ onTime: 0, late: 1 });
  });
});
