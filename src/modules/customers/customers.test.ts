import { businessDateOf } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, customerPoints, customers, pointsLedger } from "../../db/schema";
import { newId } from "../../lib/ids";
import { systemContext } from "../../lib/request-context";
import { buildBranch } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import * as pointsService from "./points.service";

const app = createApp();
const URL = "/api/v1/customers";

let phoneSeq = 0;
function phone(): string {
  phoneSeq += 1;
  return `0171${String(Date.now() % 10_000).padStart(4, "0")}${String(phoneSeq).padStart(3, "0")}`;
}

async function scene() {
  const branch = await buildBranch(db);
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const manager = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
  const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
  return { branch, owner, manager, cashier };
}

describe("customer groups (CUS-04)", () => {
  it("creates groups with a member discount, unique by name, and closes them to new members", async () => {
    const { owner, manager } = await scene();
    const id = newId();
    const name = `Wholesale ${id.slice(-6)}`;
    const body = { id, name, discountBp: 300 };
    expect(
      (await request(app).post("/api/v1/customer-groups").set(manager.headers).send(body)).status,
    ).toBe(403);
    const created = await request(app)
      .post("/api/v1/customer-groups")
      .set(owner.headers)
      .send(body);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      id,
      name,
      discountBp: 300,
      isActive: true,
      customerCount: 0,
    });
    expect(
      (await request(app).post("/api/v1/customer-groups").set(owner.headers).send(body)).status,
    ).toBe(200);
    const twin = await request(app)
      .post("/api/v1/customer-groups")
      .set(owner.headers)
      .send({ id: newId(), name: name.toUpperCase(), discountBp: null });
    expect(twin.status).toBe(409);

    const member = await request(app)
      .post(URL)
      .set(manager.headers)
      .send({ id: newId(), name: "Bulk buyer", groupId: id });
    expect(member.body.data.group).toEqual({ id, name, discountBp: 300 });
    expect(
      (await request(app).get(`/api/v1/customer-groups/${id}`).set(manager.headers)).body.data
        .customerCount,
    ).toBe(1);

    await request(app)
      .post(`/api/v1/customer-groups/${id}/deactivate`)
      .set(owner.headers)
      .expect(200);
    const closed = await request(app)
      .post(URL)
      .set(manager.headers)
      .send({ id: newId(), name: "Late buyer", groupId: id });
    expect(closed.status).toBe(400);
    expect(closed.body.error.details[0].path).toBe("groupId");
  });
});

describe("customers (CUS-01)", () => {
  it("registers a customer at the counter with a normalised phone, a code and addresses", async () => {
    const { branch, cashier, manager } = await scene();
    const number = phone();
    const id = newId();
    const created = await request(app)
      .post(URL)
      .set(cashier.headers)
      .send({
        id,
        name: "Rahima Begum",
        phone: `${number.slice(0, 5)}-${number.slice(5)}`,
        addresses: [
          { id: newId(), label: "Home", line: "House 12, Road 3", area: "Sadar", isDefault: true },
          { id: newId(), label: "Shop", line: "Bazar Road", lat: 23.810331, lng: 90.412521 },
        ],
      });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      id,
      name: "Rahima Begum",
      phone: number,
      homeBranch: { id: branch.id },
      pointsBalance: 0,
      isActive: true,
    });
    expect(created.body.data.code).toMatch(/^C\d{6,}$/);
    expect(created.body.data.addresses).toMatchObject([
      { label: "Home", isDefault: true, lat: null },
      { label: "Shop", isDefault: false, lat: 23.810331, lng: 90.412521 },
    ]);
    // A cashier does not see credit; a manager does (no account yet).
    expect(created.body.data).not.toHaveProperty("credit");
    expect(
      (await request(app).get(`${URL}/${id}`).set(manager.headers)).body.data.credit,
    ).toBeNull();

    const again = await request(app)
      .post(URL)
      .set(cashier.headers)
      .send({ id, name: "Rahima Begum", phone: number });
    expect(again.status).toBe(200);
    const sameNumber = await request(app)
      .post(URL)
      .set(cashier.headers)
      .send({ id: newId(), name: "Someone", phone: number });
    expect(sameNumber.status).toBe(409);
    expect(sameNumber.body.error.details).toMatchObject({ field: "phone", customerId: id });

    const byPhone = await request(app).get(`${URL}/lookup?phone=${number}`).set(cashier.headers);
    expect(byPhone.body.data.id).toBe(id);
    const byCode = await request(app)
      .get(`${URL}/lookup?code=${created.body.data.code.toLowerCase()}`)
      .set(cashier.headers);
    expect(byCode.body.data.id).toBe(id);
    const search = await request(app)
      .get(`${URL}?q=${number.slice(-6)}`)
      .set(cashier.headers);
    expect(search.body.data.map((c: { id: string }) => c.id)).toContain(id);

    // Cashiers register and find; editing and deactivating is for managers.
    expect(
      (await request(app).patch(`${URL}/${id}`).set(cashier.headers).send({ notes: "x" })).status,
    ).toBe(403);
    await request(app).post(`${URL}/${id}/deactivate`).set(manager.headers).expect(200);
    expect(
      (await request(app).get(`${URL}/lookup?phone=${number}`).set(cashier.headers)).status,
    ).toBe(404);
    await expect(db.delete(customers).where(eq(customers.id, id))).rejects.toThrow();
  });

  it("edits a customer and its addresses, keeping one default and one owner per phone", async () => {
    const { manager } = await scene();
    const first = phone();
    const second = phone();
    const a = await request(app)
      .post(URL)
      .set(manager.headers)
      .send({ id: newId(), name: "A", phone: first });
    const b = await request(app)
      .post(URL)
      .set(manager.headers)
      .send({ id: newId(), name: "B", phone: second });
    const taken = await request(app)
      .patch(`${URL}/${b.body.data.id}`)
      .set(manager.headers)
      .send({ phone: first });
    expect(taken.status).toBe(409);
    const stale = await request(app)
      .patch(`${URL}/${a.body.data.id}`)
      .set(manager.headers)
      .send({ notes: "Prefers bKash", ifUnmodifiedSince: "2020-01-01T00:00:00.000Z" });
    expect(stale.status).toBe(409);
    const edited = await request(app)
      .patch(`${URL}/${a.body.data.id}`)
      .set(manager.headers)
      .send({ notes: "Prefers bKash", marketingConsent: true, phone: null });
    expect(edited.body.data).toMatchObject({
      notes: "Prefers bKash",
      marketingConsent: true,
      phone: null,
    });

    const customerId = a.body.data.id;
    const home = newId();
    const office = newId();
    await request(app)
      .post(`${URL}/${customerId}/addresses`)
      .set(manager.headers)
      .send({ id: home, label: "Home", line: "Road 1", isDefault: true })
      .expect(201);
    const withOffice = await request(app)
      .post(`${URL}/${customerId}/addresses`)
      .set(manager.headers)
      .send({ id: office, label: "Office", line: "Road 2", isDefault: true });
    expect(
      withOffice.body.data.addresses.map((x: { id: string; isDefault: boolean }) => [
        x.id,
        x.isDefault,
      ]),
    ).toEqual([
      [office, true],
      [home, false],
    ]);
    const half = await request(app)
      .patch(`${URL}/${customerId}/addresses/${home}`)
      .set(manager.headers)
      .send({ lat: 23.5 });
    expect(half.status).toBe(400);
    const removed = await request(app)
      .delete(`${URL}/${customerId}/addresses/${office}`)
      .set(manager.headers);
    expect(removed.body.data.addresses.map((x: { id: string }) => x.id)).toEqual([home]);
    const actions = (
      await db
        .select({ action: auditLog.action })
        .from(auditLog)
        .where(eq(auditLog.entityId, customerId))
    ).map((row) => row.action);
    expect(actions).toEqual([
      "customer.created",
      "customer.updated",
      "customer.address_added",
      "customer.address_added",
      "customer.address_removed",
    ]);
  });
});

describe("loyalty points (CUS-03)", () => {
  it("adjusts points by hand with a reason, never below zero, once per entry id", async () => {
    const { owner, manager } = await scene();
    const created = await request(app)
      .post(URL)
      .set(manager.headers)
      .send({ id: newId(), name: "Points" });
    const customerId = created.body.data.id;
    const entry = { id: newId(), points: 120, reason: "Welcome gift" };
    expect(
      (
        await request(app)
          .post(`${URL}/${customerId}/points/adjust`)
          .set(manager.headers)
          .send(entry)
      ).status,
    ).toBe(403);
    const added = await request(app)
      .post(`${URL}/${customerId}/points/adjust`)
      .set(owner.headers)
      .send(entry);
    expect(added.status).toBe(201);
    expect(added.body.data).toMatchObject({ balance: 120, expiringSoon: 0 });
    expect(
      (await request(app).post(`${URL}/${customerId}/points/adjust`).set(owner.headers).send(entry))
        .status,
    ).toBe(200);
    const tooMany = await request(app)
      .post(`${URL}/${customerId}/points/adjust`)
      .set(owner.headers)
      .send({ id: newId(), points: -500, reason: "Mistake" });
    expect(tooMany.body.error.details).toMatchObject({ rule: "POINTS_INSUFFICIENT", balance: 120 });
    await request(app)
      .post(`${URL}/${customerId}/points/adjust`)
      .set(owner.headers)
      .send({ id: newId(), points: -20, reason: "Duplicate gift" })
      .expect(201);
    const ledger = await request(app)
      .get(`${URL}/${customerId}/points/ledger`)
      .set(manager.headers);
    expect(
      ledger.body.data.map((e: { points: number; balanceAfter: number }) => [
        e.points,
        e.balanceAfter,
      ]),
    ).toEqual([
      [-20, 100],
      [120, 120],
    ]);
    expect(ledger.body.data[1]).toMatchObject({
      type: "adjust",
      note: "Welcome gift",
      createdBy: { id: owner.id },
    });
    expect(ledger.body.data[1].expiresOn).not.toBeNull();
    expect(
      (await request(app).get(`${URL}/${customerId}`).set(manager.headers)).body.data.pointsBalance,
    ).toBe(100);
    await expect(
      db.delete(pointsLedger).where(eq(pointsLedger.customerId, customerId)),
    ).rejects.toThrow();
  });

  it("expires unused points oldest first, once", async () => {
    const { manager } = await scene();
    const created = await request(app)
      .post(URL)
      .set(manager.headers)
      .send({ id: newId(), name: "Expiry" });
    const customerId = created.body.data.id;
    const today = businessDateOf(new Date());
    await db.transaction(async (tx) => {
      // 100 points earned 13 months ago (expired), 50 earned today; 30 redeemed since.
      await pointsService.post(tx, {
        customerId,
        branchId: null,
        type: "earn",
        points: 100,
        businessDate: "2025-10-01",
        createdBy: null,
      });
      await pointsService.post(tx, {
        customerId,
        branchId: null,
        type: "earn",
        points: 50,
        businessDate: today,
        createdBy: null,
      });
      await pointsService.post(tx, {
        customerId,
        branchId: null,
        type: "redeem",
        points: -30,
        businessDate: today,
        createdBy: null,
      });
    });
    const context = systemContext(newId());
    const first = await db.transaction((tx) =>
      pointsService.expireDue(tx, context, customerId, today),
    );
    expect(first).toBe(70);
    const second = await db.transaction((tx) =>
      pointsService.expireDue(tx, context, customerId, today),
    );
    expect(second).toBe(0);
    const [balance] = await db
      .select()
      .from(customerPoints)
      .where(eq(customerPoints.customerId, customerId));
    expect(balance?.balance).toBe(50);
    const summary = await request(app).get(`${URL}/${customerId}/points`).set(manager.headers);
    expect(summary.body.data).toMatchObject({ balance: 50, expiringSoon: 0 });
    // The job walks every customer with due lots; nothing is left for this one.
    const run = await pointsService.expireAllDue(context);
    expect(run.points).toBeGreaterThanOrEqual(0);
    const [after] = await db
      .select()
      .from(customerPoints)
      .where(eq(customerPoints.customerId, customerId));
    expect(after?.balance).toBe(50);
  });
});

describe("purchase history (CUS-02)", () => {
  it("lists a customer's sales in the reader's branches with a summary", async () => {
    const { manager } = await scene();
    const created = await request(app)
      .post(URL)
      .set(manager.headers)
      .send({ id: newId(), name: "History" });
    const history = await request(app)
      .get(`${URL}/${created.body.data.id}/sales`)
      .set(manager.headers);
    expect(history.status).toBe(200);
    expect(history.body.data).toEqual([]);
    expect(history.body.meta.summary).toEqual({
      saleCount: 0,
      totalPaisa: 0,
      firstSaleAt: null,
      lastSaleAt: null,
    });
  });
});
