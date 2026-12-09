import { and, eq, inArray } from "drizzle-orm";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import {
  customerAddresses,
  customerConsents,
  customers,
  customerStoreCredit,
  smsMessages,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch, systemRole, uniquePhone } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import { shopper } from "../store/test-support";
import { eraseInactiveCustomers } from "./erasure.service";
import { openAddress, sealAddress, sealCustomer } from "../customers/sealed";

const app = createApp();
const URL = "/api/v1/privacy/requests";

beforeAll(async () => {
  await systemRole(db, "customer");
});

beforeEach(() => resetRateLimits());

async function scene() {
  const branch = await buildBranch(db);
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const customerId = newId();
  await db.insert(customers).values(
    sealCustomer({
      id: customerId,
      code: `C${customerId.slice(-7).toUpperCase()}`,
      name: "Nasrin Akter",
      phone: uniquePhone(),
      email: "nasrin@example.com",
      homeBranchId: branch.id,
    }),
  );
  await db.insert(customerAddresses).values(
    sealAddress({
      id: newId(),
      customerId,
      label: "Home",
      line: "House 12, Road 3, Mirpur",
      area: "Mirpur",
      isDefault: true,
    }),
  );
  return { branch, owner, customerId };
}

const take = (customerId: string, type: string) => ({
  id: newId(),
  customerId,
  type,
  channel: "counter",
  details: "Asked at the counter",
});

describe("data requests (CUS-09, D-243)", () => {
  it("takes, checks and answers a request for a copy, with the export", async () => {
    const { owner, customerId } = await scene();
    const body = take(customerId, "access");
    const taken = await request(app).post(URL).set(owner.headers).send(body);
    expect(taken.status, JSON.stringify(taken.body)).toBe(201);
    expect(taken.body.data).toMatchObject({ status: "received", type: "access", overdue: false });
    expect(taken.body.data.number.startsWith("DSR-")).toBe(true);
    const days =
      new Date(taken.body.data.dueAt).getTime() - new Date(taken.body.data.receivedAt).getTime();
    expect(days).toBe(30 * 86_400_000);

    const early = await request(app).get(`${URL}/${body.id}/export`).set(owner.headers);
    expect(early.status).toBe(422);
    const unchecked = await request(app)
      .post(`${URL}/${body.id}/fulfil`)
      .set(owner.headers)
      .send({ response: "Sent" });
    expect(unchecked.status).toBe(422);

    const verified = await request(app)
      .post(`${URL}/${body.id}/verify`)
      .set(owner.headers)
      .send({ method: "photo_id_in_person", note: "NID seen" });
    expect(verified.status, JSON.stringify(verified.body)).toBe(200);
    const file = await request(app)
      .get(`${URL}/${body.id}/export`)
      .set(owner.headers)
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => done(null, Buffer.concat(chunks)));
      });
    expect(file.status).toBe(200);
    expect(String(file.headers["content-disposition"])).toContain(".xlsx");
    expect((file.body as Buffer).length).toBeGreaterThan(1000);

    const done = await request(app)
      .post(`${URL}/${body.id}/fulfil`)
      .set(owner.headers)
      .send({ response: "Copy handed over on paper" });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.data).toMatchObject({ status: "fulfilled", closedBy: { id: owner.id } });
    const listed = await request(app)
      .get(`${URL}?status=fulfilled&customerId=${customerId}`)
      .set(owner.headers);
    expect(listed.body.data.map((row: { id: string }) => row.id)).toEqual([body.id]);
  });

  it("withdraws marketing and profiling for an objection", async () => {
    const { owner, customerId } = await scene();
    const body = take(customerId, "objection");
    await request(app).post(URL).set(owner.headers).send(body).expect(201);
    await request(app)
      .post(`${URL}/${body.id}/verify`)
      .set(owner.headers)
      .send({ method: "otp_to_registered_mobile", note: "Code read back" })
      .expect(200);
    await request(app)
      .post(`${URL}/${body.id}/fulfil`)
      .set(owner.headers)
      .send({ response: "No more offers" })
      .expect(200);
    const rows = await db
      .select({ purpose: customerConsents.purpose, action: customerConsents.action })
      .from(customerConsents)
      .where(eq(customerConsents.customerId, customerId));
    expect(rows.map((row) => `${row.purpose}:${row.action}`).sort()).toEqual([
      "marketing:withdraw",
      "profiling:withdraw",
    ]);
  });

  it("lets a signed-in customer ask and refuses other people's requests", async () => {
    const headers = await shopper();
    const id = newId();
    const asked = await request(app)
      .post("/api/v1/store/privacy/requests")
      .set(headers)
      .send({ id, type: "access", details: "Please send my data" });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    expect(asked.body.data).toMatchObject({ status: "verified", channel: "web" });
    const own = await request(app).get("/api/v1/store/privacy/requests").set(headers);
    expect(own.body.data.map((row: { id: string }) => row.id)).toEqual([id]);
    const file = await request(app).get(`/api/v1/store/privacy/requests/${id}/export`).set(headers);
    expect(file.status).toBe(200);

    const { owner, customerId } = await scene();
    const other = take(customerId, "access");
    await request(app).post(URL).set(owner.headers).send(other).expect(201);
    const peek = await request(app)
      .get(`/api/v1/store/privacy/requests/${other.id}/export`)
      .set(headers);
    expect(peek.status).toBe(404);
    expect((await request(app).get(URL).set(headers)).status).toBe(403);
  });
});

describe("erasure (CUS-10, D-243)", () => {
  it("erases the mapped personal data and keeps the customer row", async () => {
    const { owner, customerId } = await scene();
    const smsId = newId();
    await db.insert(smsMessages).values({
      id: smsId,
      customerId,
      template: "otp",
      purpose: "otp",
      provider: "log",
      toPhone: "8801711000009",
      body: "Hello",
    });
    const body = take(customerId, "erasure");
    await request(app).post(URL).set(owner.headers).send(body).expect(201);
    await request(app)
      .post(`${URL}/${body.id}/verify`)
      .set(owner.headers)
      .send({ method: "photo_id_in_person", note: "NID seen" })
      .expect(200);
    const done = await request(app)
      .post(`${URL}/${body.id}/fulfil`)
      .set(owner.headers)
      .send({ response: "Erased" });
    expect(done.status, JSON.stringify(done.body)).toBe(200);

    const [row] = await db.select().from(customers).where(eq(customers.id, customerId));
    expect(row).toMatchObject({
      name: "Erased customer",
      legacyPhone: null,
      phoneEnc: null,
      phoneHash: null,
      phoneTail: null,
      email: null,
      isActive: false,
    });
    expect(row?.anonymisedAt).not.toBeNull();
    const [address] = await db
      .select()
      .from(customerAddresses)
      .where(eq(customerAddresses.customerId, customerId));
    // CUS-12 (D-244): the placeholder is written sealed, so the address still opens.
    expect(address?.lineEnc).not.toContain("Erased");
    expect(address && openAddress(address)).toMatchObject({ line: "Erased", area: null });
    expect(address).toMatchObject({ areaEnc: null, areaHash: null, legacyLine: null });
    const [sms] = await db.select().from(smsMessages).where(eq(smsMessages.id, smsId));
    expect(sms?.toPhone).toBe("");

    const again = await request(app)
      .post(`/api/v1/privacy/customers/${customerId}/erase`)
      .set(owner.headers)
      .send({ reason: "Twice" });
    expect(again.status).toBe(422);
    expect(again.body.error.details.blockers).toEqual(["already_erased"]);
  });

  it("is refused under a legal hold or with money still held", async () => {
    const { owner, customerId } = await scene();
    const otherOwner = await actor({ roles: ["owner"] });
    const holdId = newId();
    await request(app)
      .post("/api/v1/legal-holds")
      .set(owner.headers)
      .send({
        id: holdId,
        subjectType: "customer",
        subjectId: customerId,
        periodFrom: "2020-01-01",
        reference: "Court order 7/2026",
        reason: "Dispute",
      })
      .expect(201);
    await db.insert(customerStoreCredit).values({ customerId, balancePaisa: 5000 });
    const check = await request(app)
      .get(`/api/v1/privacy/customers/${customerId}/erasure-check`)
      .set(owner.headers);
    expect(check.body.data.blockers.sort()).toEqual(["legal_hold", "store_credit"]);
    const refused = await request(app)
      .post(`/api/v1/privacy/customers/${customerId}/erase`)
      .set(owner.headers)
      .send({ reason: "Asked by phone" });
    expect(refused.status).toBe(422);
    const [row] = await db.select().from(customers).where(eq(customers.id, customerId));
    expect(row?.name).toBe("Nasrin Akter");

    await request(app)
      .post(`/api/v1/legal-holds/${holdId}/release`)
      .set(otherOwner.headers)
      .send({ reason: "Settled" })
      .expect(200);
    await db
      .update(customerStoreCredit)
      .set({ balancePaisa: 0 })
      .where(and(eq(customerStoreCredit.customerId, customerId)));
    const erased = await request(app)
      .post(`/api/v1/privacy/customers/${customerId}/erase`)
      .set(owner.headers)
      .send({ reason: "Asked by phone" });
    expect(erased.status, JSON.stringify(erased.body)).toBe(200);
  });
});

describe("erasure at retention expiry (CUS-10, D-243)", () => {
  it("erases customers inactive for the set years and skips held ones", async () => {
    const old = new Date("2001-03-01T00:00:00Z");
    const ids = [newId(), newId()];
    await db.insert(customers).values(
      ids.map((id) => ({
        id,
        code: `C${id.slice(-7).toUpperCase()}`,
        name: "Old customer",
        phone: uniquePhone(),
        createdAt: old,
        updatedAt: old,
      })),
    );
    const { owner } = await scene();
    await request(app)
      .post("/api/v1/legal-holds")
      .set(owner.headers)
      .send({
        id: newId(),
        subjectType: "customer",
        subjectId: ids[1],
        periodFrom: "2000-01-01",
        reference: "Audit 2001",
        reason: "Tax audit",
      })
      .expect(201);
    const result = await eraseInactiveCustomers(new Date("2010-01-01T00:00:00Z"));
    expect(result.erased).toBeGreaterThanOrEqual(1);
    expect(result.skipped).toBeGreaterThanOrEqual(1);
    const rows = await db
      .select({ id: customers.id, name: customers.name })
      .from(customers)
      .where(inArray(customers.id, ids));
    expect(rows.find((row) => row.id === ids[0])?.name).toBe("Erased customer");
    expect(rows.find((row) => row.id === ids[1])?.name).toBe("Old customer");
  });
});
