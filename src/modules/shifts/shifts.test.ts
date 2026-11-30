import { businessDateOf } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import {
  cashMovements,
  heldCarts,
  saleInvoices,
  salePayments,
  sales,
  shifts,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildBranch, buildTerminal } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import * as shiftsService from "./shifts.service";

const app = createApp();
const URL = "/api/v1/shifts";

async function scene() {
  const branch = await buildBranch(db);
  const counter = await buildTerminal(db, { branchId: branch.id });
  const second = await buildTerminal(db, { branchId: branch.id });
  const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
  const other = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
  const manager = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
  return { branch, counter, second, cashier, other, manager };
}

function openShift(headers: Record<string, string>, terminalId: string, body: object = {}) {
  return request(app)
    .post(URL)
    .set(headers)
    .send({ id: newId(), terminalId, openingFloatPaisa: 500_000, ...body });
}

/** A completed cash sale on the shift, with its cash in the drawer, as task 3.9 writes it. */
async function cashSale(
  shiftId: string,
  world: Awaited<ReturnType<typeof scene>>,
  total: number,
  tendered: number,
) {
  await db.transaction(async (tx) => {
    const shift = await shiftsService.lockOpenShiftOf(tx, world.cashier.id);
    const id = newId();
    const soldAt = new Date();
    const invoiceNo = `${world.counter.code}-${id.slice(-10)}`;
    await tx.insert(sales).values({
      id,
      soldAt,
      branchId: world.branch.id,
      terminalId: world.counter.id,
      shiftId,
      cashierId: world.cashier.id,
      invoiceNo,
      businessDate: businessDateOf(soldAt),
      subtotalPaisa: total,
      lineDiscountPaisa: 0,
      billDiscountPaisa: 0,
      discountPaisa: 0,
      netPaisa: total,
      vatPaisa: 0,
      roundingPaisa: 0,
      totalPaisa: total,
      paidPaisa: tendered,
      changePaisa: tendered - total,
      vatRegistered: false,
      pricingHash: "0".repeat(64),
      pricingEngineVersion: "1",
    });
    await tx.insert(saleInvoices).values({
      invoiceNo,
      saleId: id,
      soldAt,
      branchId: world.branch.id,
      terminalId: world.counter.id,
    });
    await tx.insert(salePayments).values({
      id: newId(),
      soldAt,
      saleId: id,
      lineNo: 1,
      method: "cash",
      amountPaisa: tendered,
    });
    await shiftsService.recordCash(tx, {
      shift,
      type: "sale",
      amountPaisa: total,
      refType: "sale",
      refId: id,
      createdBy: world.cashier.id,
    });
  });
}

describe("shifts (POS-11)", () => {
  it("opens one shift per counter and per cashier, with the float in the drawer", async () => {
    const world = await scene();
    const { cashier, other, manager, counter, second } = world;
    const mismatch = await openShift(cashier.headers, counter.id, {
      floatDenominations: { "1000": 4 },
    });
    expect(mismatch.status).toBe(400);
    const id = newId();
    const opened = await openShift(cashier.headers, counter.id, {
      id,
      floatDenominations: { "1000": 4, "500": 2 },
      note: "Float from the safe",
    });
    expect(opened.status).toBe(201);
    expect(opened.body.data).toMatchObject({
      id,
      status: "open",
      terminal: { id: counter.id },
      cashier: { id: cashier.id },
      openingFloatPaisa: 500_000,
      // Blind close: the cashier does not see what the drawer should hold.
      expectedCashPaisa: null,
    });
    expect(opened.body.data.number).toMatch(/SH/);
    expect((await openShift(cashier.headers, counter.id, { id })).status).toBe(200);

    const busyCounter = await openShift(other.headers, counter.id);
    expect(busyCounter.body.error.details.rule).toBe("SHIFT_ALREADY_OPEN");
    const busyCashier = await openShift(cashier.headers, second.id);
    expect(busyCashier.body.error.details.rule).toBe("SHIFT_ALREADY_OPEN");

    const current = await request(app).get(`${URL}/current`).set(cashier.headers);
    expect(current.body.data.id).toBe(id);
    expect((await request(app).get(`${URL}/current`).set(other.headers)).body.data).toBeNull();
    const seen = await request(app).get(`${URL}/${id}`).set(manager.headers);
    expect(seen.body.data.expectedCashPaisa).toBe(500_000);
    // Another cashier does not see the shift; the cashier's list holds only their own.
    expect((await request(app).get(`${URL}/${id}`).set(other.headers)).status).toBe(404);
    const mine = await request(app).get(URL).set(other.headers);
    expect(mine.body.data).toEqual([]);
  });

  it("records cash in, cash out and drops, never more out than the drawer holds", async () => {
    const world = await scene();
    const opened = await openShift(world.cashier.headers, world.counter.id, {
      openingFloatPaisa: 100_000,
    });
    const id = opened.body.data.id;
    const move = (type: string, amountPaisa: number, movementId = newId()) =>
      request(app)
        .post(`${URL}/${id}/cash-movements`)
        .set(world.cashier.headers)
        .send({ id: movementId, type, amountPaisa, reason: `${type} by hand` });
    expect((await move("cash_in", 50_000)).status).toBe(201);
    const outId = newId();
    expect((await move("cash_out", 20_000, outId)).status).toBe(201);
    expect((await move("cash_out", 20_000, outId)).status).toBe(201);
    const tooMuch = await move("drop", 200_000);
    expect(tooMuch.body.error.details.rule).toBe("CASH_INSUFFICIENT");
    expect((await move("drop", 100_000)).status).toBe(201);
    const movements = await request(app)
      .get(`${URL}/${id}/cash-movements`)
      .set(world.cashier.headers);
    expect(
      movements.body.data.map((m: { type: string; amountPaisa: number }) => [
        m.type,
        m.amountPaisa,
      ]),
    ).toEqual([
      ["float", 100_000],
      ["cash_in", 50_000],
      ["cash_out", -20_000],
      ["drop", -100_000],
    ]);
    await expect(db.delete(cashMovements).where(eq(cashMovements.shiftId, id))).rejects.toThrow();
  });

  it("gives the X report to supervisors and closes blind with a kept Z report", async () => {
    const world = await scene();
    const opened = await openShift(world.cashier.headers, world.counter.id, {
      openingFloatPaisa: 200_000,
    });
    const id = opened.body.data.id;
    await cashSale(id, world, 18_000, 20_000);
    await cashSale(id, world, 7000, 7000);
    expect(
      (await request(app).get(`${URL}/${id}/x-report`).set(world.cashier.headers)).status,
    ).toBe(403);
    const x = await request(app).get(`${URL}/${id}/x-report`).set(world.manager.headers);
    expect(x.body.data).toMatchObject({
      kind: "x",
      sales: { count: 2, totalPaisa: 25_000 },
      payments: [{ method: "cash", count: 2, amountPaisa: 25_000 }],
      cash: {
        byType: { float: 200_000, sale: 25_000 },
        expectedPaisa: 225_000,
        countedPaisa: null,
      },
    });

    // Held bills keep the counter from closing.
    const heldId = newId();
    await db.insert(heldCarts).values({
      id: heldId,
      branchId: world.branch.id,
      terminalId: world.counter.id,
      shiftId: id,
      cashierId: world.cashier.id,
      label: "Blue shirt",
      cart: {
        customerId: null,
        lines: [],
        charges: [],
        couponCodes: [],
        billDiscount: null,
        declinedRewardPromotionIds: [],
        buyer: null,
        payments: [],
      },
      lineCount: 0,
    });
    const blocked = await request(app)
      .post(`${URL}/${id}/close`)
      .set(world.cashier.headers)
      .send({ denominations: { "1000": 2 } });
    expect(blocked.body.error.details).toMatchObject({ rule: "HELD_CARTS_OPEN", heldCarts: 1 });
    await db.delete(heldCarts).where(eq(heldCarts.id, heldId));

    // Another cashier cannot close it; the count is ৳2,240 against ৳2,250 expected.
    expect(
      (
        await request(app)
          .post(`${URL}/${id}/close`)
          .set(world.other.headers)
          .send({ denominations: {} })
      ).status,
    ).toBe(404);
    const closed = await request(app)
      .post(`${URL}/${id}/close`)
      .set(world.cashier.headers)
      .send({ denominations: { "1000": 2, "200": 1, "20": 2 }, note: "One ৳10 short" });
    expect(closed.status).toBe(200);
    expect(closed.body.data).toMatchObject({
      kind: "z",
      shift: {
        status: "closed",
        expectedCashPaisa: 225_000,
        countedCashPaisa: 224_000,
        variancePaisa: -1000,
      },
      sales: { count: 2, totalPaisa: 25_000 },
      cash: { expectedPaisa: 225_000, countedPaisa: 224_000, variancePaisa: -1000 },
    });
    const kept = await request(app).get(`${URL}/${id}/z-report`).set(world.cashier.headers);
    expect(kept.body.data).toEqual(closed.body.data);
    // Closed is final.
    const late = await request(app)
      .post(`${URL}/${id}/cash-movements`)
      .set(world.cashier.headers)
      .send({ id: newId(), type: "cash_in", amountPaisa: 100, reason: "Late" });
    expect(late.status).toBe(409);
    await expect(
      db.update(shifts).set({ countedCashPaisa: 225_000 }).where(eq(shifts.id, id)),
    ).rejects.toThrow();
    // The counter is free for the next shift.
    expect((await openShift(world.other.headers, world.counter.id)).status).toBe(201);
  });

  it("lets a manager close another cashier's shift", async () => {
    const world = await scene();
    const opened = await openShift(world.cashier.headers, world.counter.id, {
      openingFloatPaisa: 0,
    });
    const closed = await request(app)
      .post(`${URL}/${opened.body.data.id}/close`)
      .set(world.manager.headers)
      .send({ denominations: {} });
    expect(closed.body.data.shift).toMatchObject({
      status: "closed",
      closedBy: { id: world.manager.id },
      expectedCashPaisa: 0,
      variancePaisa: 0,
    });
  });
});
