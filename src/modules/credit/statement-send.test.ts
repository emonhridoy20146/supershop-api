import { businessDateOf } from "@supershop/shared";
import { and, desc, eq } from "drizzle-orm";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { customers, smsMessages } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import { sealCustomer } from "../customers/sealed";

const app = createApp();

beforeEach(() => resetRateLimits());

async function scene(phone: string | null) {
  const branch = await buildBranch(db);
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const manager = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
  await request(app)
    .put("/api/v1/settings/payments.onlineGateways")
    .set(owner.headers)
    .send({ value: ["bkash"], branchId: branch.id })
    .expect(200);
  const customerId = newId();
  await db.insert(customers).values(
    sealCustomer({
      id: customerId,
      code: `C${customerId.slice(-7).toUpperCase()}`,
      name: "Baki customer",
      phone,
      homeBranchId: branch.id,
    }),
  );
  await request(app)
    .post("/api/v1/credit-accounts")
    .set(owner.headers)
    .send({ customerId, limitPaisa: 1_000_000, reason: "Known" })
    .expect(201);
  await request(app)
    .post(`/api/v1/credit-accounts/${customerId}/opening-balances`)
    .set(manager.headers)
    .send({
      id: newId(),
      amountPaisa: 40_000,
      dueDate: businessDateOf(new Date()),
      reference: "Khata",
      reason: "Paper book",
    })
    .expect(201);
  return { branch, owner, manager, customerId };
}

/** The link in the last statement SMS sent for the customer's phone. */
async function lastLink(phone: string): Promise<string> {
  const [row] = await db
    .select({ body: smsMessages.body })
    .from(smsMessages)
    .where(and(eq(smsMessages.toPhone, phone), eq(smsMessages.template, "credit_statement")))
    .orderBy(desc(smsMessages.createdAt))
    .limit(1);
  return (row?.body ?? "").split("/st/")[1]?.trim() ?? "";
}

describe("staff send the statement link now (D-203)", () => {
  it("sends the link by SMS, replaces an earlier one and is rate-limited per account", async () => {
    const phone = `017${String(Math.floor(Math.random() * 1e8)).padStart(8, "7")}`;
    const s = await scene(phone);
    const url = `/api/v1/credit-accounts/${s.customerId}/statement-link`;
    const sent = await request(app).post(url).set(s.manager.headers).send({});
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body.data.sms.to).not.toContain(phone.slice(3, 8));
    const first = await lastLink(phone);
    const page = await request(app).get(`/api/v1/public/statements/${first}/repayment`);
    expect(page.status, JSON.stringify(page.body)).toBe(200);

    // Paying from the link: the attempt shows in the customer's payment history.
    const id = newId();
    const started = await request(app)
      .post(`/api/v1/public/statements/${first}/repayment`)
      .send({ id, provider: "bkash", amountPaisa: 40_000 });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const history = await request(app)
      .get(`/api/v1/online-payments/intents?customerId=${s.customerId}`)
      .set(s.owner.headers);
    expect(history.status, JSON.stringify(history.body)).toBe(200);
    expect(history.body.data.map((row: { id: string }) => row.id)).toEqual([id]);

    // Sent again for the same period: only the newest link works.
    await request(app).post(url).set(s.manager.headers).send({}).expect(200);
    const second = await lastLink(phone);
    expect(second).not.toBe(first);
    expect((await request(app).get(`/api/v1/public/statements/${first}/repayment`)).status).toBe(
      404,
    );

    const future = await request(app).post(url).set(s.manager.headers).send({ to: "2999-01-01" });
    expect(future.status).toBe(400);
    const results = await Promise.all(
      [1, 2, 3, 4].map(() => request(app).post(url).set(s.manager.headers).send({})),
    );
    expect(results.map((res) => res.status)).toContain(429);
  });

  it("needs a mobile number and a credit permission", async () => {
    const s = await scene(null);
    const url = `/api/v1/credit-accounts/${s.customerId}/statement-link`;
    expect((await request(app).post(url).set(s.manager.headers).send({})).status).toBe(400);
    const stranger = await actor({ roles: ["picker"], branchIds: [s.branch.id] }, s.branch.id);
    expect((await request(app).post(url).set(stranger.headers).send({})).status).toBe(403);
  });
});
