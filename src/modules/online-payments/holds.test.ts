import { and, eq } from "drizzle-orm";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { journalEntries, notifications, paymentIntents, salePayments } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildProduct } from "../../test/builders";
import { failNextFakeCaptures, fakeCaptures } from "../integrations/payments/fake";
import { actor, openStock } from "../inventory/doc-test-helpers";
import { onlineShop } from "../store/test-support";
import { releaseDue } from "./holds.service";

const app = createApp();
const ORIGIN = { Origin: "http://localhost:3000" };
const HOUR = 3_600_000;

beforeEach(() => resetRateLimits());

const randomMobile = () => `017${String(Math.floor(Math.random() * 1e8)).padStart(8, "5")}`;

/** A shop with bKash, a 1 L oil at ৳230 and loose rice at ৳80 a kg; an order of both. */
async function scene() {
  const shop = await onlineShop();
  const { owner } = shop;
  await request(app)
    .put("/api/v1/settings/payments.onlineGateways")
    .set(owner.headers)
    .send({ value: ["bkash"], branchId: shop.branch.id })
    .expect(200);
  const rice = await buildProduct(db, {
    saleType: "weight",
    isOnline: true,
    variant: { pricePaisa: 8_000 },
  });
  await openStock(app, owner.headers, [
    { variantId: rice.variant.id, qtyMilli: 20_000, unitCostPaisa: 6_000 },
  ]);
  const picker = await actor({ roles: ["picker"], branchIds: [shop.branch.id] }, shop.branch.id);
  const placed = await request(app)
    .post("/api/v1/orders")
    .set(owner.headers)
    .send({
      id: newId(),
      branchId: shop.branch.id,
      source: "phone",
      customer: { phone: randomMobile(), name: "Held payer" },
      fulfilment: "pickup",
      paymentMethod: "online",
      lines: [
        { variantId: shop.oil.variant.id, qtyMilli: 1_000 },
        { variantId: rice.variant.id, qtyMilli: 2_000 },
      ],
    });
  expect(placed.status, JSON.stringify(placed.body)).toBe(201);
  const order = placed.body.data as {
    id: string;
    totalPaisa: number;
    onlinePayment: { payUrl: string };
    items: { id: string; variant: { id: string } }[];
  };
  const move = (headers: Record<string, string>, action: string, body: object = {}) =>
    request(app).post(`/api/v1/orders/${order.id}/${action}`).set(headers).send(body);
  return { shop, owner, picker, rice, order, move };
}

/** The customer pays at bKash, which holds the amount. */
async function payHeld(payUrl: string): Promise<string> {
  const token = payUrl.split("/pay/")[1] ?? "";
  const started = await request(app)
    .post(`/api/v1/public/order-payments/${token}/start`)
    .set(ORIGIN)
    .send({ gateway: "bkash" });
  expect(started.status, JSON.stringify(started.body)).toBe(200);
  const intent = started.body.data.intent as { id: string; redirectUrl: string };
  const page = new URL(intent.redirectUrl);
  const fakePay = await request(app).get(`${page.pathname}${page.search}&status=success`);
  expect(fakePay.status).toBe(303);
  expect((await request(app).get(fakePay.headers.location ?? "")).status).toBe(303);
  return intent.id;
}

async function intentOf(id: string) {
  const [row] = await db.select().from(paymentIntents).where(eq(paymentIntents.id, id));
  return row;
}

describe("payment held, picked amount taken (ONL-23, D-206)", () => {
  it("holds the total plus a margin on weighed items and takes what was picked", async () => {
    const s = await scene();
    // ৳230 oil + 2 kg rice at ৳80 = ৳390; the rice (৳160) is held 10% more: ৳406.
    expect(s.order.totalPaisa).toBe(39_000);
    const intentId = await payHeld(s.order.onlinePayment.payUrl);
    expect(await intentOf(intentId)).toMatchObject({
      status: "authorized",
      amountPaisa: 40_600,
      authorizedPaisa: 40_600,
      voidedAt: null,
    });
    // Nothing is booked while the money is only held.
    expect(
      await db.$count(
        journalEntries,
        and(eq(journalEntries.sourceType, "payment_intent"), eq(journalEntries.sourceId, intentId)),
      ),
    ).toBe(0);
    const shown = await request(app).get(`/api/v1/orders/${s.order.id}`).set(s.owner.headers);
    expect(shown.body.data.onlinePayment).toMatchObject({
      status: "held",
      heldPaisa: 40_600,
      paidPaisa: 0,
    });

    // Held is enough to confirm and pick; the rice weighs in heavier.
    await s.move(s.owner.headers, "confirm").expect(200);
    await s.move(s.picker.headers, "start-picking").expect(200);
    const oilItem = s.order.items.find((item) => item.variant.id === s.shop.oil.variant.id);
    const riceItem = s.order.items.find((item) => item.variant.id === s.rice.variant.id);
    const picked = await s.move(s.picker.headers, "pick", {
      lines: [
        { itemId: oilItem?.id, pickedMilli: 1_000 },
        { itemId: riceItem?.id, pickedMilli: 2_100 },
      ],
    });
    expect(picked.status, JSON.stringify(picked.body)).toBe(200);
    const packed = await s.move(s.picker.headers, "pack");
    expect(packed.status, JSON.stringify(packed.body)).toBe(200);
    // ৳230 + 2.1 kg × ৳80 = ৳398, all taken from the hold; nothing is due at the door.
    expect(packed.body.data).toMatchObject({ totalPaisa: 39_800, codDuePaisa: 0 });
    const intent = await intentOf(intentId);
    expect(intent).toMatchObject({ status: "paid", amountPaisa: 39_800, appliedPaisa: 39_800 });
    expect(intent?.voidedAt).not.toBeNull();
    expect(fakeCaptures().captures).toContainEqual({
      reference: intent?.reference,
      amountPaisa: 39_800,
    });
    const payments = await db
      .select()
      .from(salePayments)
      .where(eq(salePayments.saleId, packed.body.data.sale.id as string));
    expect(payments.map((p) => [p.method, p.amountPaisa])).toEqual([["online", 39_800]]);
  });

  it("releases the hold of a cancelled order", async () => {
    const s = await scene();
    const intentId = await payHeld(s.order.onlinePayment.payUrl);
    await s.move(s.owner.headers, "cancel", { reason: "Customer asked" }).expect(200);
    expect((await intentOf(intentId))?.status).toBe("cancelled");
    await releaseDue();
    const intent = await intentOf(intentId);
    expect(intent?.voidedAt).not.toBeNull();
    expect(fakeCaptures().released).toContain(intent?.reference);
  });

  it("refuses to pack when the hold cannot be taken, and lets a lapsed hold go", async () => {
    const s = await scene();
    const intentId = await payHeld(s.order.onlinePayment.payUrl);
    await s.move(s.owner.headers, "confirm").expect(200);
    await s.move(s.picker.headers, "start-picking").expect(200);
    await s
      .move(s.picker.headers, "pick", {
        lines: s.order.items.map((item) => ({ itemId: item.id, pickedMilli: 1_000 })),
      })
      .expect(200);
    failNextFakeCaptures(1);
    const refused = await s.move(s.picker.headers, "pack");
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.rule).toBe("ORDER_PAYMENT_PENDING");
    expect(await intentOf(intentId)).toMatchObject({ status: "failed" });
    const shown = await request(app).get(`/api/v1/orders/${s.order.id}`).set(s.owner.headers);
    expect(shown.body.data.onlinePayment.heldPaisa).toBe(0);

    // Another order's hold is not taken in time: it lapses, staff are told, and it is released.
    const other = await scene();
    const otherIntent = await payHeld(other.order.onlinePayment.payUrl);
    await releaseDue(new Date(Date.now() + 73 * HOUR));
    const lapsed = await intentOf(otherIntent);
    expect(lapsed?.status).toBe("expired");
    expect(lapsed?.voidedAt).not.toBeNull();
    expect(
      await db.$count(
        notifications,
        and(
          eq(notifications.type, "order.payment_hold_lapsed"),
          eq(notifications.branchId, other.shop.branch.id),
        ),
      ),
    ).toBeGreaterThan(0);
  });

  it("pays in full where holding is switched off", async () => {
    const s = await scene();
    await request(app)
      .put("/api/v1/settings/payments.preAuthorise")
      .set(s.owner.headers)
      .send({ value: false, branchId: s.shop.branch.id })
      .expect(200);
    const intentId = await payHeld(s.order.onlinePayment.payUrl);
    expect(await intentOf(intentId)).toMatchObject({
      status: "paid",
      amountPaisa: 39_000,
      authorizedPaisa: null,
    });
  });
});
