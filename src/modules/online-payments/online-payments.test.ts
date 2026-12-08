import { createHmac } from "node:crypto";
import { priceCart, type PosCatalogDto } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import {
  accounts,
  journalEntries,
  journalLines,
  notifications,
  orders,
  paymentIntents,
  paymentRefunds,
  salePayments,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import {
  buildBranch,
  buildProduct,
  buildTerminal,
  systemRole,
  TEST_PIN,
} from "../../test/builders";
import { actor, openStock } from "../inventory/doc-test-helpers";
import { failNextFakeRefunds, fakeRefunds, fakeTransactionId } from "../integrations/payments/fake";
import { cancelUnpaidOnline } from "../orders/orders.service";
import { onlineShop, shopper, type Headers } from "../store/test-support";
import { expireDue } from "./intents.service";
import { processDue } from "./refunds.service";

const app = createApp();
const ORIGIN = { Origin: "http://localhost:3000" };
const QR_SECRET = "test-bangla-qr-callback-secret";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

beforeAll(async () => {
  for (const role of ["customer", "picker"] as const) await systemRole(db, role);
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

/** Runs the refunds job a little ahead of the clock, so rows written "now" are due. */
const runRefunds = (at = Date.now()) => processDue(new Date(at + 1_000));

async function store() {
  const shop = await onlineShop();
  // These scenarios pay in full (D-170); payment holds (ONL-23, D-206) are in holds.test.ts.
  await setting(shop.owner.headers, "payments.preAuthorise", false, shop.branch.id);
  const customer = await shopper();
  const picker = await actor({ roles: ["picker"], branchIds: [shop.branch.id] }, shop.branch.id);
  const place = async (qtyMilli: number) => {
    await request(app)
      .put("/api/v1/store/cart")
      .set(customer)
      .send({ branchId: shop.branch.id, lines: [{ variantId: shop.oil.variant.id, qtyMilli }] })
      .expect(200);
    return request(app).post("/api/v1/store/checkout").set(customer).send({
      id: newId(),
      branchId: shop.branch.id,
      fulfilment: "pickup",
      paymentMethod: "online",
    });
  };
  const move = (headers: Headers, id: string, action: string, body: object = {}) =>
    request(app).post(`/api/v1/orders/${id}/${action}`).set(headers).send(body);
  return { shop, customer, picker, place, move };
}

type Store = Awaited<ReturnType<typeof store>>;

/** The token at the end of an order's pay link. */
const tokenOf = (payUrl: string) => payUrl.split("/pay/")[1] ?? "";

/** The customer opens the gateway and pays (the fake gateway pays at once and comes back). */
async function pay(token: string, gateway = "bkash", status = "success") {
  const started = await request(app)
    .post(`/api/v1/public/order-payments/${token}/start`)
    .set(ORIGIN)
    .send({ gateway });
  expect(started.status, JSON.stringify(started.body)).toBe(200);
  const intent = started.body.data.intent as { id: string; redirectUrl: string };
  return { intent, back: () => comeBack(intent.redirectUrl, status) };
}

async function comeBack(redirectUrl: string, status: string) {
  const page = new URL(redirectUrl);
  const fakePay = await request(app).get(`${page.pathname}${page.search}&status=${status}`);
  expect(fakePay.status).toBe(303);
  const returned = await request(app).get(fakePay.headers.location ?? "");
  expect(returned.status, JSON.stringify(returned.body)).toBe(303);
  return returned.headers.location ?? "";
}

async function placedAndPaid(s: Store, qtyMilli: number) {
  const placed = await s.place(qtyMilli);
  expect(placed.status, JSON.stringify(placed.body)).toBe(201);
  const order = placed.body.data as {
    id: string;
    totalPaisa: number;
    onlinePayment: { payUrl: string };
  };
  const token = tokenOf(order.onlinePayment.payUrl);
  const attempt = await pay(token);
  await attempt.back();
  return { order, token, intentId: attempt.intent.id };
}

describe("online orders paid through a gateway (ONL-14, INT-01, D-170)", () => {
  it("waits for the payment, applies it at packing and sends back what was not billed", async () => {
    const s = await store();
    const { owner } = s.shop;

    // No gateway offered: paying online is refused at checkout.
    const refused = await s.place(2_000);
    expect(refused.status).toBe(422);
    expect(JSON.stringify(refused.body)).toContain("online_payment_unavailable");
    await setting(owner.headers, "payments.onlineGateways", ["bkash", "nagad"], s.shop.branch.id);

    const placed = await s.place(2_000);
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const order = placed.body.data;
    expect(order.onlinePayment).toMatchObject({
      status: "awaiting",
      amountPaisa: 46_000,
      paidPaisa: 0,
      payUrl: expect.stringContaining("/pay/"),
    });
    expect(order.onlinePayment.payBy).toBeTruthy();
    // Not confirmed (or picked) before the money is in.
    const early = await s.move(owner.headers, order.id, "confirm");
    expect(early.body.error.details.rule).toBe("ORDER_PAYMENT_PENDING");

    // The pay page: a signed link, no account needed; a forged one is not found.
    const token = tokenOf(order.onlinePayment.payUrl as string);
    const page = await request(app).get(`/api/v1/public/order-payments/${token}`);
    expect(page.status).toBe(200);
    expect(page.headers["cache-control"]).toContain("no-store");
    expect(page.body.data).toMatchObject({
      orderNumber: order.number,
      status: "awaiting",
      amountPaisa: 46_000,
      gateways: ["bkash", "nagad"],
      intent: null,
    });
    const forged = `${token.slice(0, 32)}${"0".repeat(24)}`;
    expect((await request(app).get(`/api/v1/public/order-payments/${forged}`)).status).toBe(404);
    const sslcommerz = await request(app)
      .post(`/api/v1/public/order-payments/${token}/start`)
      .set(ORIGIN)
      .send({ gateway: "sslcommerz" });
    expect(sslcommerz.body.error.details.rule).toBe("PAYMENT_PROVIDER_UNAVAILABLE");

    // A first try is abandoned; the second pays. The customer's browser is never believed:
    // the gateway is asked (the fake one answers from the return's status).
    const first = await pay(token, "nagad");
    expect(first.intent.redirectUrl).toContain("/fake-pay?");
    const second = await pay(token, "bkash");
    const [abandoned] = await db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.id, first.intent.id));
    expect(abandoned?.status).toBe("cancelled");
    const landing = await second.back();
    expect(landing).toContain(`/pay/${token}?attempt=${second.intent.id}`);
    await second.back();
    const [paid] = await db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.id, second.intent.id));
    expect(paid).toMatchObject({
      status: "paid",
      amountPaisa: 46_000,
      confirmedVia: "callback",
      transactionId: fakeTransactionId(paid?.reference ?? ""),
    });
    // Paid twice back from the gateway: posted once.
    expect(await journalOf("payment_intent", second.intent.id)).toEqual({
      gateway_clearing: 46_000,
      order_prepayments: -46_000,
    });
    expect(
      await db.$count(
        notifications,
        and(eq(notifications.type, "order.paid"), eq(notifications.branchId, s.shop.branch.id)),
      ),
    ).toBeGreaterThan(0);

    // The abandoned attempt is paid after all: not needed, so it goes straight back.
    await first.back();
    const [late] = await db
      .select()
      .from(paymentRefunds)
      .where(eq(paymentRefunds.intentId, first.intent.id));
    expect(late).toMatchObject({ reason: "duplicate", amountPaisa: 46_000, status: "requested" });

    const shown = await request(app).get(`/api/v1/orders/${order.id}`).set(owner.headers);
    expect(shown.body.data.onlinePayment).toMatchObject({
      status: "paid",
      paidPaisa: 92_000,
      refundedPaisa: 46_000,
      payUrl: null,
    });
    const confirmed = await s.move(owner.headers, order.id, "confirm");
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);

    // Only one bottle is there: the sale is ৳230, paid from the prepayment; ৳230 goes back.
    await s.move(s.picker.headers, order.id, "start-picking").expect(200);
    const itemId = confirmed.body.data.items[0].id as string;
    const picked = await s.move(s.picker.headers, order.id, "pick", {
      lines: [{ itemId, pickedMilli: 1_000 }],
    });
    expect(picked.status, JSON.stringify(picked.body)).toBe(200);
    const packed = await s.move(s.picker.headers, order.id, "pack");
    expect(packed.status, JSON.stringify(packed.body)).toBe(200);
    expect(packed.body.data).toMatchObject({ totalPaisa: 23_000, codDuePaisa: 0 });
    const saleId = packed.body.data.sale.id as string;
    const payments = await db.select().from(salePayments).where(eq(salePayments.saleId, saleId));
    expect(payments.map((p) => [p.method, p.amountPaisa])).toEqual([["online", 23_000]]);
    expect((await journalOf("sale", saleId)).order_prepayments).toBe(23_000);
    const adjusted = await db
      .select()
      .from(paymentRefunds)
      .where(
        and(
          eq(paymentRefunds.intentId, second.intent.id),
          eq(paymentRefunds.reason, "order_adjusted"),
        ),
      );
    expect(adjusted.map((row) => row.amountPaisa)).toEqual([23_000]);

    // The job sends both refunds; each, once the gateway agrees, moves the money back.
    await runRefunds();
    const sent = fakeRefunds().map((row) => row.refundId);
    expect(sent).toEqual(expect.arrayContaining([late?.id, adjusted[0]?.id]));
    expect(await journalOf("payment_refund", adjusted[0]?.id ?? "")).toEqual({
      order_prepayments: 23_000,
      gateway_clearing: -23_000,
    });
    const refunds = await request(app)
      .get("/api/v1/online-payments/refunds")
      .query({ intentId: second.intent.id })
      .set(owner.headers);
    expect(refunds.body.data).toEqual([
      expect.objectContaining({ status: "succeeded", reason: "order_adjusted" }),
    ]);

    // A return of the bottle at the counter goes back through bKash (never as cash, D-170).
    const till = await buildTerminal(db, { branchId: s.shop.branch.id });
    await request(app)
      .post("/api/v1/shifts")
      .set(owner.headers)
      .send({ id: newId(), terminalId: till.id, openingFloatPaisa: 0 })
      .expect(201);
    const sale = await request(app).get(`/api/v1/sales/${saleId}`).set(owner.headers);
    const returned = await request(app)
      .post(`/api/v1/sales/${saleId}/returns`)
      .set(owner.headers)
      .send({
        id: newId(),
        lines: [{ saleItemId: sale.body.data.lines[0].id, qtyMilli: 1_000 }],
        reason: "Leaking bottle",
      });
    expect(returned.status, JSON.stringify(returned.body)).toBe(201);
    const forReturn = await db
      .select()
      .from(paymentRefunds)
      .where(
        and(
          eq(paymentRefunds.intentId, second.intent.id),
          eq(paymentRefunds.reason, "sale_return"),
        ),
      );
    expect(forReturn).toEqual([
      expect.objectContaining({ amountPaisa: 23_000, saleReturnId: returned.body.data.id }),
    ]);
    const [closed] = await db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.id, second.intent.id));
    expect(closed).toMatchObject({ appliedPaisa: 0, refundedPaisa: 46_000, status: "refunded" });
  });

  it("refunds a cancelled order, retries a refused refund and lets staff try again", async () => {
    const s = await store();
    const { owner } = s.shop;
    await setting(owner.headers, "payments.onlineGateways", ["bkash"], s.shop.branch.id);
    const { order, intentId } = await placedAndPaid(s, 1_000);
    // Refunds left due by earlier tests go first: the fake gateway's refusals are for this one.
    await runRefunds(Date.now() + DAY);
    const cancelled = await s.move(owner.headers, order.id, "cancel", { reason: "Out of stock" });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    const [refund] = await db
      .select()
      .from(paymentRefunds)
      .where(eq(paymentRefunds.intentId, intentId));
    expect(refund).toMatchObject({ reason: "order_cancelled", amountPaisa: 23_000 });
    const id = refund?.id ?? "";

    // Refused every time: tried after 1, 5, 15, 60, 240 and 720 minutes, then given up.
    failNextFakeRefunds(7);
    let at = Date.now();
    for (const wait of [0, 1, 5, 15, 60, 240, 720]) {
      at += wait * MINUTE;
      await runRefunds(at);
    }
    const [failed] = await db.select().from(paymentRefunds).where(eq(paymentRefunds.id, id));
    expect(failed).toMatchObject({ status: "failed", attempts: 7 });
    expect(failed?.lastError).toContain("refused");
    expect(
      await db.$count(
        notifications,
        and(
          eq(notifications.type, "payment_refund.failed"),
          eq(notifications.branchId, s.shop.branch.id),
        ),
      ),
    ).toBe(1);
    expect(await journalOf("payment_refund", id)).toEqual({});

    failNextFakeRefunds(0);
    const retried = await request(app)
      .post(`/api/v1/online-payments/refunds/${id}/retry`)
      .set(owner.headers)
      .send({});
    expect(retried.status, JSON.stringify(retried.body)).toBe(200);
    expect(retried.body.data.status).toBe("requested");
    await runRefunds();
    const done = await request(app).get(`/api/v1/online-payments/refunds/${id}`).set(owner.headers);
    expect(done.body.data).toMatchObject({ status: "succeeded", attempts: 1 });
    expect(
      (
        await request(app)
          .post(`/api/v1/online-payments/refunds/${id}/retry`)
          .set(owner.headers)
          .send({})
      ).status,
    ).toBe(409);

    // A manual refund cannot take more than is left.
    const tooMuch = await request(app)
      .post(`/api/v1/online-payments/intents/${intentId}/refunds`)
      .set(owner.headers)
      .send({ id: newId(), amountPaisa: 100, reason: "Paid twice" });
    expect(tooMuch.body.error.details.rule).toBe("PAYMENT_REFUND_EXCEEDS");
  });

  it("cancels an order not paid in time and returns money that arrives too late", async () => {
    const s = await store();
    const { owner } = s.shop;
    await setting(owner.headers, "payments.onlineGateways", ["bkash"], s.shop.branch.id);
    const placed = await s.place(1_000);
    const order = placed.body.data;
    const token = tokenOf(order.onlinePayment.payUrl as string);
    const attempt = await pay(token);
    const [row] = await db.select().from(orders).where(eq(orders.id, order.id));
    const after = new Date((row?.onlinePayBy?.getTime() ?? Date.now()) + MINUTE);
    await cancelUnpaidOnline(after);
    const shown = await request(app).get(`/api/v1/orders/${order.id}`).set(owner.headers);
    expect(shown.body.data).toMatchObject({ status: "cancelled" });
    expect(shown.body.data.onlinePayment.status).toBe("cancelled");
    const [open] = await db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.id, attempt.intent.id));
    expect(open?.status).toBe("cancelled");
    // Too late to pay from the page.
    const again = await request(app)
      .post(`/api/v1/public/order-payments/${token}/start`)
      .set(ORIGIN)
      .send({ gateway: "bkash" });
    expect(again.status).toBe(409);
    // The gateway took the money anyway: it goes back.
    await attempt.back();
    const [refund] = await db
      .select()
      .from(paymentRefunds)
      .where(eq(paymentRefunds.intentId, attempt.intent.id));
    expect(refund).toMatchObject({ reason: "order_cancelled", amountPaisa: 23_000 });

    // An attempt nobody finishes expires (after the gateway is asked once more).
    const other = await s.place(1_000);
    const unfinished = await pay(tokenOf(other.body.data.onlinePayment.payUrl as string));
    const [pending] = await db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.id, unfinished.intent.id));
    await expireDue(new Date((pending?.expiresAt.getTime() ?? Date.now()) + MINUTE));
    const [expired] = await db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.id, unfinished.intent.id));
    expect(expired?.status).toBe("expired");
  });
});

const MERCHANT = {
  tag: "26",
  guid: "bd.gov.bb.bangla-qr",
  merchantId: "MID0012345",
  mcc: "5411",
  merchantName: "SuperShop",
  city: "Bogura",
};

async function counter() {
  const branch = await buildBranch(db);
  const till = await buildTerminal(db, { branchId: branch.id });
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const manager = await actor(
    { roles: ["manager"], branchIds: [branch.id], pin: TEST_PIN },
    branch.id,
  );
  const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
  await request(app)
    .post("/api/v1/shifts")
    .set(cashier.headers)
    .send({ id: newId(), terminalId: till.id, openingFloatPaisa: 100_000 })
    .expect(201);
  const rice = await buildProduct(db, { variant: { pricePaisa: 10_000 } });
  await openStock(app, owner.headers, [
    { variantId: rice.variant.id, qtyMilli: 50_000, unitCostPaisa: 8_000 },
  ]);
  const sell = async (payments: object[]) => {
    const catalog: PosCatalogDto = (
      await request(app).get("/api/v1/pos/catalog").set(cashier.headers)
    ).body.data;
    const lines = [{ id: newId(), variantId: rice.variant.id, qtyMilli: 1_000 }];
    const priced = priceCart(
      {
        branchId: catalog.branchId,
        channel: "pos",
        at: new Date().toISOString(),
        customerId: null,
        lines,
        payments: [],
        couponCodes: [],
      },
      { items: catalog.items, promotions: catalog.promotions, coupons: [], customer: null },
      catalog.rules,
    );
    return request(app).post("/api/v1/sales").set(cashier.headers).send({
      id: newId(),
      customerId: null,
      lines,
      payments,
      couponCodes: [],
      expectedTotalPaisa: priced.totals.totalPaisa,
    });
  };
  const qr = (amountPaisa = 10_000) =>
    request(app)
      .post("/api/v1/online-payments/intents/qr")
      .set(cashier.headers)
      .send({ id: newId(), terminalId: till.id, amountPaisa });
  return { branch, till, owner, manager, cashier, sell, qr };
}

function signed(body: object) {
  const raw = JSON.stringify(body);
  return {
    raw,
    signature: `sha256=${createHmac("sha256", QR_SECRET).update(raw).digest("hex")}`,
  };
}

describe("dynamic Bangla QR at the counter (POS-25, INT-02, D-170)", () => {
  it("shows the bill's QR, takes it once confirmed and uses it for one bill only", async () => {
    const c = await counter();
    // No merchant account: no QR, and a static-QR payment by reference still works.
    expect((await c.qr()).body.error.details.rule).toBe("PAYMENT_PROVIDER_UNAVAILABLE");
    const staticQr = await c.sell([
      { method: "bangla_qr", amountPaisa: 10_000, reference: "TRX-STATIC-1" },
    ]);
    expect(staticQr.status, JSON.stringify(staticQr.body)).toBe(201);

    await setting(
      c.owner.headers,
      "payments.banglaQrMerchant",
      { ...MERCHANT, callback: false },
      c.branch.id,
    );
    const created = await c.qr();
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const intent = created.body.data;
    expect(intent).toMatchObject({ provider: "bangla_qr", status: "pending", amountPaisa: 10_000 });
    // EMV QR payload format indicator "01" first. Matches "000201…"; rejects "0101…".
    // https://regex101.com/?regex=%5E000201&testString=00020101021226
    expect(intent.qrPayload).toMatch(/^000201/);
    expect(intent.qrPayload).toContain(intent.reference);

    // With a merchant account the bill must carry the QR it was paid by.
    const bare = await c.sell([{ method: "bangla_qr", amountPaisa: 10_000, reference: "X1" }]);
    expect(bare.body.error.details.rule).toBe("PAYMENT_INTENT_INVALID");
    const unpaid = await c.sell([
      { method: "bangla_qr", amountPaisa: 10_000, intentId: intent.id },
    ]);
    expect(unpaid.body.error.details.rule).toBe("PAYMENT_INTENT_INVALID");

    const confirmed = await request(app)
      .post(`/api/v1/online-payments/intents/${intent.id}/confirm`)
      .set(c.cashier.headers)
      .send({ transactionId: "BQ7H3K9" });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect(confirmed.body.data).toMatchObject({ status: "paid", confirmedVia: "manual" });
    const sold = await c.sell([{ method: "bangla_qr", amountPaisa: 10_000, intentId: intent.id }]);
    expect(sold.status, JSON.stringify(sold.body)).toBe(201);
    const [payment] = await db
      .select()
      .from(salePayments)
      .where(eq(salePayments.saleId, sold.body.data.id));
    expect(payment?.reference).toBe("BQ7H3K9");
    const twice = await c.sell([{ method: "bangla_qr", amountPaisa: 10_000, intentId: intent.id }]);
    expect(twice.body.error.details.rule).toBe("PAYMENT_INTENT_INVALID");

    // A transaction id is used once; a closed QR is not cancelled.
    const next = (await c.qr()).body.data;
    const reused = await request(app)
      .post(`/api/v1/online-payments/intents/${next.id}/confirm`)
      .set(c.cashier.headers)
      .send({ transactionId: "BQ7H3K9" });
    expect(reused.body.error.details.rule).toBe("PAYMENT_INTENT_INVALID");
    const cancel = await request(app)
      .post(`/api/v1/online-payments/intents/${next.id}/cancel`)
      .set(c.cashier.headers)
      .send({ reason: "Paid cash instead" });
    expect(cancel.body.data.status).toBe("cancelled");
    expect(
      (
        await request(app)
          .post(`/api/v1/online-payments/intents/${intent.id}/cancel`)
          .set(c.cashier.headers)
          .send({})
      ).status,
    ).toBe(409);
  });

  it("takes the acquirer's signed confirmation and keeps manual confirmation for supervisors", async () => {
    const c = await counter();
    await setting(
      c.owner.headers,
      "payments.banglaQrMerchant",
      { ...MERCHANT, callback: true },
      c.branch.id,
    );
    const intent = (await c.qr(10_000)).body.data;
    const byCashier = await request(app)
      .post(`/api/v1/online-payments/intents/${intent.id}/confirm`)
      .set(c.cashier.headers)
      .send({ transactionId: "BQCASHIER1" });
    expect(byCashier.status).toBe(403);

    const body = {
      reference: intent.reference,
      amount: "100.00",
      transactionId: `bq${newId().slice(-10)}`,
      status: "SUCCESS",
    };
    const { raw, signature } = signed(body);
    const forged = await request(app)
      .post("/api/v1/webhooks/bangla-qr")
      .set("Content-Type", "application/json")
      // The last hex digit changed. Matches the "f" of "sha256=…f"; leaves the rest.
      // https://regex101.com/?regex=.%24&testString=sha256%3Dabcf
      .set("X-Signature", signature.replace(/.$/, signature.endsWith("0") ? "1" : "0"))
      .send(raw);
    expect(forged.status).toBe(401);
    const wrongAmount = signed({ ...body, amount: "90.00" });
    const short = await request(app)
      .post("/api/v1/webhooks/bangla-qr")
      .set("Content-Type", "application/json")
      .set("X-Signature", wrongAmount.signature)
      .send(wrongAmount.raw);
    expect(short.body.data.status).toBe("pending");
    const good = await request(app)
      .post("/api/v1/webhooks/bangla-qr")
      .set("Content-Type", "application/json")
      .set("X-Signature", signature)
      .send(raw);
    expect(good.status, JSON.stringify(good.body)).toBe(200);
    expect(good.body.data.status).toBe("paid");
    const polled = await request(app)
      .get(`/api/v1/online-payments/intents/${intent.id}`)
      .set(c.cashier.headers);
    expect(polled.body.data).toMatchObject({
      status: "paid",
      confirmedVia: "callback",
      transactionId: body.transactionId.toUpperCase(),
    });
    // No posting of its own: the sale posts the QR payment to MFS receipts.
    expect(await journalOf("payment_intent", intent.id)).toEqual({});
    const sold = await c.sell([{ method: "bangla_qr", amountPaisa: 10_000, intentId: intent.id }]);
    expect(sold.status, JSON.stringify(sold.body)).toBe(201);

    // A supervisor may still confirm by hand when the callback never came.
    const late = (await c.qr(10_000)).body.data;
    const bySupervisor = await request(app)
      .post(`/api/v1/online-payments/intents/${late.id}/confirm`)
      .set(c.manager.headers)
      .send({ transactionId: "BQMANAGER1" });
    expect(bySupervisor.status, JSON.stringify(bySupervisor.body)).toBe(200);
  });
});

describe("gateway settlements (PAY-07, D-170)", () => {
  it("matches the gateway's payout to our payments and refunds and posts it to the bank", async () => {
    const s = await store();
    const { owner } = s.shop;
    await setting(owner.headers, "payments.onlineGateways", ["bkash"], s.shop.branch.id);
    const kept = await placedAndPaid(s, 1_000);
    const back = await placedAndPaid(s, 1_000);
    await s.move(owner.headers, back.order.id, "cancel", { reason: "Customer asked" }).expect(200);
    await runRefunds();
    const [refund] = await db
      .select()
      .from(paymentRefunds)
      .where(eq(paymentRefunds.intentId, back.intentId));
    expect(refund?.status).toBe("succeeded");
    const [paid] = await db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.id, kept.intentId));
    const [paidBack] = await db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.id, back.intentId));

    const bankId = newId();
    await request(app)
      .post("/api/v1/cash-accounts")
      .set(owner.headers)
      .send({
        id: bankId,
        type: "bank",
        name: `bKash payouts ${bankId.slice(-6)}`,
        branchId: s.shop.branch.id,
        bankName: "City Bank",
        accountNo: "1100223344",
      })
      .expect(201);
    const lines = [
      { transactionId: paid?.transactionId, amountPaisa: 23_000, feePaisa: 345 },
      { transactionId: paidBack?.transactionId, amountPaisa: 23_000, feePaisa: 345 },
      { transactionId: refund?.providerRef, amountPaisa: -23_000, feePaisa: 0 },
      { transactionId: "NOT-OURS-1", amountPaisa: 500, feePaisa: 0 },
    ];
    const body = {
      id: newId(),
      provider: "bkash",
      settledOn: new Date().toISOString().slice(0, 10),
      reference: `STL-${newId().slice(-8)}`,
      cashAccountId: bankId,
      netPaisa: 23_000 + 23_000 - 23_000 + 500 - 690,
      lines,
    };
    const wrong = await request(app)
      .post("/api/v1/online-payments/settlements")
      .set(owner.headers)
      .send({ ...body, netPaisa: body.netPaisa + 1 });
    expect(wrong.body.error.details.rule).toBe("SETTLEMENT_MISMATCH");
    const created = await request(app)
      .post("/api/v1/online-payments/settlements")
      .set(owner.headers)
      .send(body);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data.lines.map((line: { match: string }) => line.match)).toEqual([
      "payment",
      "payment",
      "refund",
      "unmatched",
    ]);
    const duplicate = await request(app)
      .post("/api/v1/online-payments/settlements")
      .set(owner.headers)
      .send({ ...body, id: newId() });
    expect(duplicate.status).toBe(409);

    const strict = await request(app)
      .post(`/api/v1/online-payments/settlements/${body.id}/post`)
      .set(owner.headers)
      .send({});
    expect(strict.body.error.details.rule).toBe("SETTLEMENT_MISMATCH");
    const posted = await request(app)
      .post(`/api/v1/online-payments/settlements/${body.id}/post`)
      .set(owner.headers)
      .send({ acceptExceptions: true, note: "Unknown ৳5 credit from bKash" });
    expect(posted.status, JSON.stringify(posted.body)).toBe(200);
    expect(posted.body.data).toMatchObject({
      status: "posted",
      matchedLines: 3,
      exceptionLines: 1,
    });
    const journal = await journalOf("payment_settlement", body.id);
    expect(journal).toMatchObject({
      gateway_clearing: -23_000,
      gateway_fees: 690,
      other_income: -500,
    });
    expect(Object.values(journal).reduce((sum, value) => sum + value, 0)).toBe(0);
    const [settled] = await db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.id, kept.intentId));
    expect(settled?.settlementId).toBe(body.id);

    // Settled once: the same payment in another payout is a duplicate.
    const again = await request(app)
      .post("/api/v1/online-payments/settlements")
      .set(owner.headers)
      .send({
        ...body,
        id: newId(),
        reference: `STL-${newId().slice(-8)}`,
        lines: [lines[0]],
        netPaisa: 23_000 - 345,
      });
    expect(again.body.data.lines[0].match).toBe("duplicate");
    expect(
      (
        await request(app)
          .post(`/api/v1/online-payments/settlements/${again.body.data.id}/cancel`)
          .set(owner.headers)
          .send({})
      ).body.data.status,
    ).toBe("cancelled");

    const today = new Date().toISOString().slice(0, 10);
    const report = await request(app)
      .get("/api/v1/online-payments/reconciliation")
      .query({ from: today, to: today })
      .set(owner.headers);
    expect(report.status, JSON.stringify(report.body)).toBe(200);
    expect(report.body.data.providers).toEqual(
      expect.arrayContaining([expect.objectContaining({ provider: "bkash" })]),
    );
    const cashier = await actor(
      { roles: ["cashier"], branchIds: [s.shop.branch.id] },
      s.shop.branch.id,
    );
    expect(
      (await request(app).get("/api/v1/online-payments/settlements").set(cashier.headers)).status,
    ).toBe(403);
  });
});
