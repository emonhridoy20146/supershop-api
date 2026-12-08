import { createHmac } from "node:crypto";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { env } from "../../config/env";
import { db } from "../../db/client";
import {
  accounts,
  deliverySlots,
  journalEntries,
  journalLines,
  maskedCalls,
  orders,
  paymentIntents,
  users,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { systemRole } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import { devOutbox } from "../sms/provider";
import { onlineShop, shopper, type Headers } from "../store/test-support";
import { devVoiceCalls, logVoiceProvider, setVoiceProviderForTests } from "./voice-provider";

const app = createApp();
const SECRET = "voice-webhook-secret-for-tests";
const VIRTUAL = "09612345678";
const MERCHANT = {
  tag: "26",
  guid: "bd.gov.bb.bangla-qr",
  merchantId: "MID0012345",
  mcc: "5411",
  merchantName: "SuperShop",
  city: "Sylhet",
};

beforeAll(async () => {
  for (const role of ["customer", "picker", "delivery"] as const) await systemRole(db, role);
  Object.assign(env, { VOICE_WEBHOOK_SECRET: SECRET });
});
afterAll(() => setVoiceProviderForTests(undefined));
beforeEach(() => {
  resetRateLimits();
  setVoiceProviderForTests(logVoiceProvider);
});

const signed = (body: object) => {
  const raw = JSON.stringify(body);
  return {
    raw,
    signature: createHmac("sha256", SECRET).update(raw).digest("hex"),
  };
};

async function world() {
  const shop = await onlineShop();
  await db.update(deliverySlots).set({ capacity: 20 }).where(eq(deliverySlots.id, shop.slotId));
  const customer = await shopper();
  const picker = await actor({ roles: ["picker"], branchIds: [shop.branch.id] }, shop.branch.id);
  const rider = await actor({ roles: ["delivery"], branchIds: [shop.branch.id] }, shop.branch.id);
  const riderPhone = `017${String(Date.now()).slice(-8)}`;
  await db.update(users).set({ phone: riderPhone }).where(eq(users.id, rider.id));
  const move = (headers: Headers, id: string, action: string, body: object = {}) =>
    request(app).post(`/api/v1/orders/${id}/${action}`).set(headers).send(body);
  const setting = (key: string, value: unknown) =>
    request(app)
      .put(`/api/v1/settings/${key}`)
      .set(shop.owner.headers)
      .send({ value, branchId: shop.branch.id })
      .expect(200);
  const out = async () => {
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
        address: { line: "Amberkhana", area: "Sadar" },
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
    await move(shop.owner.headers, order.id, "assign", { userId: rider.id }).expect(200);
    await move(shop.owner.headers, order.id, "dispatch").expect(200);
    const [row] = await db.select().from(orders).where(eq(orders.id, order.id));
    return { ...order, phone: row?.contactPhone ?? "" };
  };
  const code = (number: string) =>
    [...devOutbox()]
      .reverse()
      .find((sent) => sent.template === "order_delivery_code" && sent.text.includes(` ${number} `))
      ?.text.match(/code (\d{4,6})/)?.[1] ?? "";
  return { shop, picker, rider, riderPhone, move, setting, out, code };
}

describe("masked calling (ONL-29, D-210)", () => {
  it("hides the customer's number from the rider, bridges their call and logs it", async () => {
    const w = await world();
    await w.setting("online.maskedCallNumber", VIRTUAL);
    const order = await w.out();
    const asRider = await request(app)
      .get(`/api/v1/orders/${order.id}`)
      .set(w.rider.headers)
      .expect(200);
    expect(asRider.body.data).toMatchObject({ phoneMasked: true });
    expect(asRider.body.data.contactPhone).not.toBe(order.phone);
    const asOwner = await request(app)
      .get(`/api/v1/orders/${order.id}`)
      .set(w.shop.owner.headers)
      .expect(200);
    expect(asOwner.body.data.contactPhone).toBe(order.phone);
    const route = await request(app)
      .get("/api/v1/orders/my-route")
      .set(w.rider.headers)
      .expect(200);
    expect(route.body.data.stops[0].order).toMatchObject({ phoneMasked: true });

    const callId = newId();
    const call = await request(app)
      .post(`/api/v1/orders/${order.id}/calls`)
      .set(w.rider.headers)
      .send({ id: callId });
    expect(call.status, JSON.stringify(call.body)).toBe(201);
    expect(call.body.data).toMatchObject({ status: "ringing", virtualNumber: VIRTUAL });
    expect(devVoiceCalls().at(-1)).toMatchObject({
      reference: callId,
      from: w.riderPhone,
      to: order.phone,
      callerId: VIRTUAL,
    });
    // Another rider of the branch may not call this customer.
    const other = await actor(
      { roles: ["delivery"], branchIds: [w.shop.branch.id] },
      w.shop.branch.id,
    );
    const refused = await request(app)
      .post(`/api/v1/orders/${order.id}/calls`)
      .set(other.headers)
      .send({ id: newId() });
    expect(refused.body.error.details.rule).toBe("MASKED_CALL_NOT_ALLOWED");

    // The provider reports the call; a wrong signature is refused.
    const status = signed({
      event: "status",
      reference: callId,
      status: "completed",
      durationSeconds: 37,
    });
    await request(app)
      .post("/api/v1/webhooks/voice")
      .set("content-type", "application/json")
      .set("x-voice-signature", "00")
      .send(status.raw)
      .expect(401);
    await request(app)
      .post("/api/v1/webhooks/voice")
      .set("content-type", "application/json")
      .set("x-voice-signature", status.signature)
      .send(status.raw)
      .expect(200);
    const [logged] = await db.select().from(maskedCalls).where(eq(maskedCalls.id, callId));
    expect(logged).toMatchObject({
      status: "completed",
      durationSeconds: 37,
      direction: "to_customer",
    });

    // The customer rings the virtual number back and reaches the rider.
    const inbound = signed({ event: "inbound", from: `+88${order.phone}`, to: VIRTUAL });
    const answer = await request(app)
      .post("/api/v1/webhooks/voice")
      .set("content-type", "application/json")
      .set("x-voice-signature", inbound.signature)
      .send(inbound.raw)
      .expect(200);
    expect(answer.body.data).toMatchObject({ connectTo: w.riderPhone, message: null });
    const stranger = signed({ event: "inbound", from: "01999999999", to: VIRTUAL });
    const none = await request(app)
      .post("/api/v1/webhooks/voice")
      .set("content-type", "application/json")
      .set("x-voice-signature", stranger.signature)
      .send(stranger.raw)
      .expect(200);
    expect(none.body.data.connectTo).toBeNull();
    const log = await request(app)
      .get(`/api/v1/orders/${order.id}/calls`)
      .set(w.shop.owner.headers)
      .expect(200);
    expect(log.body.data.map((row: { direction: string }) => row.direction).sort()).toEqual([
      "from_customer",
      "to_customer",
    ]);

    // Without a voice provider the rider is told to call the branch.
    setVoiceProviderForTests(null);
    const off = await request(app)
      .post(`/api/v1/orders/${order.id}/calls`)
      .set(w.rider.headers)
      .send({ id: newId() });
    expect(off.body.error.details.rule).toBe("MASKED_CALL_UNAVAILABLE");
  });
});

describe("Bangla QR at the door (ONL-30, D-210)", () => {
  it("takes part of the cash due by QR, the rest in cash, and clears the receivable", async () => {
    const w = await world();
    const order = await w.out();
    const noMerchant = await request(app)
      .post(`/api/v1/orders/${order.id}/door-qr`)
      .set(w.rider.headers)
      .send({ id: newId() });
    expect(noMerchant.body.error.details.rule).toBe("PAYMENT_PROVIDER_UNAVAILABLE");
    await w.setting("payments.banglaQrMerchant", { ...MERCHANT, callback: false });
    const viewed = await request(app)
      .get(`/api/v1/orders/${order.id}`)
      .set(w.rider.headers)
      .expect(200);
    const due = viewed.body.data.codDuePaisa as number;
    expect(due).toBeGreaterThan(10_000);
    const tooMuch = await request(app)
      .post(`/api/v1/orders/${order.id}/door-qr`)
      .set(w.rider.headers)
      .send({ id: newId(), amountPaisa: due + 1 });
    expect(tooMuch.body.error.details.rule).toBe("COD_MISMATCH");
    const qrId = newId();
    const qr = await request(app)
      .post(`/api/v1/orders/${order.id}/door-qr`)
      .set(w.rider.headers)
      .send({ id: qrId, amountPaisa: 10_000 });
    expect(qr.status, JSON.stringify(qr.body)).toBe(201);
    expect(qr.body.data).toMatchObject({ status: "pending", amountPaisa: 10_000 });
    expect(qr.body.data.qrPayload).toContain(order.number.slice(0, 25));

    // Unpaid, it cannot be used at the door.
    const early = await w.move(w.rider.headers, order.id, "deliver", {
      codCollectedPaisa: due - 10_000,
      codQrIntentId: qrId,
      otp: w.code(order.number),
    });
    expect(early.body.error.details.rule).toBe("PAYMENT_INTENT_INVALID");
    await request(app)
      .post(`/api/v1/orders/${order.id}/door-qr/${qrId}/confirm`)
      .set(w.rider.headers)
      .send({ transactionId: "BQDOOR77" })
      .expect(200);
    const wrongCash = await w.move(w.rider.headers, order.id, "deliver", {
      codCollectedPaisa: due,
      codQrIntentId: qrId,
      otp: w.code(order.number),
    });
    expect(wrongCash.body.error.details).toMatchObject({
      rule: "COD_MISMATCH",
      codDuePaisa: due - 10_000,
    });
    const delivered = await w.move(w.rider.headers, order.id, "deliver", {
      codCollectedPaisa: due - 10_000,
      codQrIntentId: qrId,
      otp: w.code(order.number),
    });
    expect(delivered.status, JSON.stringify(delivered.body)).toBe(200);
    expect(delivered.body.data).toMatchObject({
      codQrPaisa: 10_000,
      codCollectedPaisa: due - 10_000,
      codSettledAt: null,
    });
    const [intent] = await db.select().from(paymentIntents).where(eq(paymentIntents.id, qrId));
    expect(intent).toMatchObject({ appliedPaisa: 10_000, purpose: "order_cod" });
    // MFS and QR receipts debited, the cash-on-delivery receivable credited, for the QR part.
    const lines = await db
      .select({
        key: accounts.systemKey,
        debit: journalLines.debitPaisa,
        credit: journalLines.creditPaisa,
      })
      .from(journalLines)
      .innerJoin(journalEntries, eq(journalEntries.id, journalLines.journalEntryId))
      .innerJoin(accounts, eq(accounts.id, journalLines.accountId))
      .where(and(eq(journalEntries.sourceType, "door_qr"), eq(journalEntries.sourceId, order.id)));
    expect(lines).toEqual(
      expect.arrayContaining([
        { key: "mfs_clearing", debit: 10_000, credit: 0 },
        { key: "cod_receivable", debit: 0, credit: 10_000 },
      ]),
    );
  });
});
