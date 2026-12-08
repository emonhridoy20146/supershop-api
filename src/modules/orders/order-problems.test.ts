import { and, eq, sql } from "drizzle-orm";
import sharp from "sharp";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import {
  deliverySlots,
  orders,
  products,
  salePayments,
  storeCreditLedger,
  variants,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { systemRole } from "../../test/builders";
import { resetRateLimits } from "../../middleware/rate-limit";
import { actor } from "../inventory/doc-test-helpers";
import { devOutbox } from "../sms/provider";
import { onlineShop, shopper, type Headers } from "../store/test-support";

const app = createApp();
const HOUR = 3_600_000;

beforeAll(async () => {
  await Promise.all(
    (["customer", "picker", "delivery"] as const).map((role) => systemRole(db, role)),
  );
});
beforeEach(() => resetRateLimits());

async function world() {
  const shop = await onlineShop();
  const customer = await shopper();
  const picker = await actor({ roles: ["picker"], branchIds: [shop.branch.id] }, shop.branch.id);
  const rider = await actor({ roles: ["delivery"], branchIds: [shop.branch.id] }, shop.branch.id);
  // Room for several orders (and replacements) in tomorrow's evening slot.
  const slotId = newId();
  await db.insert(deliverySlots).values({
    id: slotId,
    branchId: shop.branch.id,
    weekday: new Date(`${shop.tomorrow}T00:00:00Z`).getUTCDay(),
    startTime: "20:00",
    endTime: "21:00",
    capacity: 20,
  });
  const move = (headers: Headers, id: string, action: string, body: object = {}) =>
    request(app).post(`/api/v1/orders/${id}/${action}`).set(headers).send(body);
  // The delivery code in "Your code 482913 for order …" (rejects "code 12"): https://regex101.com/?regex=code%20(%5Cd%7B4%2C6%7D)
  const code = (number: string) =>
    [...devOutbox()]
      .reverse()
      .find((sent) => sent.template === "order_delivery_code" && sent.text.includes(` ${number} `))
      ?.text.match(/code (\d{4,6})/)?.[1] ?? "";
  /** 1 L oil × `qtyMilli`, delivered and paid in cash at the door (৳230 each + ৳50 delivery). */
  const delivered = async (qtyMilli: number) => {
    await request(app)
      .put("/api/v1/store/cart")
      .set(customer)
      .send({ branchId: shop.branch.id, lines: [{ variantId: shop.oil.variant.id, qtyMilli }] })
      .expect(200);
    const placed = await request(app)
      .post("/api/v1/store/checkout")
      .set(customer)
      .send({
        id: newId(),
        branchId: shop.branch.id,
        fulfilment: "delivery",
        address: { line: "12 College Road", area: "Sadar" },
        slotId,
        slotDate: shop.tomorrow,
      });
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const order = placed.body.data as { id: string; number: string; totalPaisa: number };
    const { owner } = shop;
    const confirmed = await move(owner.headers, order.id, "confirm");
    const itemId = confirmed.body.data.items[0].id as string;
    await move(picker.headers, order.id, "start-picking").expect(200);
    await move(picker.headers, order.id, "pick", {
      lines: [{ itemId, pickedMilli: qtyMilli }],
    }).expect(200);
    await move(picker.headers, order.id, "pack").expect(200);
    await move(owner.headers, order.id, "assign", { userId: rider.id }).expect(200);
    await move(rider.headers, order.id, "dispatch").expect(200);
    const done = await move(rider.headers, order.id, "deliver", {
      codCollectedPaisa: order.totalPaisa,
      otp: code(order.number),
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    return { ...order, itemId };
  };
  const report = (orderId: string, body: object) =>
    request(app).post(`/api/v1/store/orders/${orderId}/problems`).set(customer).send(body);
  const resolve = (id: string, body: object) =>
    request(app).post(`/api/v1/order-problems/${id}/resolve`).set(shop.owner.headers).send(body);
  return { shop, customer, picker, slotId, move, delivered, report, resolve };
}

async function storeCreditOf(customerId: string): Promise<number> {
  const [row] = await db
    .select({ total: sql<string>`coalesce(sum(${storeCreditLedger.amountPaisa}), 0)::text` })
    .from(storeCreditLedger)
    .where(eq(storeCreditLedger.customerId, customerId));
  return Number(row?.total ?? 0);
}

describe("report a problem with a delivered order (ONL-24, D-207)", () => {
  it("credits the wallet for approved units, with a photo, once per unit", async () => {
    const w = await world();
    const order = await w.delivered(2_000);
    const upload = await request(app)
      .post("/api/v1/files")
      .set(w.customer)
      .field("purpose", "order_problem_photo")
      .attach(
        "file",
        await sharp({ create: { width: 60, height: 40, channels: 3, background: "#a33" } })
          .jpeg()
          .toBuffer(),
        { filename: "leak.jpg", contentType: "image/jpeg" },
      );
    expect(upload.status, JSON.stringify(upload.body)).toBe(201);
    const line = { itemId: order.itemId, qtyMilli: 1_000, kind: "damaged" };
    const shown = async () =>
      (await request(app).get(`/api/v1/store/orders/${order.id}`).set(w.customer)).body.data;
    const view = await shown();
    expect(view.items[0]).toMatchObject({
      id: order.itemId,
      deliveredQtyMilli: 2_000,
      reportableQtyMilli: 2_000,
      fresh: false,
      substitute: null,
    });
    expect(view.deliveredAt).not.toBeNull();
    expect(Date.parse(view.problemWindow.freshEndsAt)).toBeLessThan(
      Date.parse(view.problemWindow.endsAt),
    );

    const tooMany = await w.report(order.id, {
      id: newId(),
      lines: [{ ...line, qtyMilli: 3_000 }],
      note: "Leaking",
      remedy: "wallet",
    });
    expect(tooMany.body.error.details.rule).toBe("ORDER_PROBLEM_INVALID");

    const id = newId();
    const reported = await w.report(order.id, {
      id,
      lines: [line],
      note: "One bottle leaked in the bag",
      photoFileIds: [upload.body.data.id],
      remedy: "wallet",
    });
    expect(reported.status, JSON.stringify(reported.body)).toBe(201);
    expect(reported.body.data).toMatchObject({
      status: "open",
      requestedRemedy: "wallet",
      fresh: false,
      refund: { state: "none" },
    });
    expect(reported.body.data.photos).toHaveLength(1);
    expect((await shown()).items[0].reportableQtyMilli).toBe(1_000);
    const mine = await request(app)
      .get(`/api/v1/store/orders/${order.id}/problems`)
      .set(w.customer);
    expect(mine.body.data.map((row: { id: string }) => row.id)).toEqual([id]);
    const queue = await request(app)
      .get(`/api/v1/order-problems?status=open&branchId=${w.shop.branch.id}`)
      .set(w.shop.owner.headers);
    expect(queue.body.data.map((row: { id: string }) => row.id)).toContain(id);

    const customerId = reported.body.data.customer.id as string;
    const before = await storeCreditOf(customerId);
    const approved = await w.resolve(id, { decision: "approve" });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.data).toMatchObject({
      status: "approved",
      remedy: "wallet",
      refund: { state: "credited", amountPaisa: 23_000 },
      lines: [{ approvedQtyMilli: 1_000 }],
    });
    expect(await storeCreditOf(customerId)).toBe(before + 23_000);
    expect((await w.resolve(id, { decision: "reject", note: "Again" })).status).toBe(409);

    // One bottle is left to report; the other is settled.
    const again = await w.report(order.id, {
      id: newId(),
      lines: [{ ...line, qtyMilli: 2_000 }],
      note: "Both",
      remedy: "refund",
    });
    expect(again.body.error.details.rule).toBe("ORDER_PROBLEM_INVALID");
  });

  it("refunds cash only from an open shift, and can be rejected", async () => {
    const w = await world();
    const order = await w.delivered(1_000);
    const id = newId();
    await w
      .report(order.id, {
        id,
        lines: [{ itemId: order.itemId, qtyMilli: 1_000, kind: "wrong_item" }],
        note: "Got sunflower oil",
        remedy: "refund",
      })
      .expect(201);
    const noShift = await w.resolve(id, { decision: "approve" });
    expect(noShift.body.error.details.rule).toBe("SHIFT_NOT_OPEN");
    const picker = await w.resolve(id, { decision: "reject", note: "No" });
    expect(picker.status).toBe(200);
    expect(picker.body.data).toMatchObject({ status: "rejected", resolutionNote: "No" });
    const stranger = await actor(
      { roles: ["picker"], branchIds: [w.shop.branch.id] },
      w.shop.branch.id,
    );
    expect(
      (
        await request(app)
          .post(`/api/v1/order-problems/${id}/resolve`)
          .set(stranger.headers)
          .send({ decision: "approve" })
      ).status,
    ).toBe(403);
  });

  it("closes the window sooner for fresh goods", async () => {
    const w = await world();
    const order = await w.delivered(1_000);
    await db
      .update(orders)
      .set({ deliveredAt: new Date(Date.now() - 30 * HOUR) })
      .where(eq(orders.id, order.id));
    const body = {
      lines: [{ itemId: order.itemId, qtyMilli: 1_000, kind: "poor_quality" }],
      note: "Stale",
      remedy: "wallet",
    };
    // Not fresh: the 72-hour window is open.
    await w.report(order.id, { id: newId(), ...body }).expect(201);
    const [variant] = await db
      .select({ productId: variants.productId })
      .from(variants)
      .where(eq(variants.id, w.shop.oil.variant.id));
    await db
      .update(products)
      .set({ shelfLifeDays: 5 })
      .where(eq(products.id, variant?.productId ?? ""));
    const fresh = await w.report(order.id, {
      id: newId(),
      ...body,
      lines: [{ ...body.lines[0], qtyMilli: 1_000 }],
    });
    // The first report holds the only bottle; a fresh window would refuse it anyway.
    expect(fresh.body.error.details.rule).toBe("ORDER_PROBLEM_INVALID");
    const second = await w.delivered(1_000);
    await db
      .update(orders)
      .set({ deliveredAt: new Date(Date.now() - 30 * HOUR) })
      .where(eq(orders.id, second.id));
    const late = await w.report(second.id, {
      id: newId(),
      ...body,
      lines: [{ ...body.lines[0], itemId: second.itemId }],
    });
    expect(late.body.error.details).toMatchObject({ rule: "ORDER_PROBLEM_INVALID", fresh: true });
  });

  it("sends a replacement paid by the credit the return gave", async () => {
    const w = await world();
    const order = await w.delivered(1_000);
    const id = newId();
    await w
      .report(order.id, {
        id,
        lines: [{ itemId: order.itemId, qtyMilli: 1_000, kind: "damaged" }],
        note: "Cap broken",
        remedy: "replacement",
      })
      .expect(201);
    const approved = await w.resolve(id, {
      decision: "approve",
      slotId: w.slotId,
      slotDate: w.shop.tomorrow,
      note: "Sending another",
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const replacementId = approved.body.data.replacementOrder.id as string;
    const [replacement] = await db.select().from(orders).where(eq(orders.id, replacementId));
    expect(replacement).toMatchObject({
      replacementOfId: order.id,
      replacementCreditPaisa: 23_000,
      deliveryFeePaisa: 0,
      totalPaisa: 23_000,
      paymentMethod: "cod",
    });
    const confirmed = await w.move(w.shop.owner.headers, replacementId, "confirm");
    await w.move(w.picker.headers, replacementId, "start-picking").expect(200);
    await w
      .move(w.picker.headers, replacementId, "pick", {
        lines: [{ itemId: confirmed.body.data.items[0].id, pickedMilli: 1_000 }],
      })
      .expect(200);
    const packed = await w.move(w.picker.headers, replacementId, "pack");
    expect(packed.status, JSON.stringify(packed.body)).toBe(200);
    expect(packed.body.data.codDuePaisa).toBe(0);
    const payments = await db
      .select()
      .from(salePayments)
      .where(
        and(
          eq(salePayments.saleId, packed.body.data.sale.id as string),
          eq(salePayments.method, "store_credit"),
        ),
      );
    expect(payments.map((p) => p.amountPaisa)).toEqual([23_000]);
  });
});
