import { maskPhone } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, customers } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildBranch } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";

const app = createApp();
const URL = "/api/v1/customers";

let seq = 0;
function phone(): string {
  seq += 1;
  return `0181${String(Date.now() % 10_000).padStart(4, "0")}${String(seq).padStart(3, "0")}`;
}

async function scene() {
  const branch = await buildBranch(db);
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const manager = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
  const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
  return { branch, owner, manager, cashier };
}

describe("a customer known only by a mobile number (D-276)", () => {
  it("is added at the counter with the number alone and shown by the masked number", async () => {
    const { cashier, manager } = await scene();
    const number = phone();
    const id = newId();
    const created = await request(app).post(URL).set(cashier.headers).send({ id, phone: number });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const label = maskPhone(number);
    expect(created.body.data).toMatchObject({ id, name: label, givenName: null });

    // The same number again is the same customer: the counter looks it up instead.
    const again = await request(app)
      .post(URL)
      .set(cashier.headers)
      .send({ id: newId(), phone: number });
    expect(again.status).toBe(409);
    const found = await request(app)
      .get(`${URL}/lookup`)
      .query({ phone: number })
      .set(cashier.headers);
    expect(found.status).toBe(200);
    expect(found.body.data.id).toBe(id);

    // Retrying the same create (a lost answer) is not a conflict.
    const retried = await request(app).post(URL).set(cashier.headers).send({ id, phone: number });
    expect(retried.status).toBe(200);

    // Someone who may see details sees the full record, still without a name.
    const full = await request(app).get(`${URL}/${id}`).set(manager.headers);
    expect(full.body.data).toMatchObject({ name: label, givenName: null, phone: number });

    // The audit row keeps the number masked, as for every customer (D-244).
    const [row] = await db.select().from(auditLog).where(eq(auditLog.entityId, id));
    expect(JSON.stringify(row?.after)).not.toContain(number);
  });

  it("needs a name or a number", async () => {
    const { cashier } = await scene();
    const refused = await request(app).post(URL).set(cashier.headers).send({ id: newId() });
    expect(refused.status).toBe(400);
  });

  it("takes a name later, and goes back to the number if the name is cleared", async () => {
    const { manager } = await scene();
    const number = phone();
    const id = newId();
    await request(app).post(URL).set(manager.headers).send({ id, phone: number }).expect(201);

    const named = await request(app)
      .patch(`${URL}/${id}`)
      .set(manager.headers)
      .send({ name: "Rahima Begum" });
    expect(named.status, JSON.stringify(named.body)).toBe(200);
    expect(named.body.data).toMatchObject({ name: "Rahima Begum", givenName: "Rahima Begum" });

    const cleared = await request(app)
      .patch(`${URL}/${id}`)
      .set(manager.headers)
      .send({ name: null });
    expect(cleared.body.data).toMatchObject({ name: maskPhone(number), givenName: null });

    // A new number moves the label with it; dropping the number would leave nothing to go by.
    const other = phone();
    const moved = await request(app)
      .patch(`${URL}/${id}`)
      .set(manager.headers)
      .send({ phone: other });
    expect(moved.body.data).toMatchObject({ name: maskPhone(other), givenName: null });
    const dropped = await request(app)
      .patch(`${URL}/${id}`)
      .set(manager.headers)
      .send({ phone: null });
    expect(dropped.status).toBe(400);
    const [stored] = await db.select().from(customers).where(eq(customers.id, id));
    expect(stored).toMatchObject({ name: maskPhone(other), nameGiven: false });
  });

  it("is asked for a name before credit (bokeya) is opened", async () => {
    const { owner } = await scene();
    const id = newId();
    await request(app).post(URL).set(owner.headers).send({ id, phone: phone() }).expect(201);
    const open = () =>
      request(app)
        .post("/api/v1/credit-accounts")
        .set(owner.headers)
        .send({ customerId: id, limitPaisa: 500_000, reason: "Regular buyer" });
    const refused = await open();
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.rule).toBe("CUSTOMER_NAME_REQUIRED");
    await request(app)
      .patch(`${URL}/${id}`)
      .set(owner.headers)
      .send({ name: "Karim Mia" })
      .expect(200);
    expect((await open()).status).toBe(201);
  });

  it("is not paired with other number-only customers as a likely duplicate", async () => {
    const { owner } = await scene();
    const ids = [newId(), newId()];
    for (const id of ids) {
      await request(app).post(URL).set(owner.headers).send({ id, phone: phone() }).expect(201);
    }
    const pairs = await request(app)
      .get("/api/v1/customer-duplicates")
      .query({ minSimilarity: 30 })
      .set(owner.headers);
    expect(pairs.status, JSON.stringify(pairs.body)).toBe(200);
    const flagged = (pairs.body.data as { customers: { id: string }[] }[]).some((pair) =>
      pair.customers.every((side) => ids.includes(side.id)),
    );
    expect(flagged).toBe(false);
  });
});
