import { priceCart, type PosCatalogDto, type PricingCustomer } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import {
  cashMovements,
  storeCreditLedger,
  pointsLedger,
  receiptCaptures,
  settings,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch, buildProduct, buildTerminal, TEST_PIN } from "../../test/builders";
import { actor, openStock } from "../inventory/doc-test-helpers";
import { getSetting } from "../org/settings.service";

const app = createApp();
type Headers = Record<string, string>;

afterAll(async () => {
  await db.delete(settings).where(eq(settings.key, "loyalty.enabled"));
});

async function scene() {
  resetRateLimits();
  const branch = await buildBranch(db);
  const till = await buildTerminal(db, { branchId: branch.id });
  const desk = await buildTerminal(db, { branchId: branch.id });
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const manager = await actor(
    { roles: ["manager"], branchIds: [branch.id], pin: TEST_PIN },
    branch.id,
  );
  const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
  for (const [who, terminal] of [
    [cashier, till],
    [manager, desk],
  ] as const) {
    await request(app)
      .post("/api/v1/shifts")
      .set(who.headers)
      .send({ id: newId(), terminalId: terminal.id, openingFloatPaisa: 200_000 })
      .expect(201);
  }
  // ৳123.45 rounds to ৳123.00 for cash (step ৳1): 45 paisa of rounding.
  const tea = await buildProduct(db, { variant: { pricePaisa: 12_345 }, vatRateBp: 0 });
  await openStock(app, owner.headers, [
    { variantId: tea.variant.id, qtyMilli: 20_000, unitCostPaisa: 9000 },
  ]);
  const customerRes = await request(app)
    .post("/api/v1/customers")
    .set(owner.headers)
    .send({ id: newId(), name: "Change Keeper" });
  expect(customerRes.status, JSON.stringify(customerRes.body)).toBe(201);
  return { branch, owner, manager, cashier, tea, customerId: customerRes.body.data.id as string };
}

async function ring(
  headers: Headers,
  cart: {
    customerId: string | null;
    variantId: string;
    cashPaisa: number;
    changeCredit?: object;
  },
) {
  const catalog: PosCatalogDto = (await request(app).get("/api/v1/pos/catalog").set(headers)).body
    .data;
  const customer: PricingCustomer | null = cart.customerId
    ? (await request(app).get(`/api/v1/pos/customers/${cart.customerId}`).set(headers)).body.data
    : null;
  const lines = [{ id: newId(), variantId: cart.variantId, qtyMilli: 1000 }];
  const payments = [{ method: "cash", amountPaisa: cart.cashPaisa }];
  const priced = priceCart(
    {
      branchId: catalog.branchId,
      channel: "pos",
      at: new Date().toISOString(),
      customerId: cart.customerId,
      lines,
      payments: payments as never,
      couponCodes: [],
    },
    { items: catalog.items, promotions: catalog.promotions, coupons: [], customer },
    catalog.rules,
  );
  return request(app)
    .post("/api/v1/sales")
    .set(headers)
    .send({
      id: newId(),
      customerId: cart.customerId,
      lines,
      payments,
      expectedTotalPaisa: priced.totals.totalPaisa,
      ...(cart.changeCredit ? { changeCredit: cart.changeCredit } : {}),
    });
}

describe("small change (POS-27, D-195)", () => {
  it("keeps change in the wallet, writes the rounding ledger and takes it back on a void", async () => {
    const world = await scene();
    const { cashier, customerId, tea } = world;

    const noCustomer = await ring(cashier.headers, {
      customerId: null,
      variantId: tea.variant.id,
      cashPaisa: 15_000,
      changeCredit: { to: "wallet", amountPaisa: 700 },
    });
    expect(noCustomer.status).toBe(422);
    expect(noCustomer.body.error.details.rule).toBe("CHANGE_CREDIT_INVALID");
    const tooMuch = await ring(cashier.headers, {
      customerId,
      variantId: tea.variant.id,
      cashPaisa: 15_000,
      changeCredit: { to: "wallet", amountPaisa: 2500 },
    });
    expect(tooMuch.body.error.details).toMatchObject({
      rule: "CHANGE_CREDIT_INVALID",
      maxPaisa: 2000,
    });

    // ৳150 for ৳123: ৳27 change, ৳7 kept in the wallet, ৳20 in notes.
    const sold = await ring(cashier.headers, {
      customerId,
      variantId: tea.variant.id,
      cashPaisa: 15_000,
      changeCredit: { to: "wallet", amountPaisa: 700 },
    });
    expect(sold.status, JSON.stringify(sold.body)).toBe(201);
    expect(sold.body.data.totals).toMatchObject({
      roundingPaisa: -45,
      totalPaisa: 12_300,
      changePaisa: 2700,
    });
    expect(sold.body.data.changeCredit).toEqual({ to: "wallet", amountPaisa: 700, points: null });
    const saleId = sold.body.data.id as string;
    const wallet = await db
      .select()
      .from(storeCreditLedger)
      .where(eq(storeCreditLedger.customerId, customerId));
    expect(wallet.map((row) => [row.type, row.amountPaisa])).toEqual([["change", 700]]);
    const drawer = await db.select().from(cashMovements).where(eq(cashMovements.refId, saleId));
    expect(drawer.map((row) => [row.type, row.amountPaisa])).toEqual([["sale", 13_000]]);

    const notAllowed = await request(app).get("/api/v1/pos/rounding-ledger").set(cashier.headers);
    expect(notAllowed.status).toBe(403);
    const ledger = await request(app)
      .get(`/api/v1/pos/rounding-ledger?branchId=${world.branch.id}`)
      .set(world.owner.headers);
    expect(ledger.status, JSON.stringify(ledger.body)).toBe(200);
    expect(
      ledger.body.data.map((row: { kind: string; amountPaisa: number }) => [
        row.kind,
        row.amountPaisa,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ["sale_rounding", -45],
        ["change_to_wallet", 700],
      ]),
    );
    expect(ledger.body.meta.summary).toEqual(
      expect.arrayContaining([{ kind: "change_to_wallet", count: 1, amountPaisa: 700, points: 0 }]),
    );

    const approval = await request(app).post("/api/v1/overrides").set(cashier.headers).send({
      id: newId(),
      type: "void",
      approverId: world.manager.id,
      pin: TEST_PIN,
      reason: "Approved at the counter",
    });
    expect(approval.status).toBe(201);
    const voided = await request(app)
      .post(`/api/v1/sales/${saleId}/void`)
      .set(world.manager.headers)
      .send({ reason: "Wrong item", approvalId: approval.body.data.id });
    expect(voided.status, JSON.stringify(voided.body)).toBe(200);
    const after = await db
      .select()
      .from(storeCreditLedger)
      .where(eq(storeCreditLedger.customerId, customerId));
    expect(after.map((row) => row.amountPaisa).sort((a, b) => a - b)).toEqual([-700, 700]);
  });

  it("keeps change as whole points while the loyalty programme runs", async () => {
    const world = await scene();
    const off = await ring(world.cashier.headers, {
      customerId: world.customerId,
      variantId: world.tea.variant.id,
      cashPaisa: 15_000,
      changeCredit: { to: "points", amountPaisa: 500 },
    });
    expect(off.body.error.details.rule).toBe("CHANGE_CREDIT_INVALID");
    await db
      .insert(settings)
      .values({ id: newId(), scope: "global", key: "loyalty.enabled", value: true })
      .onConflictDoUpdate({
        target: [settings.scope, settings.branchId, settings.key],
        set: { value: true },
      });
    const pointValue = await getSetting("loyalty.redeemValuePaisa");
    const kept = pointValue * 3;
    const sold = await ring(world.cashier.headers, {
      customerId: world.customerId,
      variantId: world.tea.variant.id,
      cashPaisa: 12_300 + kept,
      changeCredit: { to: "points", amountPaisa: kept },
    });
    expect(sold.status, JSON.stringify(sold.body)).toBe(201);
    expect(sold.body.data.changeCredit).toEqual({ to: "points", amountPaisa: kept, points: 3 });
    const entries = await db
      .select()
      .from(pointsLedger)
      .where(and(eq(pointsLedger.customerId, world.customerId), eq(pointsLedger.type, "change")));
    expect(entries.map((row) => [row.points, row.expiresOn])).toEqual([[3, null]]);
  });
});

describe("e-receipts (POS-33, D-195)", () => {
  it("sends the receipt link through the display's QR capture, once", async () => {
    const world = await scene();
    const sold = await ring(world.cashier.headers, {
      customerId: null,
      variantId: world.tea.variant.id,
      cashPaisa: 12_300,
    });
    expect(sold.status).toBe(201);
    const saleId = sold.body.data.id as string;

    const nowhere = await request(app)
      .post(`/api/v1/sales/${saleId}/e-receipt`)
      .set(world.cashier.headers)
      .send({});
    expect(nowhere.body.error.details.rule).toBe("E_RECEIPT_NO_ADDRESS");

    const captureId = newId();
    const opened = await request(app)
      .post("/api/v1/pos/receipt-captures")
      .set(world.cashier.headers)
      .send({ id: captureId });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    expect(opened.body.data).toMatchObject({
      status: "open",
      path: expect.stringMatching(/^\/rc\//),
    });
    const token = opened.body.data.token as string;
    const [stored] = await db
      .select()
      .from(receiptCaptures)
      .where(eq(receiptCaptures.id, captureId));
    expect(stored?.tokenHash).not.toBe(token);

    const early = await request(app)
      .post(`/api/v1/sales/${saleId}/e-receipt`)
      .set(world.cashier.headers)
      .send({ captureId });
    expect(early.status).toBe(409);
    const page = await request(app).get(`/api/v1/public/receipt-captures/${token}`);
    expect(page.status).toBe(200);
    expect(page.body.data).toMatchObject({ status: "open" });
    const wrong = await request(app)
      .post(`/api/v1/public/receipt-captures/${token}`)
      .send({ channel: "email", phone: "01712345602" });
    expect(wrong.status).toBe(400);
    const filled = await request(app)
      .post(`/api/v1/public/receipt-captures/${token}`)
      .send({ channel: "sms", phone: "01712-345602" });
    expect(filled.status, JSON.stringify(filled.body)).toBe(200);
    expect(filled.body.data.status).toBe("captured");
    const again = await request(app)
      .post(`/api/v1/public/receipt-captures/${token}`)
      .send({ channel: "sms", phone: "01712345603" });
    expect(again.status).toBe(409);
    expect(
      (await request(app).get(`/api/v1/public/receipt-captures/${"x".repeat(43)}`)).status,
    ).toBe(404);

    const seen = await request(app)
      .get(`/api/v1/pos/receipt-captures/${captureId}`)
      .set(world.cashier.headers)
      .expect(200);
    expect(seen.body.data).toMatchObject({ status: "captured", channel: "sms" });
    expect(seen.body.data.address).not.toContain("345602");

    const sent = await request(app)
      .post(`/api/v1/sales/${saleId}/e-receipt`)
      .set(world.cashier.headers)
      .send({ captureId });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.data).toMatchObject({
      channel: "sms",
      attempts: [{ channel: "sms", status: "sent" }],
      link: { path: expect.stringMatching(/^\/r\//) },
    });
    const reused = await request(app)
      .post(`/api/v1/sales/${saleId}/e-receipt`)
      .set(world.cashier.headers)
      .send({ captureId });
    expect(reused.status).toBe(409);

    // A typed number: WhatsApp and e-mail are not set up here, so SMS sends it.
    const typed = await request(app)
      .post(`/api/v1/sales/${saleId}/e-receipt`)
      .set(world.cashier.headers)
      .send({ phone: "01712345604" });
    expect(typed.status, JSON.stringify(typed.body)).toBe(201);
    expect(typed.body.data.channel).toBe("sms");
  });
});
