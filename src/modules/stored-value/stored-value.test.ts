import { priceCart, type PosCatalogDto, type PricingCustomer } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import {
  accounts,
  cashMovements,
  giftCards,
  journalEntries,
  journalLines,
  salePayments,
  settings,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch, buildProduct, buildTerminal, TEST_PIN } from "../../test/builders";
import { actor, openStock } from "../inventory/doc-test-helpers";
import { expireDue } from "./gift-cards.service";

const app = createApp();
type Headers = Record<string, string>;

afterAll(async () => {
  await db.delete(settings).where(eq(settings.key, "payments.walletMaxBalancePaisa"));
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
  const rice = await buildProduct(db, { variant: { pricePaisa: 10_000 } });
  await openStock(app, owner.headers, [
    { variantId: rice.variant.id, qtyMilli: 50_000, unitCostPaisa: 8000 },
  ]);
  return { branch, owner, manager, cashier, rice };
}

async function journalOf(sourceType: string, sourceId: string) {
  const rows = await db
    .select({
      key: accounts.systemKey,
      debit: journalLines.debitPaisa,
      credit: journalLines.creditPaisa,
    })
    .from(journalLines)
    .innerJoin(journalEntries, eq(journalEntries.id, journalLines.journalEntryId))
    .innerJoin(accounts, eq(accounts.id, journalLines.accountId))
    .where(and(eq(journalEntries.sourceType, sourceType), eq(journalEntries.sourceId, sourceId)));
  const net: Record<string, number> = {};
  for (const row of rows) net[row.key ?? "?"] = (net[row.key ?? "?"] ?? 0) + row.debit - row.credit;
  return net;
}

/** Rings up `qtyMilli` of rice paid by the given payments (priced as the till would). */
async function sellRice(
  headers: Headers,
  variantId: string,
  qtyMilli: number,
  payments: object[],
  customerId: string | null = null,
) {
  const catalog: PosCatalogDto = (await request(app).get("/api/v1/pos/catalog").set(headers)).body
    .data;
  const customer: PricingCustomer | null = customerId
    ? (await request(app).get(`/api/v1/pos/customers/${customerId}`).set(headers)).body.data
    : null;
  const lines = [{ id: newId(), variantId, qtyMilli }];
  const priced = priceCart(
    {
      branchId: catalog.branchId,
      channel: "pos",
      at: new Date().toISOString(),
      customerId,
      lines,
      payments: [],
      couponCodes: [],
    },
    { items: catalog.items, promotions: catalog.promotions, coupons: [], customer },
    catalog.rules,
  );
  return request(app).post("/api/v1/sales").set(headers).send({
    id: newId(),
    customerId,
    lines,
    payments,
    couponCodes: [],
    expectedTotalPaisa: priced.totals.totalPaisa,
  });
}

describe("gift cards (MKT-05, POS-23)", () => {
  it("sells a printed card for cash, pays bills with it, refunds and voids back onto it", async () => {
    const { owner, manager, cashier, rice } = await scene();
    const batch = await request(app)
      .post("/api/v1/gift-cards/batches")
      .set(owner.headers)
      .send({ id: newId(), count: 3, note: "Eid stock" });
    expect(batch.status, JSON.stringify(batch.body)).toBe(201);
    const codes: string[] = batch.body.data.codes;
    expect(codes).toHaveLength(3);
    expect(codes[0]).toMatch(/^\d{16}$/);
    const code = codes[0] ?? "";
    const again = await request(app)
      .post("/api/v1/gift-cards/batches")
      .set(owner.headers)
      .send({ id: batch.body.data.id, count: 3, note: "Eid stock" });
    expect(again.status).toBe(200);
    expect(again.body.data.codes).toBeNull();
    // Not sold yet: the card pays nothing and the public check does not know it.
    expect(
      (
        await sellRice(cashier.headers, rice.variant.id, 1000, [
          { method: "gift_card", amountPaisa: 10_000, reference: code },
        ])
      ).body.error.details.rule,
    ).toBe("GIFT_CARD_INVALID");
    expect(
      (await request(app).post("/api/v1/public/gift-cards/balance").send({ code })).status,
    ).toBe(404);

    const saleId = newId();
    const sold = await request(app)
      .post("/api/v1/gift-cards/sales")
      .set(cashier.headers)
      .send({
        id: saleId,
        cards: [{ code: `${code.slice(0, 4)} ${code.slice(4)}`, amountPaisa: 50_000 }],
        method: "cash",
      });
    expect(sold.status, JSON.stringify(sold.body)).toBe(201);
    expect(sold.body.data).toMatchObject({
      amountPaisa: 50_000,
      source: "sold",
      cards: [{ maskedCode: `•••• •••• •••• ${code.slice(-4)}`, amountPaisa: 50_000, code: null }],
    });
    expect(await journalOf("stored_value", saleId)).toEqual({
      cash_tills: 50_000,
      gift_card_liability: -50_000,
    });
    const [drawer] = await db.select().from(cashMovements).where(eq(cashMovements.refId, saleId));
    expect(drawer).toMatchObject({ type: "gift_card", amountPaisa: 50_000 });
    expect(
      (
        await request(app)
          .post("/api/v1/gift-cards/sales")
          .set(cashier.headers)
          .send({ id: newId(), cards: [{ code, amountPaisa: 50_000 }], method: "cash" })
      ).body.error.details.rule,
    ).toBe("GIFT_CARD_INVALID");
    const balance = await request(app).post("/api/v1/public/gift-cards/balance").send({ code });
    expect(balance.body.data).toMatchObject({ status: "active", balancePaisa: 50_000 });

    // Pays ৳300 of a ৳300 bill; the receipt keeps only the masked number.
    const paid = await sellRice(cashier.headers, rice.variant.id, 3000, [
      { method: "gift_card", amountPaisa: 30_000, reference: code },
    ]);
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    const [payment] = await db
      .select()
      .from(salePayments)
      .where(eq(salePayments.saleId, paid.body.data.id));
    expect(payment?.reference).toBe(`•••• •••• •••• ${code.slice(-4)}`);
    expect((await journalOf("sale", paid.body.data.id)).gift_card_liability).toBe(30_000);
    const short = await sellRice(cashier.headers, rice.variant.id, 3000, [
      { method: "gift_card", amountPaisa: 30_000, reference: code },
    ]);
    expect(short.body.error.details.rule).toBe("GIFT_CARD_INSUFFICIENT");

    // A return of one bag puts ৳100 back on the card.
    const line = paid.body.data.lines[0];
    const back = await request(app)
      .post(`/api/v1/sales/${paid.body.data.id}/returns`)
      .set(manager.headers)
      .send({
        id: newId(),
        lines: [{ saleItemId: line.id, qtyMilli: 1000 }],
        reason: "Torn bag",
      });
    expect(back.status, JSON.stringify(back.body)).toBe(201);
    const lookup = await request(app)
      .post("/api/v1/gift-cards/lookup")
      .set(owner.headers)
      .send({ code });
    expect(lookup.body.data.balancePaisa).toBe(30_000);
    expect((await journalOf("sale_return", back.body.data.id)).gift_card_liability).toBe(-10_000);

    // A voided sale gives the card back everything it took.
    const voidMe = await sellRice(cashier.headers, rice.variant.id, 2000, [
      { method: "gift_card", amountPaisa: 20_000, reference: code },
    ]);
    expect(voidMe.status).toBe(201);
    const approval = await request(app).post("/api/v1/overrides").set(cashier.headers).send({
      id: newId(),
      type: "void",
      approverId: manager.id,
      pin: TEST_PIN,
      reason: "Rang up twice",
    });
    const voided = await request(app)
      .post(`/api/v1/sales/${voidMe.body.data.id}/void`)
      .set(manager.headers)
      .send({ reason: "Rang up twice", approvalId: approval.body.data.id });
    expect(voided.status, JSON.stringify(voided.body)).toBe(200);
    const card = await request(app)
      .get(`/api/v1/gift-cards/${lookup.body.data.id}`)
      .set(owner.headers);
    expect(card.body.data.balancePaisa).toBe(30_000);
    const ledger = await request(app)
      .get(`/api/v1/gift-cards/${lookup.body.data.id}/entries?sort=createdAt`)
      .set(owner.headers);
    expect(ledger.body.data.map((row: { kind: string }) => row.kind)).toEqual([
      "sale",
      "redeem",
      "refund",
      "redeem",
      "reversal",
    ]);

    // Past its date the balance expires into breakage income.
    await db
      .update(giftCards)
      .set({ expiresOn: "2026-01-01" })
      .where(eq(giftCards.id, lookup.body.data.id));
    const expired = await expireDue();
    expect(expired.cards).toBeGreaterThanOrEqual(1);
    const after = await request(app)
      .get(`/api/v1/gift-cards/${lookup.body.data.id}`)
      .set(owner.headers);
    expect(after.body.data).toMatchObject({ status: "expired", balancePaisa: 0 });
    const blocked = await sellRice(cashier.headers, rice.variant.id, 1000, [
      { method: "gift_card", amountPaisa: 10_000, reference: code },
    ]);
    expect(blocked.body.error.details.rule).toBe("GIFT_CARD_INVALID");
  });

  it("makes e-cards for MFS money, blocks them and corrects balances by hand", async () => {
    const { branch, owner, cashier, rice } = await scene();
    const id = newId();
    const sold = await request(app)
      .post("/api/v1/gift-cards/sales")
      .set(cashier.headers)
      .send({
        id,
        cards: [{ amountPaisa: 100_000 }],
        method: "bkash",
        reference: "TRX123",
      });
    expect(sold.status, JSON.stringify(sold.body)).toBe(201);
    const code: string = sold.body.data.cards[0].code;
    expect(code).toMatch(/^\d{16}$/);
    expect(await journalOf("stored_value", id)).toEqual({
      mfs_clearing: 100_000,
      gift_card_liability: -100_000,
    });
    // PAY-05: the bKash money waits to be matched to the wallet statement.
    const mfs = await request(app)
      .get(`/api/v1/mfs-payments?branchId=${branch.id}&method=bkash`)
      .set(owner.headers);
    expect(mfs.status, JSON.stringify(mfs.body)).toBe(200);
    expect(mfs.body.data).toContainEqual(
      expect.objectContaining({ key: `stored_value:${id}`, amountPaisa: 100_000 }),
    );
    const repeat = await request(app)
      .post("/api/v1/gift-cards/sales")
      .set(cashier.headers)
      .send({ id, cards: [{ amountPaisa: 100_000 }], method: "bkash", reference: "TRX123" });
    expect(repeat.status).toBe(200);
    expect(repeat.body.data.cards[0].code).toBeNull();
    expect(
      (
        await request(app)
          .post("/api/v1/gift-cards/sales")
          .set(cashier.headers)
          .send({ id: newId(), cards: [{ amountPaisa: 50 }], method: "cash" })
      ).body.error.details.rule,
    ).toBe("GIFT_CARD_AMOUNT");

    const cardId: string = sold.body.data.cards[0].id;
    expect(
      (
        await request(app)
          .post(`/api/v1/gift-cards/${cardId}/actions`)
          .set(cashier.headers)
          .send({ action: "block", reason: "Reported lost" })
      ).status,
    ).toBe(403);
    await request(app)
      .post(`/api/v1/gift-cards/${cardId}/actions`)
      .set(owner.headers)
      .send({ action: "block", reason: "Reported lost" })
      .expect(200);
    const refused = await sellRice(cashier.headers, rice.variant.id, 1000, [
      { method: "gift_card", amountPaisa: 10_000, reference: code },
    ]);
    expect(refused.body.error.details.rule).toBe("GIFT_CARD_INVALID");
    await request(app)
      .post(`/api/v1/gift-cards/${cardId}/actions`)
      .set(owner.headers)
      .send({ action: "unblock", reason: "Found" })
      .expect(200);

    const tooMuch = await request(app)
      .post(`/api/v1/gift-cards/${cardId}/adjustments`)
      .set(owner.headers)
      .send({ id: newId(), amountPaisa: -100_001, reason: "Typo" });
    expect(tooMuch.body.error.details.rule).toBe("GIFT_CARD_INSUFFICIENT");
    const fixId = newId();
    const fixed = await request(app)
      .post(`/api/v1/gift-cards/${cardId}/adjustments`)
      .set(owner.headers)
      .send({ id: fixId, amountPaisa: -1000, reason: "Loaded ৳10 too much" });
    expect(fixed.body.data.balancePaisa).toBe(99_000);
    expect(await journalOf("gift_card_adjustment", fixId)).toEqual({
      gift_card_liability: 1000,
      other_income: -1000,
    });

    const freeId = newId();
    const free = await request(app)
      .post("/api/v1/gift-cards/complimentary")
      .set(owner.headers)
      .send({ id: freeId, amountPaisa: 20_000, reason: "Raffle prize" });
    expect(free.status, JSON.stringify(free.body)).toBe(201);
    expect(free.body.data).toMatchObject({ source: "complimentary", method: null });
    expect(await journalOf("stored_value", freeId)).toEqual({
      loyalty_expense: 20_000,
      gift_card_liability: -20_000,
    });
  });
});

describe("customer wallet (MKT-06)", () => {
  it("tops up within the limit, pays from the wallet, gives cashback and pays out", async () => {
    const { owner, cashier, rice } = await scene();
    const customer = await request(app)
      .post("/api/v1/customers")
      .set(cashier.headers)
      .send({ id: newId(), name: "Wallet Holder" });
    expect(customer.status).toBe(201);
    const customerId: string = customer.body.data.id;
    await db
      .insert(settings)
      .values({
        id: newId(),
        scope: "global",
        key: "payments.walletMaxBalancePaisa",
        value: 60_000,
      })
      .onConflictDoUpdate({
        target: [settings.scope, settings.branchId, settings.key],
        set: { value: 60_000 },
      });
    const over = await request(app)
      .post("/api/v1/wallets/topups")
      .set(cashier.headers)
      .send({ id: newId(), customerId, method: "cash", amountPaisa: 70_000 });
    expect(over.body.error.details.rule).toBe("WALLET_LIMIT");
    const topupId = newId();
    const topup = await request(app)
      .post("/api/v1/wallets/topups")
      .set(cashier.headers)
      .send({ id: topupId, customerId, method: "cash", amountPaisa: 50_000 });
    expect(topup.status, JSON.stringify(topup.body)).toBe(201);
    expect(topup.body.data).toMatchObject({ kind: "topup", balanceAfterPaisa: 50_000 });
    expect(await journalOf("stored_value", topupId)).toEqual({
      cash_tills: 50_000,
      store_credit: -50_000,
    });
    const [drawer] = await db.select().from(cashMovements).where(eq(cashMovements.refId, topupId));
    expect(drawer).toMatchObject({ type: "wallet_topup", amountPaisa: 50_000 });

    const paid = await sellRice(
      cashier.headers,
      rice.variant.id,
      2000,
      [{ method: "store_credit", amountPaisa: 20_000 }],
      customerId,
    );
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);

    expect(
      (
        await request(app)
          .post("/api/v1/wallets/adjustments")
          .set(cashier.headers)
          .send({ id: newId(), customerId, kind: "cashback", amountPaisa: 500, reason: "Promo" })
      ).status,
    ).toBe(403);
    const cashbackId = newId();
    const cashback = await request(app)
      .post("/api/v1/wallets/adjustments")
      .set(owner.headers)
      .send({ id: cashbackId, customerId, kind: "cashback", amountPaisa: 500, reason: "Promo" });
    expect(cashback.body.data.balancePaisa).toBe(30_500);
    expect(await journalOf("wallet_adjustment", cashbackId)).toEqual({
      loyalty_expense: 500,
      store_credit: -500,
    });

    const payoutId = newId();
    const payout = await request(app).post("/api/v1/wallets/withdrawals").set(owner.headers).send({
      id: payoutId,
      customerId,
      method: "bkash",
      amountPaisa: 30_500,
      reference: "PAYOUT1",
      reason: "Moving away",
    });
    expect(payout.status, JSON.stringify(payout.body)).toBe(201);
    expect(payout.body.data).toMatchObject({ kind: "withdraw", balanceAfterPaisa: 0 });
    expect(await journalOf("stored_value", payoutId)).toEqual({
      mfs_clearing: -30_500,
      store_credit: 30_500,
    });
    const wallet = await request(app).get(`/api/v1/wallets/${customerId}`).set(cashier.headers);
    expect(wallet.body.data).toMatchObject({ balancePaisa: 0, maxBalancePaisa: 60_000 });
    const entries = await request(app)
      .get(`/api/v1/wallets/${customerId}/entries?sort=createdAt`)
      .set(cashier.headers);
    expect(entries.body.data.map((row: { type: string }) => row.type)).toEqual([
      "topup",
      "spend",
      "cashback",
      "withdraw",
    ]);
  });
});
