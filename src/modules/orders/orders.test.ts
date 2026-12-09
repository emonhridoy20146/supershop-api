import { paisa, vatFromInclusive } from "@supershop/shared";
import { and, eq, sql } from "drizzle-orm";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import {
  accounts,
  business,
  cashMovements,
  deliverySlots,
  journalEntries,
  journalLines,
  notifications,
  orders,
  saleCharges,
  salePayments,
  sales,
  terminals,
  substitutionProposals,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch, buildProduct, buildTerminal, systemRole } from "../../test/builders";
import { actor, onHand, openStock } from "../inventory/doc-test-helpers";
import { devOutbox } from "../sms/provider";
import { checkGuidelineTimers, notifyDelays } from "./orders.service";
import { onlineShop, shopper, type Headers } from "../store/test-support";

const app = createApp();

beforeAll(async () => {
  for (const role of ["customer", "picker", "delivery"] as const) await systemRole(db, role);
});
beforeEach(() => resetRateLimits());

async function journalOf(sourceType: string, sourceId: string) {
  const [entry] = await db
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.sourceType, sourceType), eq(journalEntries.sourceId, sourceId)));
  if (!entry) return {};
  const rows = await db
    .select({
      key: accounts.systemKey,
      debit: journalLines.debitPaisa,
      credit: journalLines.creditPaisa,
    })
    .from(journalLines)
    .innerJoin(accounts, eq(accounts.id, journalLines.accountId))
    .where(eq(journalLines.journalEntryId, entry.id));
  const net: Record<string, number> = {};
  for (const row of rows) net[row.key ?? "?"] = (net[row.key ?? "?"] ?? 0) + row.debit - row.credit;
  return net;
}

async function world() {
  const shop = await onlineShop();
  const customer = await shopper();
  const picker = await actor({ roles: ["picker"], branchIds: [shop.branch.id] }, shop.branch.id);
  const rider = await actor({ roles: ["delivery"], branchIds: [shop.branch.id] }, shop.branch.id);
  const cashier = await actor({ roles: ["cashier"], branchIds: [shop.branch.id] }, shop.branch.id);
  const place = async (qtyMilli: number, slot = true) => {
    await request(app)
      .put("/api/v1/store/cart")
      .set(customer)
      .send({ branchId: shop.branch.id, lines: [{ variantId: shop.oil.variant.id, qtyMilli }] })
      .expect(200);
    const id = newId();
    const res = await request(app)
      .post("/api/v1/store/checkout")
      .set(customer)
      .send({
        id,
        branchId: shop.branch.id,
        fulfilment: slot ? "delivery" : "pickup",
        ...(slot
          ? {
              address: { line: "12 College Road", area: "Sadar" },
              slotId: shop.slotId,
              slotDate: shop.tomorrow,
            }
          : {}),
      });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data as { id: string; number: string; totalPaisa: number };
  };
  const move = (headers: Headers, id: string, action: string, body: object = {}) =>
    request(app).post(`/api/v1/orders/${id}/${action}`).set(headers).send(body);
  /** ONL-16 (D-172): the door code the customer got by SMS for the order. */
  const code = (number: string) =>
    [...devOutbox()]
      .reverse()
      .find((sent) => sent.template === "order_delivery_code" && sent.text.includes(` ${number} `))
      ?.text.match(/code (\d{4,6})/)?.[1] ?? "";
  return { shop, customer, picker, rider, cashier, place, move, code };
}

describe("online order workflow (ONL-05…10)", () => {
  it("confirms, picks, packs into a sale, delivers with cash and hands the cash in", async () => {
    const w = await world();
    const { owner } = w.shop;
    const order = await w.place(2_000);
    const smsTo = (template: string) =>
      devOutbox().filter((sent) => sent.template === template).length;

    // The board shows it; another branch's staff cannot see it.
    const board = await request(app)
      .get("/api/v1/orders")
      .query({ branchId: w.shop.branch.id, status: "open" })
      .set(owner.headers);
    expect(board.status).toBe(200);
    expect(board.body.data.map((row: { id: string }) => row.id)).toContain(order.id);

    // Picking before confirming is refused.
    expect((await w.move(w.picker.headers, order.id, "start-picking")).status).toBe(409);
    const confirmed = smsTo("order_confirmed");
    const confirm = await w.move(owner.headers, order.id, "confirm", {
      note: "Called the customer",
    });
    expect(confirm.status, JSON.stringify(confirm.body)).toBe(200);
    expect(confirm.body.data.status).toBe("confirmed");
    expect(smsTo("order_confirmed")).toBe(confirmed + 1);

    await w.move(w.picker.headers, order.id, "start-picking").expect(200);
    expect((await w.move(w.picker.headers, order.id, "pack")).body.error.details.rule).toBe(
      "ORDER_NOT_PICKED",
    );
    const itemId = confirm.body.data.items[0].id as string;
    const tooMany = await w.move(w.picker.headers, order.id, "pick", {
      lines: [{ itemId, pickedMilli: 3_000 }],
    });
    expect(tooMany.status).toBe(400);
    const picked = await w.move(w.picker.headers, order.id, "pick", {
      lines: [{ itemId, pickedMilli: 2_000 }],
    });
    expect(picked.body.data.items[0]).toMatchObject({ status: "picked", pickedMilli: 2_000 });

    const before = await onHand(w.shop.oil.variant.id, w.shop.branch.id);
    const packed = await w.move(w.picker.headers, order.id, "pack");
    expect(packed.status, JSON.stringify(packed.body)).toBe(200);
    expect(packed.body.data).toMatchObject({
      status: "packed",
      codDuePaisa: 51_000,
      totalPaisa: 51_000,
    });
    expect(packed.body.data.sale.invoiceNo).toBeTruthy();
    expect(await onHand(w.shop.oil.variant.id, w.shop.branch.id)).toBe(before - 2_000);
    // One sales pipeline: a sale on the branch's online counter, paid by cash on delivery.
    const saleId = packed.body.data.sale.id as string;
    const [sale] = await db.select().from(sales).where(eq(sales.id, saleId));
    expect(sale).toMatchObject({
      channel: "online",
      shiftId: null,
      customerId: expect.any(String),
    });
    const [counter] = await db
      .select()
      .from(terminals)
      .where(eq(terminals.id, sale?.terminalId ?? ""));
    expect(counter?.type).toBe("online");
    const payments = await db.select().from(salePayments).where(eq(salePayments.saleId, saleId));
    expect(payments.map((p) => [p.method, p.amountPaisa])).toEqual([["cod", 51_000]]);
    expect(await journalOf("sale", saleId)).toMatchObject({ cod_receivable: 51_000 });
    // VAT-22: the delivery fee is its own line at the standard rate, VAT included in the fee.
    const [shop] = await db.select().from(business).limit(1);
    const [charge] = await db.select().from(saleCharges).where(eq(saleCharges.saleId, saleId));
    expect(charge).toMatchObject({
      type: "delivery",
      amountPaisa: 5_000,
      vatRateBp: shop?.defaultVatRateBp ?? 0,
      vatPaisa: sale?.vatRegistered
        ? vatFromInclusive(paisa(5_000), shop?.defaultVatRateBp ?? 0)
        : 0,
    });
    const receipt = await request(app).get(`/api/v1/sales/${saleId}/receipt`).set(owner.headers);
    expect(receipt.body.data.charges).toMatchObject([
      { name: "Home delivery", type: "delivery", amountPaisa: 5_000, vatPaisa: charge?.vatPaisa },
    ]);
    // The VAT breakdown covers the delivery line too: it adds up to the invoice's VAT.
    const breakdownVat = (receipt.body.data.vatBreakdown as { vatPaisa: number }[]).reduce(
      (sum, row) => sum + row.vatPaisa,
      0,
    );
    expect(breakdownVat).toBe(receipt.body.data.totals.vatPaisa);
    const shown = await request(app).get(`/api/v1/orders/${order.id}`).set(owner.headers);
    expect(shown.body.data.deliveryVatPaisa).toBe(charge?.vatPaisa);
    expect(shown.body.data.deliveryVatRateBp).toBe(charge?.vatPaisa ? charge.vatRateBp : 0);
    // The counter list never shows the online counter.
    const counters = await request(app).get("/api/v1/terminals").set(owner.headers);
    expect(counters.body.data.map((row: { id: string }) => row.id)).not.toContain(counter?.id);

    // Assign, send out, deliver.
    expect((await w.move(owner.headers, order.id, "dispatch")).status).toBe(422);
    const notRider = await w.move(owner.headers, order.id, "assign", { userId: w.cashier.id });
    expect(notRider.body.error.details.rule).toBe("RIDER_INVALID");
    // The refusal says which check failed: a cashier has no order.deliver.
    expect(notRider.body.error.details.reason).toBe("no_deliver_permission");
    await w.move(owner.headers, order.id, "assign", { userId: w.rider.id }).expect(200);
    const sent = smsTo("order_delivery_code");
    await w.move(w.rider.headers, order.id, "dispatch").expect(200);
    // D-172: the customer gets the door code with the "on its way" message.
    expect(smsTo("order_delivery_code")).toBe(sent + 1);
    const otp = w.code(order.number);
    expect(otp).toMatch(/^\d{4}$/);
    const short = await w.move(w.rider.headers, order.id, "deliver", {
      codCollectedPaisa: 50_000,
      otp,
    });
    expect(short.body.error.details).toMatchObject({ rule: "COD_MISMATCH", codDuePaisa: 51_000 });
    const delivered = await w.move(w.rider.headers, order.id, "deliver", {
      codCollectedPaisa: 51_000,
      otp,
    });
    expect(delivered.status, JSON.stringify(delivered.body)).toBe(200);
    expect(delivered.body.data).toMatchObject({ status: "delivered", codCollectedPaisa: 51_000 });
    expect(delivered.body.data.events.map((e: { status: string }) => e.status)).toEqual([
      "placed",
      "confirmed",
      "picking",
      "packed",
      "out_for_delivery",
      "delivered",
    ]);

    // The rider hands the cash to the cashier's open shift.
    const held = await request(app)
      .get("/api/v1/orders/cod-held")
      .query({ assignedTo: w.rider.id })
      .set(w.rider.headers);
    expect(held.body.data).toEqual([
      expect.objectContaining({ orderId: order.id, codCollectedPaisa: 51_000 }),
    ]);
    const terminal = await buildTerminal(db, { branchId: w.shop.branch.id });
    await request(app)
      .post("/api/v1/shifts")
      .set(w.cashier.headers)
      .send({ id: newId(), terminalId: terminal.id, openingFloatPaisa: 0 })
      .expect(201);
    const settlementId = newId();
    const settled = await request(app)
      .post("/api/v1/orders/cod-settlements")
      .set(w.cashier.headers)
      .send({ id: settlementId, orderIds: [order.id] });
    expect(settled.status, JSON.stringify(settled.body)).toBe(201);
    expect(settled.body.data).toMatchObject({ totalPaisa: 51_000 });
    expect(await journalOf("cod_settlement", settlementId)).toEqual({
      cash_tills: 51_000,
      cod_receivable: -51_000,
    });
    const again = await request(app)
      .post("/api/v1/orders/cod-settlements")
      .set(w.cashier.headers)
      .send({ id: settlementId, orderIds: [order.id] });
    expect(again.status).toBe(201);
    expect(await db.$count(cashMovements, eq(cashMovements.refId, settlementId))).toBe(1);
    const twice = await request(app)
      .post("/api/v1/orders/cod-settlements")
      .set(w.cashier.headers)
      .send({ id: newId(), orderIds: [order.id] });
    expect(twice.status).toBe(201);
    // Already handed in to this shift: listed, never counted twice.
    expect(twice.body.data.totalPaisa).toBe(0);
    expect(await db.$count(cashMovements, eq(cashMovements.type, "cod"))).toBeGreaterThan(0);
    expect(await journalOf("cod_settlement", twice.body.data.id as string)).toEqual({});
  });

  it("cancels before packing and takes a packed order back without asking for its cash", async () => {
    const w = await world();
    const { owner } = w.shop;
    const first = await w.place(1_000, false);
    const cancelled = await w.move(owner.headers, first.id, "cancel", {
      reason: "Customer changed mind",
    });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body.data).toMatchObject({
      status: "cancelled",
      cancelReason: "Customer changed mind",
    });
    expect((await w.move(owner.headers, first.id, "confirm")).status).toBe(409);

    const second = await w.place(2_000, false);
    await w.move(owner.headers, second.id, "confirm").expect(200);
    await w.move(w.picker.headers, second.id, "start-picking").expect(200);
    const detail = await request(app).get(`/api/v1/orders/${second.id}`).set(owner.headers);
    // Only one was on the shelf: a short pick.
    await w
      .move(w.picker.headers, second.id, "pick", {
        lines: [{ itemId: detail.body.data.items[0].id, pickedMilli: 1_000 }],
      })
      .expect(200);
    const stockBefore = await onHand(w.shop.oil.variant.id, w.shop.branch.id);
    const packed = await w.move(w.picker.headers, second.id, "pack");
    expect(packed.status, JSON.stringify(packed.body)).toBe(200);
    // Pickup: no fee; one piece at the placed price.
    expect(packed.body.data).toMatchObject({ codDuePaisa: 23_000, totalPaisa: 23_000 });
    expect(packed.body.data.items[0]).toMatchObject({ status: "short", pickedMilli: 1_000 });
    expect((await w.move(owner.headers, second.id, "cancel", { reason: "x" })).status).toBe(409);

    const back = await w.move(owner.headers, second.id, "return", { reason: "Not collected" });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(back.body.data).toMatchObject({ status: "returned", codDuePaisa: 0 });
    expect(await onHand(w.shop.oil.variant.id, w.shop.branch.id)).toBe(stockBefore);

    // Another branch's staff cannot see these orders.
    const other = await onlineShop();
    expect(
      (await request(app).get(`/api/v1/orders/${second.id}`).set(other.owner.headers)).status,
    ).toBe(200);
    const stranger = await actor(
      { roles: ["manager"], branchIds: [other.branch.id] },
      other.branch.id,
    );
    expect(
      (await request(app).get(`/api/v1/orders/${second.id}`).set(stranger.headers)).status,
    ).toBe(404);
  });
});

describe("phone orders and the customer's own orders (ONL-09, ONL-12)", () => {
  it("lets staff key an order for a caller and the customer follow, cancel and reorder", async () => {
    const w = await world();
    const { owner } = w.shop;
    const id = newId();
    const phone = `017${String(Date.now()).slice(-8)}`;
    const body = {
      id,
      branchId: w.shop.branch.id,
      source: "phone",
      customer: { phone, name: "Caller Begum" },
      fulfilment: "pickup",
      lines: [{ variantId: w.shop.oil.variant.id, qtyMilli: 1_000 }],
      note: "Will collect after Asr",
    };
    const keyed = await request(app).post("/api/v1/orders").set(owner.headers).send(body);
    expect(keyed.status, JSON.stringify(keyed.body)).toBe(201);
    expect(keyed.body.data).toMatchObject({
      status: "placed",
      source: "phone",
      contactName: "Caller Begum",
      contactPhone: phone,
      totalPaisa: 23_000,
      enteredBy: { id: owner.id },
    });
    expect((await request(app).post("/api/v1/orders").set(owner.headers).send(body)).status).toBe(
      200,
    );
    expect(
      (
        await request(app)
          .post("/api/v1/orders")
          .set(w.picker.headers)
          .send({ ...body, id: newId() })
      ).status,
    ).toBe(403);

    // The shopper's own orders.
    const mine = await w.place(1_000, false);
    const history = await request(app).get("/api/v1/store/orders").set(w.customer);
    expect(history.status).toBe(200);
    expect(history.body.data.map((row: { id: string }) => row.id)).toEqual([mine.id]);
    const cancelled = await request(app)
      .post(`/api/v1/store/orders/${mine.id}/cancel`)
      .set(w.customer)
      .send({});
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body.data.status).toBe("cancelled");
    expect(
      (await request(app).post(`/api/v1/store/orders/${mine.id}/cancel`).set(w.customer).send({}))
        .status,
    ).toBe(409);
    // The caller's order is not this shopper's.
    expect(
      (await request(app).post(`/api/v1/store/orders/${id}/cancel`).set(w.customer).send({}))
        .status,
    ).toBe(404);
    const again = await request(app)
      .post(`/api/v1/store/orders/${mine.id}/reorder`)
      .set(w.customer)
      .send({});
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body.data.lines).toEqual([
      expect.objectContaining({ variantId: w.shop.oil.variant.id, qtyMilli: 1_000 }),
    ]);
  });
});

describe("riders for assignment (ONL-08)", () => {
  it("lists active staff who deliver for the branch, and only for users who assign", async () => {
    const { shop, rider, picker } = await world();
    const elsewhere = await buildBranch(db);
    const otherRider = await actor(
      { roles: ["delivery"], branchIds: [elsewhere.id] },
      elsewhere.id,
    );
    const res = await request(app)
      .get(`/api/v1/orders/riders?branchId=${shop.branch.id}`)
      .set(shop.owner.headers);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const ids = res.body.data.map((row: { id: string }) => row.id);
    expect(ids).toContain(rider.id);
    expect(ids).not.toContain(otherRider.id);
    expect(ids).not.toContain(picker.id);
    expect(res.body.data.find((row: { id: string }) => row.id === rider.id)).toMatchObject({
      outForDelivery: 0,
    });
    expect(
      (
        await request(app)
          .get(`/api/v1/orders/riders?branchId=${shop.branch.id}`)
          .set(picker.headers)
      ).status,
    ).toBe(403);
  });
});

describe("substitution choices and weighed items (ONL-19, ONL-22)", () => {
  it("follows the customer's choice per product and bills what was weighed", async () => {
    const w = await world();
    const { owner } = w.shop;
    const rice = await buildProduct(db, {
      name: "Loose rice",
      isOnline: true,
      saleType: "weight",
      variant: { pricePaisa: 8_000 },
    });
    const similar = await buildProduct(db, {
      name: "Another oil",
      isOnline: true,
      variant: { pricePaisa: 24_000 },
    });
    await openStock(app, owner.headers, [
      { variantId: rice.variant.id, qtyMilli: 50_000, unitCostPaisa: 6_000 },
      { variantId: similar.variant.id, qtyMilli: 5_000, unitCostPaisa: 20_000 },
    ]);
    const id = newId();
    const keyed = await request(app)
      .post("/api/v1/orders")
      .set(owner.headers)
      .send({
        id,
        branchId: w.shop.branch.id,
        source: "phone",
        customer: { phone: `018${String(Date.now()).slice(-8)}`, name: "Rahima" },
        fulfilment: "pickup",
        substitutionPreference: "call_me",
        lines: [
          { variantId: w.shop.oil.variant.id, qtyMilli: 1_000, substitution: "skip" },
          { variantId: rice.variant.id, qtyMilli: 2_000 },
        ],
      });
    expect(keyed.status, JSON.stringify(keyed.body)).toBe(201);
    expect(keyed.body.data.substitutionPreference).toBe("call_me");
    const [oilLine, riceLine] = keyed.body.data.items as { id: string; substitution: string }[];
    expect(oilLine?.substitution).toBe("skip");
    expect(riceLine?.substitution).toBe("call_me");
    await w.move(owner.headers, id, "confirm").expect(200);
    await w.move(w.picker.headers, id, "start-picking").expect(200);

    // "Leave it out": no substitute, whatever the picker says.
    const skipped = await w.move(w.picker.headers, id, "pick", {
      lines: [
        {
          itemId: oilLine?.id,
          pickedMilli: 1_000,
          substituteVariantId: similar.variant.id,
          customerApproved: true,
        },
      ],
    });
    expect(skipped.status).toBe(422);
    expect(skipped.body.error.details.rule).toBe("SUBSTITUTION_NOT_ALLOWED");

    // ONL-22: up to 10 % over the ordered weight; the customer pays what is weighed.
    const heavy = await w.move(w.picker.headers, id, "pick", {
      lines: [{ itemId: riceLine?.id, pickedMilli: 2_300 }],
    });
    expect(heavy.status).toBe(400);
    const picked = await w.move(w.picker.headers, id, "pick", {
      lines: [
        { itemId: oilLine?.id, pickedMilli: 0 },
        { itemId: riceLine?.id, pickedMilli: 2_150 },
      ],
    });
    expect(picked.status, JSON.stringify(picked.body)).toBe(200);
    const packed = await w.move(w.picker.headers, id, "pack");
    expect(packed.status, JSON.stringify(packed.body)).toBe(200);
    // 2.150 kg × ৳80.00 = ৳172.00.
    expect(packed.body.data).toMatchObject({ totalPaisa: 17_200, codDuePaisa: 17_200 });
  });

  it("asks for the customer's agreement before a substitute when they asked to be called", async () => {
    const w = await world();
    const similar = await buildProduct(db, {
      name: "Similar oil",
      isOnline: true,
      variant: { pricePaisa: 23_500 },
    });
    await openStock(app, w.shop.owner.headers, [
      { variantId: similar.variant.id, qtyMilli: 5_000, unitCostPaisa: 20_000 },
    ]);
    const order = await w.place(1_000, false);
    const confirmed = await w.move(w.shop.owner.headers, order.id, "confirm");
    expect(confirmed.body.data.substitutionPreference).toBe("call_me");
    await w.move(w.picker.headers, order.id, "start-picking").expect(200);
    const itemId = confirmed.body.data.items[0].id as string;
    const line = { itemId, pickedMilli: 1_000, substituteVariantId: similar.variant.id };
    const notCalled = await w.move(w.picker.headers, order.id, "pick", { lines: [line] });
    expect(notCalled.body.error.details.rule).toBe("SUBSTITUTION_NOT_ALLOWED");
    const agreed = await w.move(w.picker.headers, order.id, "pick", {
      lines: [{ ...line, customerApproved: true }],
    });
    expect(agreed.status, JSON.stringify(agreed.body)).toBe(200);
    expect(agreed.body.data.items[0]).toMatchObject({ status: "substituted" });
  });
});

describe("delivery speeds and delays (ONL-20, ONL-21)", () => {
  it("offers express and next day where the zone does, and tells customers about delays once", async () => {
    const w = await world();
    const { owner } = w.shop;
    await request(app)
      .put("/api/v1/store/cart")
      .set(w.customer)
      .send({
        branchId: w.shop.branch.id,
        lines: [{ variantId: w.shop.oil.variant.id, qtyMilli: 1_000 }],
      })
      .expect(200);
    const address = { line: "12 College Road", area: "Sadar" };
    const quote = (body: object) =>
      request(app)
        .post("/api/v1/store/checkout/quote")
        .set(w.customer)
        .send({ branchId: w.shop.branch.id, fulfilment: "delivery", address, ...body });

    const off = await quote({ speed: "express" });
    expect(off.body.data.problems.map((p: { code: string }) => p.code)).toContain(
      "speed_unavailable",
    );
    const zone = await request(app)
      .patch(`/api/v1/delivery-zones/${w.shop.zoneId}`)
      .set(owner.headers)
      .send({ expressEnabled: true, expressSurchargePaisa: 3_000, expressMinutes: 45 });
    expect(zone.status, JSON.stringify(zone.body)).toBe(200);
    expect(zone.body.data).toMatchObject({ expressEnabled: true, expressMinutes: 45 });

    const before = Date.now();
    const express = await quote({ speed: "express" });
    expect(express.body.data).toMatchObject({
      canPlace: true,
      speed: "express",
      deliveryFeePaisa: 8_000,
    });
    const eta = Date.parse(express.body.data.etaAt as string);
    expect(eta).toBeGreaterThanOrEqual(before + 45 * 60_000);
    expect(eta).toBeLessThan(Date.now() + 46 * 60_000);
    expect(
      (await quote({ speed: "express", slotId: w.shop.slotId, slotDate: w.shop.tomorrow })).status,
    ).toBe(400);
    const nextDay = await quote({ speed: "next_day" });
    expect(nextDay.body.data).toMatchObject({ canPlace: true, deliveryFeePaisa: 5_000 });
    expect(nextDay.body.data.etaAt).toBeTruthy();
    const scheduled = await quote({ slotId: w.shop.slotId, slotDate: w.shop.tomorrow });
    expect(scheduled.body.data.etaAt).toBeTruthy();

    const id = newId();
    const placed = await request(app)
      .post("/api/v1/store/checkout")
      .set(w.customer)
      .send({ id, branchId: w.shop.branch.id, fulfilment: "delivery", address, speed: "express" });
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    expect(placed.body.data).toMatchObject({ speed: "express", deliveryFeePaisa: 8_000 });

    // Past its time (beyond the grace): one SMS with a new time, one alert, an event.
    await db
      .update(orders)
      .set({ etaAt: new Date(Date.now() - 60 * 60_000) })
      .where(eq(orders.id, id));
    const delayedBefore = devOutbox().filter((sent) => sent.template === "order_delayed").length;
    expect((await notifyDelays()).late).toBeGreaterThanOrEqual(1);
    const order = await request(app).get(`/api/v1/orders/${id}`).set(owner.headers);
    expect(order.body.data.delayNotifiedAt).toBeTruthy();
    expect(Date.parse(order.body.data.etaAt as string)).toBeGreaterThan(Date.now());
    expect(order.body.data.events.at(-1).note).toContain("Running late");
    expect(devOutbox().filter((sent) => sent.template === "order_delayed").length).toBe(
      delayedBefore + 1,
    );
    await notifyDelays();
    expect(devOutbox().filter((sent) => sent.template === "order_delayed").length).toBe(
      delayedBefore + 1,
    );
  });
});

describe("at the door (ONL-31)", () => {
  async function outForDelivery(w: Awaited<ReturnType<typeof world>>, qtyMilli: number) {
    const { owner } = w.shop;
    const order = await w.place(qtyMilli);
    const confirmed = await w.move(owner.headers, order.id, "confirm");
    await w.move(w.picker.headers, order.id, "start-picking").expect(200);
    const itemId = confirmed.body.data.items[0].id as string;
    await w
      .move(w.picker.headers, order.id, "pick", { lines: [{ itemId, pickedMilli: qtyMilli }] })
      .expect(200);
    await w.move(w.picker.headers, order.id, "pack").expect(200);
    await w.move(owner.headers, order.id, "assign", { userId: w.rider.id }).expect(200);
    await w.move(w.rider.headers, order.id, "dispatch").expect(200);
    return order;
  }

  it("takes back what the customer refuses and collects the recalculated cash", async () => {
    const w = await world();
    // 3 × ৳230 + ৳50 delivery = ৳740.
    const order = await outForDelivery(w, 3_000);
    const refused = { variantId: w.shop.oil.variant.id, qtyMilli: 1_000, reason: "damaged" };
    const stale = await w.move(w.rider.headers, order.id, "deliver", {
      codCollectedPaisa: 74_000,
      rejected: [refused],
      otp: w.code(order.number),
    });
    expect(stale.status).toBe(422);
    expect(stale.body.error.details).toMatchObject({ rule: "COD_MISMATCH", codDuePaisa: 51_000 });
    const tooMany = await w.move(w.rider.headers, order.id, "deliver", {
      codCollectedPaisa: 0,
      rejected: [{ ...refused, qtyMilli: 4_000 }],
      otp: w.code(order.number),
    });
    expect(tooMany.status).toBe(400);
    const all = await w.move(w.rider.headers, order.id, "deliver", {
      codCollectedPaisa: 0,
      rejected: [{ ...refused, qtyMilli: 3_000 }],
      otp: w.code(order.number),
    });
    expect(all.body.error.details.rule).toBe("ORDER_NOT_BILLABLE");

    const delivered = await w.move(w.rider.headers, order.id, "deliver", {
      codCollectedPaisa: 51_000,
      rejected: [refused],
      otp: w.code(order.number),
    });
    expect(delivered.status, JSON.stringify(delivered.body)).toBe(200);
    expect(delivered.body.data).toMatchObject({
      status: "delivered",
      codCollectedPaisa: 51_000,
      rejectedPaisa: 23_000,
    });
  });

  it("lets the rider ask to bring an order back, with a reason code", async () => {
    const w = await world();
    const order = await outForDelivery(w, 1_000);
    const otherRider = await actor(
      { roles: ["delivery"], branchIds: [w.shop.branch.id] },
      w.shop.branch.id,
    );
    expect(
      (await w.move(otherRider.headers, order.id, "return-request", { reason: "not_at_home" }))
        .status,
    ).toBe(403);
    const asked = await w.move(w.rider.headers, order.id, "return-request", {
      reason: "not_at_home",
      note: "Phone switched off",
    });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    expect(asked.body.data.returnRequest).toMatchObject({
      reason: "not_at_home",
      note: "Phone switched off",
      by: { id: w.rider.id },
    });
    expect(asked.body.data.events.at(-1).note).toContain("Customer not at home");
    const back = await w.move(w.shop.owner.headers, order.id, "return", {
      reasonCode: "not_at_home",
      reason: "Rider brought it back",
    });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(back.body.data.status).toBe("returned");
  });
});

describe("rider cash (ONL-32)", () => {
  it("caps the cash a rider carries and records a short hand-in as a variance", async () => {
    const w = await world();
    const { owner } = w.shop;
    await db.update(deliverySlots).set({ capacity: 10 }).where(eq(deliverySlots.id, w.shop.slotId));
    const first = await w.place(1_000);
    const confirmed = await w.move(owner.headers, first.id, "confirm");
    await w.move(w.picker.headers, first.id, "start-picking").expect(200);
    await w
      .move(w.picker.headers, first.id, "pick", {
        lines: [{ itemId: confirmed.body.data.items[0].id, pickedMilli: 1_000 }],
      })
      .expect(200);
    await w.move(w.picker.headers, first.id, "pack").expect(200);
    await w.move(owner.headers, first.id, "assign", { userId: w.rider.id }).expect(200);
    await w.move(w.rider.headers, first.id, "dispatch").expect(200);
    // ৳230 + ৳50 delivery.
    await w
      .move(w.rider.headers, first.id, "deliver", {
        codCollectedPaisa: 28_000,
        otp: w.code(first.number),
      })
      .expect(200);

    await request(app)
      .put("/api/v1/settings/online.riderCashLimitPaisa")
      .set(owner.headers)
      .send({ value: 50_000, branchId: w.shop.branch.id })
      .expect(200);
    const second = await w.place(1_000);
    const c2 = await w.move(owner.headers, second.id, "confirm");
    await w.move(w.picker.headers, second.id, "start-picking").expect(200);
    await w
      .move(w.picker.headers, second.id, "pick", {
        lines: [{ itemId: c2.body.data.items[0].id, pickedMilli: 1_000 }],
      })
      .expect(200);
    await w.move(w.picker.headers, second.id, "pack").expect(200);
    await w.move(owner.headers, second.id, "assign", { userId: w.rider.id }).expect(200);
    const blocked = await w.move(w.rider.headers, second.id, "dispatch");
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.details).toMatchObject({
      rule: "RIDER_CASH_LIMIT",
      inHandPaisa: 28_000,
      afterPaisa: 56_000,
      limitPaisa: 50_000,
    });

    // The cashier counts ৳270 for ৳280: ৳10 short.
    const terminal = await buildTerminal(db, { branchId: w.shop.branch.id });
    await request(app)
      .post("/api/v1/shifts")
      .set(w.cashier.headers)
      .send({ id: newId(), terminalId: terminal.id, openingFloatPaisa: 0 })
      .expect(201);
    const depositId = newId();
    const deposit = await request(app)
      .post("/api/v1/orders/cod-settlements")
      .set(w.cashier.headers)
      .send({ id: depositId, orderIds: [first.id], countedPaisa: 27_000 });
    expect(deposit.status, JSON.stringify(deposit.body)).toBe(201);
    expect(deposit.body.data).toMatchObject({
      totalPaisa: 28_000,
      countedPaisa: 27_000,
      variancePaisa: -1_000,
      rider: { id: w.rider.id },
    });
    expect(await journalOf("cod_settlement", depositId)).toEqual({
      cash_tills: 27_000,
      cod_receivable: -28_000,
      shrinkage: 1_000,
    });
    const report = await request(app)
      .get(`/api/v1/orders/cod-deposits?branchId=${w.shop.branch.id}&withVariance=true`)
      .set(owner.headers);
    expect(report.status, JSON.stringify(report.body)).toBe(200);
    expect(report.body.data.deposits).toMatchObject([{ id: depositId, variancePaisa: -1_000 }]);
    expect(report.body.data.riders).toMatchObject([
      { rider: { id: w.rider.id }, deposits: 1, variancePaisa: -1_000 },
    ]);
    // With the cash handed in, the second order can go.
    await w.move(w.rider.headers, second.id, "dispatch").expect(200);
  });
});

describe("digital commerce deadlines (ONL-33)", () => {
  it("sets the handover and delivery deadlines and flags a late order once", async () => {
    const w = await world();
    const order = await w.place(1_000);
    const [row] = await db.select().from(orders).where(eq(orders.id, order.id));
    const placed = row?.placedAt.getTime() ?? 0;
    expect(row?.handoverBy?.getTime()).toBe(placed + 48 * 3_600_000);
    expect(row?.deliverBy?.getTime()).toBe(placed + 5 * 86_400_000);

    await db
      .update(orders)
      .set({ handoverBy: new Date(Date.now() - 60_000) })
      .where(eq(orders.id, order.id));
    await checkGuidelineTimers();
    const seen = await request(app).get(`/api/v1/orders/${order.id}`).set(w.shop.owner.headers);
    expect(seen.body.data.overdue).toEqual(["handover"]);
    const alerts = () =>
      db.$count(
        notifications,
        sql`${notifications.data}->>'key' = ${`order.handover_overdue:${order.id}`}`,
      );
    expect(await alerts()).toBe(1);
    await checkGuidelineTimers();
    expect(await alerts()).toBe(1);
  });
});

describe("substitutes answered in the app (APP-11, D-265)", () => {
  it("declined, expired and approved proposals; an approval is the customer's agreement at picking", async () => {
    const w = await world();
    const { owner } = w.shop;
    const similar = await buildProduct(db, {
      name: "Another oil",
      isOnline: true,
      variant: { pricePaisa: 24_000 },
    });
    await openStock(app, owner.headers, [
      { variantId: similar.variant.id, qtyMilli: 5_000, unitCostPaisa: 20_000 },
    ]);
    const order = await w.place(1_000);
    const confirm = await w.move(owner.headers, order.id, "confirm");
    const itemId = confirm.body.data.items[0].id as string;
    await w.move(w.picker.headers, order.id, "start-picking").expect(200);
    const propose = () =>
      w.move(w.picker.headers, order.id, "substitutions", {
        id: newId(),
        itemId,
        variantId: similar.variant.id,
        qtyMilli: 1_000,
      });
    const mine = (id: string) =>
      request(app).get(`/api/v1/store/orders/${id}/substitutions`).set(w.customer);
    const reply = (proposalId: string, answer: "approve" | "decline") =>
      request(app)
        .post(`/api/v1/store/orders/${order.id}/substitutions/${proposalId}/${answer}`)
        .set(w.customer);

    const first = await propose();
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const firstId = first.body.data[0].id as string;
    const listed = await mine(order.id);
    expect(listed.body.data[0]).toMatchObject({
      status: "pending",
      original: { variantId: w.shop.oil.variant.id },
      proposed: { variantId: similar.variant.id, unitPricePaisa: 24_000 },
    });
    expect((await reply(firstId, "decline")).body.data.status).toBe("declined");
    const declinedPick = await w.move(w.picker.headers, order.id, "pick", {
      lines: [{ itemId, pickedMilli: 1_000, substituteVariantId: similar.variant.id }],
    });
    expect(declinedPick.body.error.details.rule).toBe("SUBSTITUTION_NOT_ALLOWED");

    const second = await propose();
    const secondId = second.body.data.at(-1).id as string;
    await db
      .update(substitutionProposals)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(substitutionProposals.id, secondId));
    const late = await reply(secondId, "approve");
    expect(late.body.error.details.rule).toBe("SUBSTITUTION_PROPOSAL_CLOSED");
    const staffView = await request(app)
      .get(`/api/v1/orders/${order.id}/substitutions`)
      .set(w.picker.headers);
    expect(staffView.body.data.map((p: { status: string }) => p.status)).toEqual([
      "declined",
      "expired",
    ]);

    const third = await propose();
    const thirdId = third.body.data.at(-1).id as string;
    expect((await reply(thirdId, "approve")).body.data.status).toBe("approved");
    const picked = await w.move(w.picker.headers, order.id, "pick", {
      lines: [{ itemId, pickedMilli: 1_000, substituteVariantId: similar.variant.id }],
    });
    expect(picked.status, JSON.stringify(picked.body)).toBe(200);
    expect(picked.body.data.items[0]).toMatchObject({ status: "substituted" });
    // Another customer cannot see the order's proposals.
    const other = await shopper();
    expect(
      (await request(app).get(`/api/v1/store/orders/${order.id}/substitutions`).set(other)).status,
    ).toBe(404);
  });
});
