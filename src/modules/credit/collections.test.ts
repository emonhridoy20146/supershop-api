import { addBusinessDays, businessDateOf } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { cashMovements, creditInvoices, customers } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildBranch, buildTerminal } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";

const app = createApp();
const URL = "/api/v1/customer-payments";
const today = () => businessDateOf(new Date());

async function scene() {
  const branch = await buildBranch(db);
  const terminal = await buildTerminal(db, { branchId: branch.id });
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const manager = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
  const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
  const customerId = newId();
  await db
    .insert(customers)
    .values({
      id: customerId,
      code: `C${customerId.slice(-7).toUpperCase()}`,
      name: "Baki customer",
    });
  await request(app)
    .post("/api/v1/credit-accounts")
    .set(owner.headers)
    .send({ customerId, limitPaisa: 1_000_000, reason: "Known" })
    .expect(201);
  const bill = async (amountPaisa: number, daysAgo: number, reference: string) => {
    const id = newId();
    await request(app)
      .post(`/api/v1/credit-accounts/${customerId}/opening-balances`)
      .set(manager.headers)
      .send({
        id,
        amountPaisa,
        dueDate: addBusinessDays(today(), -daysAgo),
        reference,
        reason: "Paper book",
      })
      .expect(201);
    return id;
  };
  return { branch, terminal, owner, manager, cashier, customerId, bill };
}

describe("collections (CRD-06)", () => {
  it("takes cash into the collector's drawer and settles the oldest bills first", async () => {
    const world = await scene();
    const older = await world.bill(30_000, 20, "Khata p. 1");
    const newer = await world.bill(50_000, 5, "Khata p. 2");
    const pay = { id: newId(), customerId: world.customerId, method: "cash", amountPaisa: 40_000 };
    const noShift = await request(app).post(URL).set(world.cashier.headers).send(pay);
    expect(noShift.body.error.details.rule).toBe("SHIFT_NOT_OPEN");
    const shift = await request(app)
      .post("/api/v1/shifts")
      .set(world.cashier.headers)
      .send({ id: newId(), terminalId: world.terminal.id, openingFloatPaisa: 0 });
    const paid = await request(app).post(URL).set(world.cashier.headers).send(pay);
    expect(paid.status).toBe(201);
    expect(paid.body.data).toMatchObject({
      customer: { id: world.customerId },
      method: "cash",
      amountPaisa: 40_000,
      shiftId: shift.body.data.id,
      allocations: [
        { itemId: older, reference: "Khata p. 1", amountPaisa: 30_000 },
        { itemId: newer, reference: "Khata p. 2", amountPaisa: 10_000 },
      ],
    });
    expect(paid.body.data.number).toMatch(/CP/);
    expect((await request(app).post(URL).set(world.cashier.headers).send(pay)).status).toBe(200);
    const drawer = await db.select().from(cashMovements).where(eq(cashMovements.refId, pay.id));
    expect(drawer.map((m) => [m.type, m.amountPaisa])).toEqual([["collection", 40_000]]);
    const [first] = await db.select().from(creditInvoices).where(eq(creditInvoices.id, older));
    expect(first).toMatchObject({ status: "paid", paidPaisa: 30_000 });
    const account = await request(app)
      .get(`/api/v1/credit-accounts/${world.customerId}`)
      .set(world.manager.headers);
    expect(account.body.data).toMatchObject({ balancePaisa: 40_000 });
  });

  it("pays chosen bills by MFS with a reference, never more than is owed", async () => {
    const world = await scene();
    await world.bill(30_000, 20, "Old");
    const chosen = await world.bill(20_000, 1, "Recent");
    const noRef = await request(app)
      .post(URL)
      .set(world.manager.headers)
      .send({ id: newId(), customerId: world.customerId, method: "bkash", amountPaisa: 20_000 });
    expect(noRef.status).toBe(400);
    const picked = await request(app)
      .post(URL)
      .set(world.manager.headers)
      .send({
        id: newId(),
        customerId: world.customerId,
        method: "bkash",
        amountPaisa: 20_000,
        reference: "TRX9AB12",
        allocations: [{ itemId: chosen, amountPaisa: 20_000 }],
      });
    expect(picked.status).toBe(201);
    expect(picked.body.data).toMatchObject({
      shiftId: null,
      allocations: [{ itemId: chosen, amountPaisa: 20_000 }],
    });
    const tooMuch = await request(app)
      .post(URL)
      .set(world.manager.headers)
      .send({
        id: newId(),
        customerId: world.customerId,
        method: "bank",
        amountPaisa: 30_001,
        reference: "NEFT1",
      });
    expect(tooMuch.body.error.details.rule).toBe("CREDIT_EXCEEDS_BALANCE");
    const listed = await request(app)
      .get(`${URL}?customerId=${world.customerId}`)
      .set(world.manager.headers);
    expect(listed.body.data.map((p: { id: string }) => p.id)).toEqual([picked.body.data.id]);
  });
});
