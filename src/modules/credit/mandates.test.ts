import { createHash, randomBytes } from "node:crypto";
import { addBusinessDays, businessDateOf } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import {
  creditAccounts,
  creditMandates,
  customers,
  paymentIntents,
  statementLinks,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import {
  failNextFakeCharges,
  fakeAgreementId,
  fakeCancelledAgreements,
} from "../integrations/payments/fake";
import { chargeDue } from "./mandates.service";

const app = createApp();
const today = () => businessDateOf(new Date());
const DAY_MS = 86_400_000;

beforeEach(() => resetRateLimits());

async function scene(gateways: readonly string[] = ["bkash"]) {
  const branch = await buildBranch(db);
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const manager = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
  const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
  const set = await request(app)
    .put("/api/v1/settings/payments.onlineGateways")
    .set(owner.headers)
    .send({ value: gateways, branchId: branch.id });
  expect(set.status, JSON.stringify(set.body)).toBe(200);
  const customerId = newId();
  await db.insert(customers).values({
    id: customerId,
    code: `C${customerId.slice(-7).toUpperCase()}`,
    name: "Baki customer",
    homeBranchId: branch.id,
  });
  await request(app)
    .post("/api/v1/credit-accounts")
    .set(owner.headers)
    .send({ customerId, limitPaisa: 1_000_000, reason: "Known" })
    .expect(201);
  const bill = async (amountPaisa: number, dueInDays: number) => {
    const res = await request(app)
      .post(`/api/v1/credit-accounts/${customerId}/opening-balances`)
      .set(manager.headers)
      .send({
        id: newId(),
        amountPaisa,
        dueDate: addBusinessDays(today(), dueInDays),
        reference: `Khata ${dueInDays}`,
        reason: "Paper book",
      });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  };
  const token = randomBytes(32).toString("base64url");
  await db.insert(statementLinks).values({
    id: newId(),
    customerId,
    periodFrom: addBusinessDays(today(), -30),
    periodTo: today(),
    tokenHash: createHash("sha256").update(token).digest("hex"),
    expiresAt: new Date(Date.now() + DAY_MS),
  });
  const balance = async () => {
    const [row] = await db
      .select({ balance: creditAccounts.balancePaisa })
      .from(creditAccounts)
      .where(eq(creditAccounts.customerId, customerId));
    return row?.balance ?? 0;
  };
  const mandate = async (id: string) => {
    const [row] = await db.select().from(creditMandates).where(eq(creditMandates.id, id));
    return row;
  };
  const charges = (mandateId: string) =>
    db.select().from(paymentIntents).where(eq(paymentIntents.mandateId, mandateId));
  /** Sets up an agreement from the statement link and confirms it at the fake bKash. */
  const agree = async (maxPerChargePaisa: number) => {
    const id = newId();
    const created = await request(app)
      .post(`/api/v1/public/statements/${token}/auto-debit`)
      .send({ id, maxPerChargePaisa, dayOfMonth: 1 });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data.status).toBe("pending");
    const page = new URL(created.body.data.redirectUrl as string);
    const fake = await request(app).get(`${page.pathname}${page.search}`);
    expect(fake.status).toBe(303);
    const back = await request(app).get(fake.headers.location ?? "");
    expect(back.status, JSON.stringify(back.body)).toBe(303);
    expect(back.headers.location).toContain("/repay/auto-debit?ref=");
    return id;
  };
  return {
    branch,
    owner,
    manager,
    cashier,
    customerId,
    bill,
    token,
    balance,
    mandate,
    charges,
    agree,
  };
}

describe("bKash auto-debit of credit dues (CRD-20, D-202)", () => {
  it("sets up an agreement and charges what has fallen due, up to the cap", async () => {
    const s = await scene();
    await s.bill(30_000, -10);
    await s.bill(50_000, 5);
    const pageUrl = `/api/v1/public/statements/${s.token}/repayment`;
    expect((await request(app).get(pageUrl)).body.data.autoDebit).toEqual({
      offered: true,
      mandate: null,
    });

    const id = await s.agree(20_000);
    const page = (await request(app).get(pageUrl)).body.data;
    expect(page.autoDebit.mandate).toMatchObject({
      id,
      status: "active",
      maxPerChargePaisa: 20_000,
      dayOfMonth: 1,
      redirectUrl: null,
    });
    // The paying number is kept masked only. Matches "0170*****001"; rejects "01700000001".
    // https://regex101.com/?regex=%5E0170%5C*%2B001%24&testString=0170*****001
    expect(page.autoDebit.mandate.payer).toMatch(/^0170\*+001$/);
    const stored = await s.mandate(id);
    expect(stored?.agreementId).toBe(fakeAgreementId(stored?.reference ?? ""));
    const result = await request(app).get(`/api/v1/public/auto-debit/result/${stored?.reference}`);
    expect(result.body.data).toMatchObject({ status: "active", payer: null });

    // One live agreement at a time.
    const second = await request(app)
      .post(`/api/v1/public/statements/${s.token}/auto-debit`)
      .send({ id: newId(), maxPerChargePaisa: 10_000, dayOfMonth: 5 });
    expect(second.body.error.details.rule).toBe("CREDIT_AUTO_DEBIT_INVALID");

    // Only the bill already due is charged, capped at ৳200; once a month.
    await chargeDue();
    expect(await s.balance()).toBe(60_000);
    const [charge] = await s.charges(id);
    expect(charge).toMatchObject({ status: "paid", amountPaisa: 20_000, appliedPaisa: 20_000 });
    expect((await s.mandate(id))?.chargedInPeriod).toBe(today().slice(0, 7));
    await chargeDue();
    expect(await s.charges(id)).toHaveLength(1);

    // Staff see it; cancelling needs account management.
    const listed = await request(app)
      .get(`/api/v1/credit-mandates?customerId=${s.customerId}`)
      .set(s.manager.headers);
    expect(listed.body.data[0]).toMatchObject({
      id,
      status: "active",
      lastCharge: { status: "paid", amountPaisa: 20_000, attempts: 1 },
    });
    const byCashier = await request(app)
      .post(`/api/v1/credit-mandates/${id}/cancel`)
      .set(s.cashier.headers)
      .send({});
    expect(byCashier.status).toBe(403);
    const cancelled = await request(app)
      .post(`/api/v1/credit-mandates/${id}/cancel`)
      .set(s.manager.headers)
      .send({ reason: "Customer asked at the counter" });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body.data).toMatchObject({
      status: "cancelled",
      cancelledBy: { id: s.manager.user.id },
    });
    expect(fakeCancelledAgreements()).toContain(stored?.agreementId);
  });

  it("tries a failed charge again on a later day, and stops when the customer cancels", async () => {
    const s = await scene();
    await s.bill(30_000, -3);
    const id = await s.agree(100_000);
    failNextFakeCharges(1);
    await chargeDue();
    const [failed] = await s.charges(id);
    expect(failed).toMatchObject({ status: "failed", amountPaisa: 30_000 });
    expect(await s.balance()).toBe(30_000);
    // Not again the same day.
    await chargeDue();
    expect(await s.charges(id)).toHaveLength(1);
    await chargeDue(new Date(Date.now() + DAY_MS));
    expect(await s.balance()).toBe(0);
    expect((await s.mandate(id))?.chargeAttempts).toBeGreaterThanOrEqual(1);

    // The customer cancels from the statement link; nothing more is charged.
    await s.bill(10_000, -1);
    const cancelled = await request(app)
      .post(`/api/v1/public/statements/${s.token}/auto-debit/${id}/cancel`)
      .send({ reason: "Paying in person" });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body.data.status).toBe("cancelled");
    await chargeDue(new Date(Date.now() + 2 * DAY_MS));
    expect(await s.balance()).toBe(10_000);
    // Someone else's link cannot cancel it.
    const other = await scene();
    const foreign = await request(app)
      .post(`/api/v1/public/statements/${other.token}/auto-debit/${id}/cancel`)
      .send({});
    expect(foreign.status).toBe(404);
  });

  it("is not offered without bKash at the branch", async () => {
    const s = await scene(["nagad"]);
    await s.bill(30_000, -3);
    expect(
      (await request(app).get(`/api/v1/public/statements/${s.token}/repayment`)).body.data.autoDebit
        .offered,
    ).toBe(false);
    const refused = await request(app)
      .post(`/api/v1/public/statements/${s.token}/auto-debit`)
      .send({ id: newId(), maxPerChargePaisa: 10_000, dayOfMonth: 1 });
    expect(refused.body.error.details.rule).toBe("CREDIT_AUTO_DEBIT_INVALID");
  });
});
