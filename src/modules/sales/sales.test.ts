import { priceCart, type PosCatalogDto, type PricingCustomer } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import {
  auditLog,
  bundleComponents,
  cashMovements,
  creditAccounts,
  customerLedger,
  numberSeries,
  numberSeriesCounters,
  overrides,
  pointsLedger,
  saleInvoices,
  sales,
  settings,
  shifts,
  stockMovements,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch, buildProduct, buildTerminal, TEST_PIN } from "../../test/builders";
import { actor, onHand, openStock } from "../inventory/doc-test-helpers";

const app = createApp();
const URL = "/api/v1/sales";
const HOUR = 3_600_000;

type Headers = Record<string, string>;

async function scene() {
  const branch = await buildBranch(db);
  const terminal = await buildTerminal(db, { branchId: branch.id });
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const manager = await actor(
    { roles: ["manager"], branchIds: [branch.id], pin: TEST_PIN },
    branch.id,
  );
  const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
  await request(app)
    .post("/api/v1/shifts")
    .set(cashier.headers)
    .send({ id: newId(), terminalId: terminal.id, openingFloatPaisa: 100_000 })
    .expect(201);
  return { branch, terminal, owner, manager, cashier };
}

/** What the counter does: price the bill with the catalog it loaded, then send it. */
async function ring(
  headers: Headers,
  cart: {
    customerId?: string | null;
    lines: { id?: string; variantId: string; qtyMilli: number; manualDiscount?: object | null }[];
    payments: object[];
    billDiscount?: object | null;
    couponCodes?: string[];
  },
  options: { expectedTotalPaisa?: number; id?: string } = {},
) {
  const catalog: PosCatalogDto = (await request(app).get("/api/v1/pos/catalog").set(headers)).body
    .data;
  let customer: PricingCustomer | null = null;
  if (cart.customerId) {
    customer = (await request(app).get(`/api/v1/pos/customers/${cart.customerId}`).set(headers))
      .body.data;
  }
  const lines = cart.lines.map((line) => ({ id: line.id ?? newId(), ...line }));
  const priced = priceCart(
    {
      branchId: catalog.branchId,
      channel: "pos",
      at: new Date().toISOString(),
      customerId: cart.customerId ?? null,
      lines: lines.map((line) => ({
        ...line,
        manualDiscount: (line.manualDiscount ?? null) as never,
      })),
      payments: cart.payments as never,
      billDiscount: (cart.billDiscount ?? null) as never,
      couponCodes: cart.couponCodes ?? [],
    },
    { items: catalog.items, promotions: catalog.promotions, customer },
    catalog.rules,
  );
  const body = {
    id: options.id ?? newId(),
    customerId: cart.customerId ?? null,
    lines,
    payments: cart.payments,
    billDiscount: cart.billDiscount ?? null,
    couponCodes: cart.couponCodes ?? [],
    expectedTotalPaisa: options.expectedTotalPaisa ?? priced.totals.totalPaisa,
  };
  const res = await request(app).post(URL).set(headers).send(body);
  return { res, body, priced };
}

async function newCustomer(headers: Headers) {
  const res = await request(app)
    .post("/api/v1/customers")
    .set(headers)
    .send({ id: newId(), name: "Rahim Uddin", loyaltyConsent: true });
  return res.body.data.id as string;
}

describe("sale creation (task 3.9)", () => {
  it("prices the bill again, numbers it, takes stock and cash, and is idempotent", async () => {
    const world = await scene();
    const rice = await buildProduct(db, { variant: { pricePaisa: 9000 } });
    await openStock(app, world.owner.headers, [
      { variantId: rice.variant.id, qtyMilli: 10_000, unitCostPaisa: 7000 },
    ]);
    const promotionId = newId();
    await request(app)
      .post("/api/v1/promotions")
      .set(world.owner.headers)
      .send({
        id: promotionId,
        name: "Rice 10%",
        config: { type: "percent", percentBp: 1000 },
        startsAt: new Date(Date.now() - HOUR).toISOString(),
        targets: [{ type: "variant", id: rice.variant.id }],
      })
      .expect(201);

    const { res, body } = await ring(world.cashier.headers, {
      lines: [{ variantId: rice.variant.id, qtyMilli: 2000 }],
      payments: [{ method: "cash", amountPaisa: 20_000 }],
    });
    expect(res.status).toBe(201);
    const sale = res.body.data;
    expect(sale).toMatchObject({
      id: body.id,
      status: "completed",
      origin: "online",
      terminal: { id: world.terminal.id },
      cashier: { id: world.cashier.id },
      totals: {
        subtotalPaisa: 18_000,
        lineDiscountPaisa: 1800,
        netPaisa: 16_200,
        totalPaisa: 16_200,
        paidPaisa: 20_000,
        changePaisa: 3800,
        creditPaisa: 0,
      },
      lines: [
        {
          lineNo: 1,
          qtyMilli: 2000,
          unitPricePaisa: 9000,
          discountPaisa: 1800,
          promotionId,
          netPaisa: 16_200,
        },
      ],
      payments: [{ method: "cash", amountPaisa: 20_000 }],
      promotions: [{ promotionId, discountPaisa: 1800 }],
      vatRegistered: false,
      needsReview: false,
    });
    expect(sale.lines[0]).not.toHaveProperty("unitCostPaisa");
    expect(sale.invoiceNo).toContain(world.terminal.code);

    // Stock left at the average cost; the drawer holds the cash kept (tendered − change).
    expect(await onHand(rice.variant.id, world.branch.id)).toBe(8000);
    const [movement] = await db
      .select()
      .from(stockMovements)
      .where(and(eq(stockMovements.refType, "sale"), eq(stockMovements.refId, body.id)));
    expect(movement).toMatchObject({ type: "sale", qtyMilli: -2000, unitCostPaisa: 7000 });
    const cash = await db.select().from(cashMovements).where(eq(cashMovements.refId, body.id));
    expect(cash.map((m) => [m.type, m.amountPaisa])).toEqual([["sale", 16_200]]);

    // The same request again returns the same sale.
    const again = await request(app).post(URL).set(world.cashier.headers).send(body);
    expect(again.status).toBe(200);
    expect(again.body.data.invoiceNo).toBe(sale.invoiceNo);
    expect(await onHand(rice.variant.id, world.branch.id)).toBe(8000);
    const actions = (
      await db
        .select({ action: auditLog.action })
        .from(auditLog)
        .where(eq(auditLog.entityId, body.id))
    ).map((r) => r.action);
    expect(actions).toEqual(["sale.completed"]);
    // A manager sees the cost; the shift's X report counts the sale.
    const seen = await request(app).get(`${URL}/${body.id}`).set(world.manager.headers);
    expect(seen.body.data.lines[0].unitCostPaisa).toBe(7000);
  });

  it("refuses a bill whose total changed, and writes nothing (no number is used up)", async () => {
    const world = await scene();
    const soap = await buildProduct(db, { variant: { pricePaisa: 5000 } });
    await openStock(app, world.owner.headers, [
      { variantId: soap.variant.id, qtyMilli: 5000, unitCostPaisa: 3000 },
    ]);
    const stale = await ring(
      world.cashier.headers,
      {
        lines: [{ variantId: soap.variant.id, qtyMilli: 1000 }],
        payments: [{ method: "cash", amountPaisa: 5000 }],
      },
      { expectedTotalPaisa: 4500 },
    );
    expect(stale.res.status).toBe(422);
    expect(stale.res.body.error.details).toMatchObject({
      rule: "PRICING_MISMATCH",
      expectedTotalPaisa: 4500,
      totalPaisa: 5000,
    });
    const short = await ring(world.cashier.headers, {
      lines: [{ variantId: soap.variant.id, qtyMilli: 1000 }],
      payments: [{ method: "cash", amountPaisa: 4000 }],
    });
    expect(short.res.body.error.details.rule).toBe("PAYMENT_MISMATCH");

    // A failure deep in the transaction (no stock while the branch forbids selling below zero)
    // rolls everything back, the invoice number included.
    await db.insert(settings).values({
      id: newId(),
      scope: "branch",
      branchId: world.branch.id,
      key: "sales.allowNegativeStock",
      value: false,
    });
    const tooMany = await ring(world.cashier.headers, {
      lines: [{ variantId: soap.variant.id, qtyMilli: 6000 }],
      payments: [{ method: "cash", amountPaisa: 30_000 }],
    });
    expect(tooMany.res.body.error.details.rule).toBe("NEGATIVE_STOCK");
    expect(
      await db.select().from(saleInvoices).where(eq(saleInvoices.terminalId, world.terminal.id)),
    ).toEqual([]);
    // The refused sale used no number: no counter of the terminal's series moved (ORG-16).
    const counters = await db
      .select({ nextNumber: numberSeriesCounters.nextNumber })
      .from(numberSeriesCounters)
      .innerJoin(numberSeries, eq(numberSeries.id, numberSeriesCounters.seriesId))
      .where(eq(numberSeries.terminalId, world.terminal.id));
    expect(counters.every((row) => row.nextNumber === 1)).toBe(true);
    expect(await onHand(soap.variant.id, world.branch.id)).toBe(5000);
    const ok = await ring(world.cashier.headers, {
      lines: [{ variantId: soap.variant.id, qtyMilli: 1000 }],
      payments: [{ method: "cash", amountPaisa: 5000 }],
    });
    expect(ok.res.status).toBe(201);
    expect(ok.res.body.data.invoiceNo).toMatch(/000001$/);
  });

  it("needs an open shift", async () => {
    const branch = await buildBranch(db);
    const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
    const item = await buildProduct(db);
    const { res } = await ring(cashier.headers, {
      lines: [{ variantId: item.variant.id, qtyMilli: 1000 }],
      payments: [{ method: "cash", amountPaisa: 10_000 }],
    });
    expect(res.body.error.details.rule).toBe("SHIFT_NOT_OPEN");
  });

  it("sells on credit within the limit, and over it only with a manager's approval", async () => {
    resetRateLimits();
    const world = await scene();
    const oil = await buildProduct(db, { variant: { pricePaisa: 20_000 } });
    await openStock(app, world.owner.headers, [
      { variantId: oil.variant.id, qtyMilli: 10_000, unitCostPaisa: 15_000 },
    ]);
    const customerId = await newCustomer(world.cashier.headers);
    await request(app)
      .post("/api/v1/credit-accounts")
      .set(world.owner.headers)
      .send({ customerId, limitPaisa: 50_000, reason: "Regular" })
      .expect(201);

    const first = await ring(world.cashier.headers, {
      customerId,
      lines: [{ variantId: oil.variant.id, qtyMilli: 2000 }],
      payments: [{ method: "credit", amountPaisa: 40_000 }],
    });
    expect(first.res.status).toBe(201);
    expect(first.res.body.data.totals.creditPaisa).toBe(40_000);
    const [account] = await db
      .select()
      .from(creditAccounts)
      .where(eq(creditAccounts.customerId, customerId));
    expect(account?.balancePaisa).toBe(40_000);
    const ledger = await db
      .select()
      .from(customerLedger)
      .where(eq(customerLedger.customerId, customerId));
    expect(ledger.map((e) => [e.type, e.debitPaisa, e.refId])).toEqual([
      ["sale", 40_000, first.body.id],
    ]);

    const over = await ring(world.cashier.headers, {
      customerId,
      lines: [{ variantId: oil.variant.id, qtyMilli: 1000 }],
      payments: [{ method: "credit", amountPaisa: 20_000 }],
    });
    expect(over.res.body.error.details.rule).toBe("APPROVAL_REQUIRED");
    const approval = await request(app).post("/api/v1/overrides").set(world.cashier.headers).send({
      id: newId(),
      type: "credit_limit",
      approverId: world.manager.id,
      pin: TEST_PIN,
      reason: "Pays on Friday",
    });
    expect(approval.status).toBe(201);
    // ৳600 against a ৳500 limit is beyond the 10 % ceiling even with approval.
    const beyond = await ring(world.cashier.headers, {
      customerId,
      lines: [{ variantId: oil.variant.id, qtyMilli: 1000 }],
      payments: [{ method: "credit", amountPaisa: 20_000, approvalId: approval.body.data.id }],
    });
    expect(beyond.res.body.error.details.rule).toBe("CREDIT_OVERRIDE_CEILING");
    const [unused] = await db
      .select()
      .from(overrides)
      .where(eq(overrides.id, approval.body.data.id));
    expect(unused?.usedAt).toBeNull();
    // ৳520 against ৳500 is within the ceiling (৳550) with the approval.
    const ghee = await buildProduct(db, { variant: { pricePaisa: 12_000 } });
    await openStock(app, world.owner.headers, [
      { variantId: ghee.variant.id, qtyMilli: 1000, unitCostPaisa: 9000 },
    ]);
    const within = await ring(world.cashier.headers, {
      customerId,
      lines: [{ variantId: ghee.variant.id, qtyMilli: 1000 }],
      payments: [{ method: "credit", amountPaisa: 12_000, approvalId: approval.body.data.id }],
    });
    expect(within.res.body).toMatchObject({ data: { status: "completed" } });
    const [used] = await db.select().from(overrides).where(eq(overrides.id, approval.body.data.id));
    expect(used).toMatchObject({ refType: "sale", refId: within.body.id });
  });

  it("takes a manual discount above the cashier's limit only with an approval", async () => {
    resetRateLimits();
    const world = await scene();
    const tea = await buildProduct(db, { variant: { pricePaisa: 10_000 } });
    await openStock(app, world.owner.headers, [
      { variantId: tea.variant.id, qtyMilli: 3000, unitCostPaisa: 6000 },
    ]);
    const discount = { kind: "percent", percentBp: 1000, reason: "Torn pack" };
    const refused = await ring(world.cashier.headers, {
      lines: [{ variantId: tea.variant.id, qtyMilli: 1000, manualDiscount: discount }],
      payments: [{ method: "cash", amountPaisa: 9000 }],
    });
    expect(refused.res.body.error.details.rule).toBe("APPROVAL_REQUIRED");
    const approval = await request(app).post("/api/v1/overrides").set(world.cashier.headers).send({
      id: newId(),
      type: "discount",
      approverId: world.manager.id,
      pin: TEST_PIN,
      reason: "Torn pack",
    });
    const approved = await ring(world.cashier.headers, {
      lines: [
        {
          variantId: tea.variant.id,
          qtyMilli: 1000,
          manualDiscount: { ...discount, approvalId: approval.body.data.id },
        },
      ],
      payments: [{ method: "cash", amountPaisa: 9000 }],
    });
    expect(approved.res.status).toBe(201);
    expect(approved.res.body.data.lines[0]).toMatchObject({
      discountKind: "manual",
      discountPaisa: 1000,
    });
    const [used] = await db.select().from(overrides).where(eq(overrides.id, approval.body.data.id));
    expect(used?.refId).toBe(approved.body.id);
  });

  it("earns and redeems loyalty points, and sells a bundle from its components", async () => {
    const world = await scene();
    for (const [key, value] of [
      ["loyalty.enabled", true],
      ["loyalty.earnUnitPaisa", 10_000],
      ["loyalty.redeemValuePaisa", 100],
      ["loyalty.minRedeemPoints", 1],
    ] as const) {
      await db
        .insert(settings)
        .values({ id: newId(), scope: "global", key, value })
        .onConflictDoUpdate({
          target: [settings.scope, settings.branchId, settings.key],
          set: { value },
        });
    }
    try {
      const sugar = await buildProduct(db, { variant: { pricePaisa: 12_000 } });
      const flour = await buildProduct(db, { variant: { pricePaisa: 8000 } });
      const combo = await buildProduct(db, { variant: { pricePaisa: 18_000 } });
      await openStock(app, world.owner.headers, [
        { variantId: sugar.variant.id, qtyMilli: 5000, unitCostPaisa: 9000 },
        { variantId: flour.variant.id, qtyMilli: 5000, unitCostPaisa: 6000 },
      ]);
      await db.insert(bundleComponents).values([
        {
          id: newId(),
          bundleVariantId: combo.variant.id,
          componentVariantId: sugar.variant.id,
          qtyMilli: 1000,
        },
        {
          id: newId(),
          bundleVariantId: combo.variant.id,
          componentVariantId: flour.variant.id,
          qtyMilli: 1000,
        },
      ]);
      const customerId = await newCustomer(world.cashier.headers);
      const bought = await ring(world.cashier.headers, {
        customerId,
        lines: [{ variantId: combo.variant.id, qtyMilli: 2000 }],
        payments: [{ method: "cash", amountPaisa: 36_000 }],
      });
      expect(bought.res.status).toBe(201);
      // ৳360 earns 3 points (one per ৳100); the bundle's components left stock.
      expect(bought.res.body.data.points).toMatchObject({ earned: 3, redeemed: 0 });
      expect(await onHand(sugar.variant.id, world.branch.id)).toBe(3000);
      expect(await onHand(flour.variant.id, world.branch.id)).toBe(3000);
      const [line] = (await request(app).get(`${URL}/${bought.body.id}`).set(world.manager.headers))
        .body.data.lines;
      expect(line.unitCostPaisa).toBe(15_000);

      const paid = await ring(world.cashier.headers, {
        customerId,
        lines: [{ variantId: sugar.variant.id, qtyMilli: 1000 }],
        payments: [
          { method: "points", points: 3 },
          { method: "cash", amountPaisa: 11_700 },
        ],
      });
      expect(paid.res.status).toBe(201);
      expect(paid.res.body.data.points).toMatchObject({ redeemed: 3, redeemedValuePaisa: 300 });
      const entries = await db
        .select()
        .from(pointsLedger)
        .where(eq(pointsLedger.customerId, customerId));
      expect(entries.map((e) => [e.type, e.points]).sort()).toEqual(
        [
          ["earn", 1],
          ["earn", 3],
          ["redeem", -3],
        ].sort(),
      );
    } finally {
      await db.delete(settings).where(eq(settings.key, "loyalty.enabled"));
    }
  });

  it("keeps the queue moving below zero stock and flags the sale", async () => {
    const world = await scene();
    const eggs = await buildProduct(db, { variant: { pricePaisa: 1200 } });
    const { res } = await ring(world.cashier.headers, {
      lines: [{ variantId: eggs.variant.id, qtyMilli: 12_000 }],
      payments: [{ method: "cash", amountPaisa: 14_400 }],
    });
    expect(res.status).toBe(201);
    expect(res.body.data.needsReview).toBe(true);
    expect(res.body.data.lines[0].wentNegative).toBe(true);
    const [row] = await db.select().from(sales).where(eq(sales.id, res.body.data.id));
    expect(row?.reviewNotes).toEqual({ negativeStock: true });
  });
});

describe("payment methods and receipt layout (ORG-06, ORG-07)", () => {
  it("takes only the branch's methods and hands the counter its accounts and receipt layout", async () => {
    const world = await scene();
    const soap = await buildProduct(db, { variant: { pricePaisa: 5000 } });
    for (const [key, value] of [
      ["payments.enabledMethods", ["cash", "card"]],
      ["payments.accounts", [{ method: "card", label: "City Bank POS", number: "TID 4471" }]],
      ["receipt.paperWidthMm", 58],
      ["receipt.showCashier", false],
    ] as const) {
      await db.insert(settings).values({
        id: newId(),
        scope: "branch",
        branchId: world.branch.id,
        key,
        value,
      });
    }
    const catalog = (await request(app).get("/api/v1/pos/catalog").set(world.cashier.headers)).body
      .data;
    expect(catalog.payments).toEqual({
      enabledMethods: ["cash", "card"],
      accounts: [{ method: "card", label: "City Bank POS", number: "TID 4471" }],
      qrImages: [],
      dynamicBanglaQr: false,
    });
    expect(catalog.receipt).toMatchObject({ paperWidthMm: 58, showCashier: false });

    const refused = await ring(world.cashier.headers, {
      lines: [{ variantId: soap.variant.id, qtyMilli: 1000 }],
      payments: [{ method: "bkash", amountPaisa: 5000, reference: "TX1" }],
    });
    expect(refused.res.status).toBe(422);
    expect(refused.res.body.error.details).toMatchObject({
      rule: "PAYMENT_METHOD_DISABLED",
      methods: ["bkash"],
    });
    const ok = await ring(world.cashier.headers, {
      lines: [{ variantId: soap.variant.id, qtyMilli: 1000 }],
      payments: [{ method: "card", amountPaisa: 5000, reference: "1234" }],
    });
    expect(ok.res.status).toBe(201);
    const receipt = (
      await request(app).get(`${URL}/${ok.res.body.data.id}/receipt`).set(world.cashier.headers)
    ).body.data;
    expect(receipt.layout).toMatchObject({ paperWidthMm: 58, showCashier: false });
    expect(receipt.cashierName).toBeNull();
  });
});

describe("offline bills from the web POS (POS-28)", () => {
  it("keeps the counter's prices, flags differences for review and refuses only what cannot be stored", async () => {
    const world = await scene();
    // The shift has been open for two hours; the counter lost its connection meanwhile.
    await db
      .update(shifts)
      .set({ openedAt: new Date(Date.now() - 2 * HOUR) })
      .where(and(eq(shifts.cashierId, world.cashier.id), eq(shifts.status, "open")));
    const tea = await buildProduct(db, { variant: { pricePaisa: 5000 } });
    const offline = (body: object) =>
      request(app)
        .post(URL)
        .set(world.cashier.headers)
        .send({ id: newId(), origin: "offline", ...body });
    const lineAt = (counterUnitPricePaisa: number) => [
      { id: newId(), variantId: tea.variant.id, qtyMilli: 1000, counterUnitPricePaisa },
    ];
    const anHourAgo = new Date(Date.now() - HOUR).toISOString();

    // The price went up on the server after the counter loaded its catalog: the bill keeps ৳45.
    const sold = await offline({
      soldAt: anHourAgo,
      lines: lineAt(4500),
      payments: [{ method: "cash", amountPaisa: 4500 }],
      expectedTotalPaisa: 4500,
    });
    expect(sold.status).toBe(201);
    expect(sold.body.data).toMatchObject({
      origin: "offline",
      soldAt: anHourAgo,
      needsReview: true,
      totals: { totalPaisa: 4500 },
      lines: [{ unitPricePaisa: 4500, priceSource: "override" }],
    });
    expect(sold.body.data.reviewNotes.offline.priceMismatch).toEqual([
      expect.objectContaining({ serverPaisa: 5000, counterPaisa: 4500 }),
    ]);

    // The same upload again (a retry) is the same sale.
    const again = await request(app)
      .post(URL)
      .set(world.cashier.headers)
      .send({
        id: sold.body.data.id,
        origin: "offline",
        soldAt: anHourAgo,
        lines: lineAt(4500),
        payments: [{ method: "cash", amountPaisa: 4500 }],
        expectedTotalPaisa: 4500,
      });
    expect(again.status).toBe(200);

    // What cannot be stored or is out of bounds is refused.
    const short = await offline({
      soldAt: anHourAgo,
      lines: lineAt(5000),
      payments: [{ method: "cash", amountPaisa: 4000 }],
      expectedTotalPaisa: 4000,
    });
    expect(short.body.error.details.rule).toBe("PAYMENT_MISMATCH");
    const old = await offline({
      soldAt: new Date(Date.now() - 25 * HOUR).toISOString(),
      lines: lineAt(5000),
      payments: [{ method: "cash", amountPaisa: 5000 }],
      expectedTotalPaisa: 5000,
    });
    expect(old.body.error.details.rule).toBe("OFFLINE_UPLOAD_TOO_OLD");
    const beforeShift = await offline({
      soldAt: new Date(Date.now() - 3 * HOUR).toISOString(),
      lines: lineAt(5000),
      payments: [{ method: "cash", amountPaisa: 5000 }],
      expectedTotalPaisa: 5000,
    });
    expect(beforeShift.body.error.details.rule).toBe("OFFLINE_OUTSIDE_SHIFT");
    // Online bills keep the strict check and never carry counter prices.
    const online = await request(app)
      .post(URL)
      .set(world.cashier.headers)
      .send({
        id: newId(),
        lines: lineAt(4500),
        payments: [{ method: "cash", amountPaisa: 4500 }],
        expectedTotalPaisa: 4500,
      });
    expect(online.status).toBe(400);

    // A manager clears the flag with a note; the list of flagged sales shows it until then.
    const flagged = await request(app).get(`${URL}?needsReview=true`).set(world.manager.headers);
    expect(flagged.body.data.map((sale: { id: string }) => sale.id)).toContain(sold.body.data.id);
    expect(
      (
        await request(app)
          .post(`${URL}/${sold.body.data.id}/review`)
          .set(world.cashier.headers)
          .send({ note: "ok" })
      ).status,
    ).toBe(403);
    const reviewed = await request(app)
      .post(`${URL}/${sold.body.data.id}/review`)
      .set(world.manager.headers)
      .send({ note: "Price list was updated during the outage" });
    expect(reviewed.status).toBe(200);
    expect(reviewed.body.data.needsReview).toBe(false);
    expect(reviewed.body.data.reviewNotes.review).toMatchObject({
      by: world.manager.id,
      note: "Price list was updated during the outage",
    });
    expect(
      (
        await request(app)
          .post(`${URL}/${sold.body.data.id}/review`)
          .set(world.manager.headers)
          .send({ note: "again" })
      ).status,
    ).toBe(409);
  });
});

describe("offline credit (POS-28, docs/07 §8.8)", () => {
  it("accepts offline credit over the limit for review, never above the offline cap", async () => {
    resetRateLimits();
    const world = await scene();
    await db
      .update(shifts)
      .set({ openedAt: new Date(Date.now() - 2 * HOUR) })
      .where(and(eq(shifts.cashierId, world.cashier.id), eq(shifts.status, "open")));
    const oil = await buildProduct(db, { variant: { pricePaisa: 10_000 } });
    const customerId = await newCustomer(world.cashier.headers);
    await request(app)
      .post("/api/v1/credit-accounts")
      .set(world.owner.headers)
      .send({ customerId, limitPaisa: 15_000, reason: "Regular" })
      .expect(201);
    const onCredit = (qtyMilli: number, amountPaisa: number) =>
      request(app)
        .post(URL)
        .set(world.cashier.headers)
        .send({
          id: newId(),
          origin: "offline",
          soldAt: new Date(Date.now() - HOUR).toISOString(),
          customerId,
          lines: [
            { id: newId(), variantId: oil.variant.id, qtyMilli, counterUnitPricePaisa: 10_000 },
          ],
          payments: [{ method: "credit", amountPaisa }],
          expectedTotalPaisa: amountPaisa,
        });
    // Over the ৳150 limit but under the ৳2,000 offline cap: kept, the account goes over, flagged.
    const over = await onCredit(2000, 20_000);
    expect(over.status).toBe(201);
    expect(over.body.data.needsReview).toBe(true);
    expect(over.body.data.reviewNotes.offline.credit).toBeDefined();
    const [account] = await db
      .select()
      .from(creditAccounts)
      .where(eq(creditAccounts.customerId, customerId));
    expect(account?.balancePaisa).toBe(20_000);
    // Above the offline cap: refused, no override.
    const capped = await onCredit(25_000, 250_000);
    expect(capped.status).toBe(422);
    expect(capped.body.error.details).toMatchObject({
      rule: "OFFLINE_CREDIT_CAP",
      capPaisa: 200_000,
    });
  });
});
