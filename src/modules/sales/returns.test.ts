import { priceCart, type PosCatalogDto, type PricingCustomer } from "@supershop/shared";
import { and, eq, sql } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import {
  cashMovements,
  coupons,
  creditAccounts,
  customerStoreCredit,
  locations,
  salePromotions,
  stockLevels,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch, buildProduct, buildTerminal, TEST_PIN } from "../../test/builders";
import { actor, onHand, openStock } from "../inventory/doc-test-helpers";

const app = createApp();
const HOUR = 3_600_000;
type Headers = Record<string, string>;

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
  return { branch, owner, manager, cashier };
}

async function sell(
  headers: Headers,
  cart: {
    customerId?: string | null;
    lines: { variantId: string; qtyMilli: number }[];
    payments: object[];
    couponCodes?: string[];
  },
) {
  const catalog: PosCatalogDto = (await request(app).get("/api/v1/pos/catalog").set(headers)).body
    .data;
  const customer: PricingCustomer | null = cart.customerId
    ? (await request(app).get(`/api/v1/pos/customers/${cart.customerId}`).set(headers)).body.data
    : null;
  const lines = cart.lines.map((line) => ({ id: newId(), ...line }));
  const coupons = [];
  for (const code of cart.couponCodes ?? []) {
    coupons.push((await request(app).get(`/api/v1/pos/coupons/${code}`).set(headers)).body.data);
  }
  const priced = priceCart(
    {
      branchId: catalog.branchId,
      channel: "pos",
      at: new Date().toISOString(),
      customerId: cart.customerId ?? null,
      lines,
      payments: cart.payments as never,
      couponCodes: cart.couponCodes ?? [],
    },
    { items: catalog.items, promotions: catalog.promotions, coupons, customer },
    catalog.rules,
  );
  const res = await request(app)
    .post("/api/v1/sales")
    .set(headers)
    .send({
      id: newId(),
      customerId: cart.customerId ?? null,
      lines,
      payments: cart.payments,
      couponCodes: cart.couponCodes ?? [],
      expectedTotalPaisa: priced.totals.totalPaisa,
    });
  expect(res.status).toBe(201);
  return res.body.data;
}

function giveBack(headers: Headers, saleId: string, lines: object[], extra: object = {}) {
  return request(app)
    .post(`/api/v1/sales/${saleId}/returns`)
    .set(headers)
    .send({ id: newId(), lines, reason: "Customer changed their mind", ...extra });
}

async function approval(world: Awaited<ReturnType<typeof scene>>, type: string) {
  const res = await request(app).post("/api/v1/overrides").set(world.cashier.headers).send({
    id: newId(),
    type,
    approverId: world.manager.id,
    pin: TEST_PIN,
    reason: "Approved at the counter",
  });
  expect(res.status).toBe(201);
  return res.body.data.id as string;
}

describe("returns (POS-09)", () => {
  it("refunds each part of a line exactly, puts goods back and takes cash out of the drawer", async () => {
    const world = await scene();
    const juice = await buildProduct(db, { variant: { pricePaisa: 3333 } });
    await openStock(app, world.owner.headers, [
      { variantId: juice.variant.id, qtyMilli: 10_000, unitCostPaisa: 2000 },
    ]);
    const sale = await sell(world.cashier.headers, {
      lines: [{ variantId: juice.variant.id, qtyMilli: 3000 }],
      payments: [{ method: "cash", amountPaisa: 10_000 }],
    });
    const line = sale.lines[0];
    expect(line.netPaisa).toBe(9999);

    expect(
      (await giveBack(world.cashier.headers, sale.id, [{ saleItemId: line.id, qtyMilli: 1000 }]))
        .status,
    ).toBe(403);
    const first = await giveBack(world.manager.headers, sale.id, [
      { saleItemId: line.id, qtyMilli: 1000 },
    ]);
    expect(first.status).toBe(201);
    expect(first.body.data).toMatchObject({
      sale: { id: sale.id, invoiceNo: sale.invoiceNo },
      amountPaisa: 3333,
      creditReducedPaisa: 0,
      // Cash is rounded to the ৳1 step.
      refundPaisa: 3300,
      cashRoundingPaisa: -33,
      refunds: [{ againstMethod: "cash", to: "cash", amountPaisa: 3333 }],
      lines: [{ saleItemId: line.id, qtyMilli: 1000, amountPaisa: 3333, restock: true }],
    });
    expect(first.body.data.number).toMatch(/SR/);
    expect(await onHand(juice.variant.id, world.branch.id)).toBe(8000);
    const refund = await db
      .select()
      .from(cashMovements)
      .where(eq(cashMovements.refId, first.body.data.id));
    expect(refund.map((m) => [m.type, m.amountPaisa])).toEqual([["refund", -3300]]);

    // The rest, one damaged: the parts add up to the line's net exactly.
    const rest = await giveBack(world.manager.headers, sale.id, [
      { saleItemId: line.id, qtyMilli: 2000, restock: false },
    ]);
    expect(rest.body.data.amountPaisa).toBe(6666);
    const [damaged] = await db
      .select()
      .from(locations)
      .where(and(eq(locations.branchId, world.branch.id), eq(locations.type, "damaged")));
    const [inDamaged] = await db
      .select()
      .from(stockLevels)
      .where(
        and(
          eq(stockLevels.variantId, juice.variant.id),
          eq(stockLevels.locationId, damaged?.id ?? ""),
        ),
      );
    expect(inDamaged?.qtyMilli).toBe(2000);
    const more = await giveBack(world.manager.headers, sale.id, [
      { saleItemId: line.id, qtyMilli: 1000 },
    ]);
    expect(more.body.error.details.rule).toBe("RETURN_QTY_EXCEEDED");
    const seen = await request(app).get(`/api/v1/sales/${sale.id}`).set(world.manager.headers);
    expect(seen.body.data.lines[0].returnedMilli).toBe(3000);
    // The sale lists its returns, oldest first (3.16).
    expect(seen.body.data.returns).toMatchObject([
      { id: first.body.data.id, number: first.body.data.number, amountPaisa: 3333 },
      { id: rest.body.data.id, amountPaisa: 6666 },
    ]);

    // The returns list filters by sale, branch, customer and date, newest first.
    const listed = await request(app)
      .get(`/api/v1/sale-returns?saleId=${sale.id}`)
      .set(world.manager.headers);
    expect(listed.status).toBe(200);
    expect(listed.body.data.map((r: { id: string }) => r.id)).toEqual([
      rest.body.data.id,
      first.body.data.id,
    ]);
    expect(listed.body.meta).toMatchObject({ total: 2 });
    const byNumber = await request(app)
      .get(`/api/v1/sale-returns?branchId=${world.branch.id}&q=${first.body.data.number}`)
      .set(world.manager.headers);
    expect(byNumber.body.data.map((r: { id: string }) => r.id)).toEqual([first.body.data.id]);
    const before = await request(app)
      .get(`/api/v1/sale-returns?saleId=${sale.id}&to=2020-01-01`)
      .set(world.manager.headers);
    expect(before.body.data).toEqual([]);
    expect((await request(app).get("/api/v1/sale-returns").set(world.cashier.headers)).status).toBe(
      403,
    );

    // Another branch's staff see neither the list rows nor the return itself.
    const elsewhere = await buildBranch(db);
    const stranger = await actor({ roles: ["manager"], branchIds: [elsewhere.id] }, elsewhere.id);
    const theirs = await request(app)
      .get(`/api/v1/sale-returns?saleId=${sale.id}`)
      .set(stranger.headers);
    expect(theirs.body.data).toEqual([]);
    expect(
      (await request(app).get(`/api/v1/sale-returns/${first.body.data.id}`).set(stranger.headers))
        .status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .get(`/api/v1/sale-returns?branchId=${world.branch.id}`)
          .set(stranger.headers)
      ).status,
    ).toBe(403);
  });

  it("takes a credit sale's return off the balance first, and can refund card payments as store credit", async () => {
    const world = await scene();
    const rice = await buildProduct(db, { variant: { pricePaisa: 10_000 } });
    await openStock(app, world.owner.headers, [
      { variantId: rice.variant.id, qtyMilli: 10_000, unitCostPaisa: 8000 },
    ]);
    const customerId = (
      await request(app)
        .post("/api/v1/customers")
        .set(world.cashier.headers)
        .send({ id: newId(), name: "Credit buyer" })
    ).body.data.id;
    await request(app)
      .post("/api/v1/credit-accounts")
      .set(world.owner.headers)
      .send({ customerId, limitPaisa: 100_000, reason: "Known" })
      .expect(201);

    const onCredit = await sell(world.cashier.headers, {
      customerId,
      lines: [{ variantId: rice.variant.id, qtyMilli: 2000 }],
      payments: [{ method: "credit", amountPaisa: 20_000 }],
    });
    const back = await giveBack(world.manager.headers, onCredit.id, [
      { saleItemId: onCredit.lines[0].id, qtyMilli: 1000 },
    ]);
    expect(back.body.data).toMatchObject({
      amountPaisa: 10_000,
      creditReducedPaisa: 10_000,
      refundPaisa: 0,
      refunds: [],
    });
    const [account] = await db
      .select()
      .from(creditAccounts)
      .where(eq(creditAccounts.customerId, customerId));
    expect(account?.balancePaisa).toBe(10_000);

    const byCard = await sell(world.cashier.headers, {
      customerId,
      lines: [{ variantId: rice.variant.id, qtyMilli: 1000 }],
      payments: [{ method: "card", amountPaisa: 10_000, reference: "AUTH77" }],
    });
    // Store credit is not the branch's way (cash): a manager approves the choice (D-159).
    const unapproved = await giveBack(
      world.manager.headers,
      byCard.id,
      [{ saleItemId: byCard.lines[0].id, qtyMilli: 1000 }],
      { nonCashRefundTo: "store_credit" },
    );
    expect(unapproved.body.error.details.rule).toBe("APPROVAL_REQUIRED");
    const kept = await giveBack(
      world.manager.headers,
      byCard.id,
      [{ saleItemId: byCard.lines[0].id, qtyMilli: 1000 }],
      { nonCashRefundTo: "store_credit", approvalId: await approval(world, "return") },
    );
    expect(kept.body.data).toMatchObject({
      refundPaisa: 10_000,
      refunds: [{ againstMethod: "card", to: "store_credit", amountPaisa: 10_000 }],
    });
    const [credit] = await db
      .select()
      .from(customerStoreCredit)
      .where(eq(customerStoreCredit.customerId, customerId));
    expect(credit?.balancePaisa).toBe(10_000);
    const pos = await request(app)
      .get(`/api/v1/pos/customers/${customerId}`)
      .set(world.cashier.headers);
    expect(pos.body.data.storeCreditPaisa).toBe(10_000);

    // The store credit pays for the next purchase.
    await sell(world.cashier.headers, {
      customerId,
      lines: [{ variantId: rice.variant.id, qtyMilli: 1000 }],
      payments: [{ method: "store_credit", amountPaisa: 10_000 }],
    });
    const [after] = await db
      .select()
      .from(customerStoreCredit)
      .where(eq(customerStoreCredit.customerId, customerId));
    expect(after?.balancePaisa).toBe(0);
  });
});

describe("refunds of electronic payments (D-159, Q-PR6)", () => {
  it("sends bKash money back by the original method when the branch says so", async () => {
    const world = await scene();
    const rice = await buildProduct(db, { variant: { pricePaisa: 10_000 } });
    await openStock(app, world.owner.headers, [
      { variantId: rice.variant.id, qtyMilli: 10_000, unitCostPaisa: 8000 },
    ]);
    await request(app)
      .put("/api/v1/settings/sales.electronicRefundMethod")
      .set(world.owner.headers)
      .send({ value: "original_method_manual", branchId: world.branch.id })
      .expect(200);
    const sale = await sell(world.cashier.headers, {
      lines: [{ variantId: rice.variant.id, qtyMilli: 2000 }],
      payments: [
        { method: "cash", amountPaisa: 5_000 },
        { method: "bkash", amountPaisa: 15_000, reference: "TRX9921" },
      ],
    });
    const back = await giveBack(world.manager.headers, sale.id, [
      { saleItemId: sale.lines[0].id, qtyMilli: 2000 },
    ]);
    expect(back.status, JSON.stringify(back.body)).toBe(201);
    expect(back.body.data).toMatchObject({
      refundPaisa: 20_000,
      refunds: expect.arrayContaining([
        { againstMethod: "bkash", to: "original_method", amountPaisa: 15_000 },
        { againstMethod: "cash", to: "cash", amountPaisa: 5_000 },
      ]),
    });
    // The bKash part comes out of MFS clearing, the cash part out of the till.
    const lines = await db.execute<{ key: string; credit: string }>(
      sql`select a.system_key as key, sum(l.credit_paisa)::text as credit
        from journal_entries e join journal_lines l on l.journal_entry_id = e.id
        join accounts a on a.id = l.account_id
        where e.source_type = 'sale_return' and e.source_id = ${back.body.data.id}
        group by 1`,
    );
    const credit = Object.fromEntries(lines.rows.map((row) => [row.key, Number(row.credit)]));
    expect(credit).toMatchObject({ mfs_clearing: 15_000, cash_tills: 5_000 });

    // Asking for cash instead needs a manager's approval.
    const again = await sell(world.cashier.headers, {
      lines: [{ variantId: rice.variant.id, qtyMilli: 1000 }],
      payments: [{ method: "bkash", amountPaisa: 10_000, reference: "TRX9922" }],
    });
    const cash = await giveBack(
      world.manager.headers,
      again.id,
      [{ saleItemId: again.lines[0].id, qtyMilli: 1000 }],
      { nonCashRefundTo: "cash" },
    );
    expect(cash.body.error.details.rule).toBe("APPROVAL_REQUIRED");
  });
});

describe("buy-X-get-Y returns (D-159, Q-PR7)", () => {
  it("deducts the kept free item's value, and gives it back when the free item returns", async () => {
    const world = await scene();
    const soap = await buildProduct(db, { variant: { pricePaisa: 5_000 } });
    await openStock(app, world.owner.headers, [
      { variantId: soap.variant.id, qtyMilli: 10_000, unitCostPaisa: 3000 },
    ]);
    await request(app)
      .post("/api/v1/promotions")
      .set(world.owner.headers)
      .send({
        id: newId(),
        name: "Soap: buy 2 get 1",
        config: { type: "buy_x_get_y", buyQtyMilli: 2000, getQtyMilli: 1000 },
        targets: [{ type: "variant", id: soap.variant.id }],
        startsAt: new Date(Date.now() - HOUR).toISOString(),
      })
      .expect(201);
    const sale = await sell(world.cashier.headers, {
      lines: [{ variantId: soap.variant.id, qtyMilli: 3000 }],
      payments: [{ method: "cash", amountPaisa: 10_000 }],
    });
    type Line = { id: string; qtyMilli: number; isReward: boolean; netPaisa: number };
    const lines = sale.lines as Line[];
    const paid = lines.find((line) => !line.isReward);
    const free = lines.find((line) => line.isReward);
    expect(paid?.qtyMilli).toBe(2000);
    expect(free).toMatchObject({ qtyMilli: 1000, netPaisa: 0 });
    if (!paid || !free) throw new Error("the deal did not apply");

    // One paid item back, free item kept: the 2 left earn nothing; the kept free item costs 50.
    const alone = await giveBack(world.manager.headers, sale.id, [
      { saleItemId: paid.id, qtyMilli: 1000 },
    ]);
    expect(alone.status).toBe(400);
    // Both paid items back: ৳100 of goods less the ৳50 free item kept.
    const both = await giveBack(world.manager.headers, sale.id, [
      { saleItemId: paid.id, qtyMilli: 2000 },
    ]);
    expect(both.status, JSON.stringify(both.body)).toBe(201);
    expect(both.body.data).toMatchObject({ amountPaisa: 5_000, rewardDeductionPaisa: 5_000 });
    // The free item comes back too: the ৳50 is given back.
    const freeBack = await giveBack(world.manager.headers, sale.id, [
      { saleItemId: free.id, qtyMilli: 1000 },
    ]);
    expect(freeBack.status, JSON.stringify(freeBack.body)).toBe(201);
    expect(freeBack.body.data).toMatchObject({ amountPaisa: 5_000, rewardDeductionPaisa: -5_000 });
  });
});

describe("voids (POS-10)", () => {
  it("voids a paid sale on its day with a manager's approval and undoes everything", async () => {
    const world = await scene();
    const tea = await buildProduct(db, { variant: { pricePaisa: 25_000 } });
    await openStock(app, world.owner.headers, [
      { variantId: tea.variant.id, qtyMilli: 5000, unitCostPaisa: 18_000 },
    ]);
    const promotionId = newId();
    await request(app)
      .post("/api/v1/promotions")
      .set(world.owner.headers)
      .send({
        id: promotionId,
        name: "Tea coupon",
        couponOnly: true,
        config: { type: "amount", amountPaisa: 1000 },
        startsAt: new Date(Date.now() - HOUR).toISOString(),
        targets: [{ type: "variant", id: tea.variant.id }],
      })
      .expect(201);
    await request(app)
      .post("/api/v1/coupons")
      .set(world.owner.headers)
      .send({ id: newId(), code: "TEA-10", promotionId })
      .expect(201);
    const sale = await sell(world.cashier.headers, {
      lines: [{ variantId: tea.variant.id, qtyMilli: 1000 }],
      payments: [{ method: "cash", amountPaisa: 24_000 }],
      couponCodes: ["TEA-10"],
    });
    expect(sale.totals.totalPaisa).toBe(24_000);
    const [coupon] = await db.select().from(coupons).where(eq(coupons.code, "TEA-10"));
    expect(coupon?.usedCount).toBe(1);

    const unapproved = await request(app)
      .post(`/api/v1/sales/${sale.id}/void`)
      .set(world.manager.headers)
      .send({ reason: "Wrong item", approvalId: newId() });
    expect(unapproved.body.error.details.rule).toBe("OVERRIDE_INVALID");
    const approvalId = await approval(world, "void");
    const voided = await request(app)
      .post(`/api/v1/sales/${sale.id}/void`)
      .set(world.manager.headers)
      .send({ reason: "Wrong item", approvalId });
    expect(voided.status).toBe(200);
    expect(voided.body.data).toMatchObject({ status: "voided", voidReason: "Wrong item" });
    expect(await onHand(tea.variant.id, world.branch.id)).toBe(5000);
    const drawer = await db.select().from(cashMovements).where(eq(cashMovements.refId, sale.id));
    expect(drawer.map((m) => [m.type, m.amountPaisa]).sort()).toEqual(
      [
        ["sale", 24_000],
        ["void", -24_000],
      ].sort(),
    );
    const [usage] = await db
      .select()
      .from(salePromotions)
      .where(eq(salePromotions.saleId, sale.id));
    expect(usage?.isCounted).toBe(false);
    const [couponAfter] = await db.select().from(coupons).where(eq(coupons.code, "TEA-10"));
    expect(couponAfter?.usedCount).toBe(0);

    const again = await request(app)
      .post(`/api/v1/sales/${sale.id}/void`)
      .set(world.manager.headers)
      .send({ reason: "Again", approvalId: await approval(world, "void") });
    expect(again.body.error.details.rule).toBe("SALE_VOIDED");
    const returned = await giveBack(world.manager.headers, sale.id, [
      { saleItemId: sale.lines[0].id, qtyMilli: 1000 },
    ]);
    expect(returned.body.error.details.rule).toBe("SALE_VOIDED");
  });

  it("sends a sale with returns to the return flow", async () => {
    const world = await scene();
    const salt = await buildProduct(db, { variant: { pricePaisa: 4000 } });
    await openStock(app, world.owner.headers, [
      { variantId: salt.variant.id, qtyMilli: 5000, unitCostPaisa: 2500 },
    ]);
    const sale = await sell(world.cashier.headers, {
      lines: [{ variantId: salt.variant.id, qtyMilli: 2000 }],
      payments: [{ method: "cash", amountPaisa: 8000 }],
    });
    await giveBack(world.manager.headers, sale.id, [
      { saleItemId: sale.lines[0].id, qtyMilli: 1000 },
    ]).expect(201);
    const voided = await request(app)
      .post(`/api/v1/sales/${sale.id}/void`)
      .set(world.manager.headers)
      .send({ reason: "Late", approvalId: await approval(world, "void") });
    expect(voided.body.error.details.rule).toBe("VOID_USE_RETURN");
  });
});
