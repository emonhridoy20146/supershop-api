import { and, desc, eq } from "drizzle-orm";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { smsMessages } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { actor } from "../inventory/doc-test-helpers";
import { onlineShop } from "../store/test-support";

const app = createApp();
const MINUTE = 60_000;

beforeEach(() => resetRateLimits());

const randomMobile = () => `018${String(Math.floor(Math.random() * 1e8)).padStart(8, "3")}`;

async function lastPayLinkSms(phone: string) {
  const [row] = await db
    .select()
    .from(smsMessages)
    .where(and(eq(smsMessages.toPhone, phone), eq(smsMessages.template, "order_payment_link")))
    .orderBy(desc(smsMessages.createdAt))
    .limit(1);
  return row;
}

describe("payment links for phone and agent orders (PAY-12, D-204)", () => {
  it("sends the link when the order is placed and again on request, with more time", async () => {
    const shop = await onlineShop();
    const { owner } = shop;
    await request(app)
      .put("/api/v1/settings/payments.onlineGateways")
      .set(owner.headers)
      .send({ value: ["bkash"], branchId: shop.branch.id })
      .expect(200);
    const caller = randomMobile();
    const placed = await request(app)
      .post("/api/v1/orders")
      .set(owner.headers)
      .send({
        id: newId(),
        branchId: shop.branch.id,
        source: "whatsapp",
        customer: { phone: caller, name: "Agent's customer" },
        fulfilment: "pickup",
        paymentMethod: "online",
        lines: [{ variantId: shop.oil.variant.id, qtyMilli: 1_000 }],
      });
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const order = placed.body.data as { id: string; onlinePayment: { payUrl: string } };
    // No WhatsApp provider in tests: the SMS carries it.
    const first = await lastPayLinkSms(caller);
    expect(first?.body).toContain(order.onlinePayment.payUrl);

    // An agent sends it to the person paying, with an hour more.
    const payer = randomMobile();
    const url = `/api/v1/orders/${order.id}/payment-link`;
    const sent = await request(app)
      .post(url)
      .set(owner.headers)
      .send({ phone: payer, channels: ["whatsapp", "sms"], extendMinutes: 60 });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body.data).toMatchObject({
      orderId: order.id,
      payUrl: order.onlinePayment.payUrl,
      channel: "sms",
      attempts: [{ channel: "sms" }],
    });
    expect(sent.body.data.to).not.toBe(payer);
    expect(Date.parse(sent.body.data.payBy)).toBeGreaterThan(Date.now() + 59 * MINUTE);
    expect((await lastPayLinkSms(payer))?.body).toContain(order.onlinePayment.payUrl);

    // Order staff only; rate-limited per order.
    const picker = await actor({ roles: ["picker"], branchIds: [shop.branch.id] }, shop.branch.id);
    expect((await request(app).post(url).set(picker.headers).send({})).status).toBe(403);
    const again = await Promise.all(
      [1, 2, 3, 4, 5].map(() => request(app).post(url).set(owner.headers).send({})),
    );
    expect(again.map((res) => res.status)).toContain(429);
  });

  it("refuses an order that is not waiting for an online payment", async () => {
    const shop = await onlineShop();
    const placed = await request(app)
      .post("/api/v1/orders")
      .set(shop.owner.headers)
      .send({
        id: newId(),
        branchId: shop.branch.id,
        source: "phone",
        customer: { phone: randomMobile(), name: "Cash caller" },
        fulfilment: "pickup",
        lines: [{ variantId: shop.oil.variant.id, qtyMilli: 1_000 }],
      });
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const refused = await request(app)
      .post(`/api/v1/orders/${placed.body.data.id}/payment-link`)
      .set(shop.owner.headers)
      .send({});
    expect(refused.status).toBe(409);
  });
});
