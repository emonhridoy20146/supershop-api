import { createHash, randomBytes } from "node:crypto";
import { addBusinessDays, businessDateOf } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import {
  accounts,
  creditAccounts,
  customerPayments,
  customers,
  journalEntries,
  journalLines,
  paymentIntents,
  paymentRefunds,
  statementLinks,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch, systemRole } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import { balanceOf } from "../customers/store-credit.service";
import { shopper } from "../store/test-support";

const app = createApp();
const today = () => businessDateOf(new Date());
const DAY_MS = 86_400_000;

const MERCHANT = {
  tag: "26",
  guid: "bd.gov.bb.bangla-qr",
  merchantId: "MID0012345",
  mcc: "5411",
  merchantName: "SuperShop",
  city: "Bogura",
  callback: false,
};
const BANK = {
  bankName: "Sonali Bank",
  branchName: "Bogura",
  accountName: "SuperShop Ltd",
  accountNumber: "0123456789",
};

beforeAll(async () => {
  await systemRole(db, "customer");
});
beforeEach(() => resetRateLimits());

async function setting(
  headers: Record<string, string>,
  key: string,
  value: unknown,
  branchId?: string,
) {
  const res = await request(app)
    .put(`/api/v1/settings/${key}`)
    .set(headers)
    .send(branchId ? { value, branchId } : { value });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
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
  for (const row of rows) {
    const key = row.key ?? "";
    net[key] = (net[key] ?? 0) + row.debit - row.credit;
  }
  return net;
}

async function scene(existingCustomerId?: string) {
  const branch = await buildBranch(db);
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const manager = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
  const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
  const customerId = existingCustomerId ?? newId();
  if (!existingCustomerId) {
    await db.insert(customers).values({
      id: customerId,
      code: `C${customerId.slice(-7).toUpperCase()}`,
      name: "Baki customer",
    });
  }
  await request(app)
    .post("/api/v1/credit-accounts")
    .set(owner.headers)
    .send({ customerId, limitPaisa: 1_000_000, reason: "Known" })
    .expect(201);
  const bill = async (amountPaisa: number, daysAgo: number) => {
    const res = await request(app)
      .post(`/api/v1/credit-accounts/${customerId}/opening-balances`)
      .set(manager.headers)
      .send({
        id: newId(),
        amountPaisa,
        dueDate: addBusinessDays(today(), -daysAgo),
        reference: `Khata ${daysAgo}`,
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
  return { branch, owner, manager, cashier, customerId, bill, token, balance };
}

/** The fake gateway's page: pays `amount` (taka) and comes back through the return URL. */
async function payAtGateway(redirectUrl: string, amount?: string) {
  const page = new URL(redirectUrl);
  if (amount) page.searchParams.set("amount", amount);
  const fakePay = await request(app).get(`${page.pathname}${page.search}&status=success`);
  expect(fakePay.status).toBe(303);
  const returned = await request(app).get(fakePay.headers.location ?? "");
  expect(returned.status, JSON.stringify(returned.body)).toBe(303);
  return returned.headers.location ?? "";
}

describe("remote repayment of credit dues (CRD-19, D-201)", () => {
  it("pays from the statement link through a gateway; an overpayment goes back", async () => {
    const s = await scene();
    await s.bill(30_000, 20);
    await s.bill(50_000, -5);
    const url = `/api/v1/public/statements/${s.token}/repayment`;

    // Nothing offered until a gateway is chosen for the branch.
    const bare = await request(app).get(url);
    expect(bare.status, JSON.stringify(bare.body)).toBe(200);
    expect(bare.headers["cache-control"]).toContain("no-store");
    expect(bare.body.data, JSON.stringify(bare.body.data)).toMatchObject({
      balancePaisa: 80_000,
      overduePaisa: 30_000,
      minPaisa: 10_000,
      providers: [],
      bankAccount: null,
    });
    await setting(s.owner.headers, "payments.onlineGateways", ["bkash"], s.branch.id);
    expect((await request(app).get(url)).body.data.providers).toEqual(["bkash"]);

    // Limits: not more than owed, not less than the least.
    const tooMuch = await request(app)
      .post(url)
      .send({ id: newId(), provider: "bkash", amountPaisa: 90_000 });
    expect(tooMuch.body.error.details.rule).toBe("CREDIT_REPAYMENT_INVALID");
    const tooLittle = await request(app)
      .post(url)
      .send({ id: newId(), provider: "bkash", amountPaisa: 5_000 });
    expect(tooLittle.body.error.details.rule).toBe("CREDIT_REPAYMENT_INVALID");
    const nagad = await request(app).post(url).send({ id: newId(), provider: "nagad" });
    expect(nagad.body.error.details.rule).toBe("PAYMENT_PROVIDER_UNAVAILABLE");

    // A part payment: booked against the oldest bill, journal through gateway clearing.
    const firstId = newId();
    const started = await request(app)
      .post(url)
      .send({ id: firstId, provider: "bkash", amountPaisa: 30_000 });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const attempt = started.body.data.attempts[0];
    expect(attempt).toMatchObject({ id: firstId, status: "pending", amountPaisa: 30_000 });
    // A retry with the same id is the same attempt.
    const again = await request(app)
      .post(url)
      .send({ id: firstId, provider: "bkash", amountPaisa: 30_000 });
    expect(again.status).toBe(201);
    expect(again.body.data.attempts).toHaveLength(1);
    const landing = await payAtGateway(attempt.redirectUrl as string);
    expect(landing).toContain(`/repay/result?ref=${attempt.reference}`);
    expect(await s.balance()).toBe(50_000);
    const [payment] = await db
      .select()
      .from(customerPayments)
      .where(eq(customerPayments.intentId, firstId));
    expect(payment).toMatchObject({ method: "bkash", amountPaisa: 30_000 });
    expect(await journalOf("customer_payment", payment?.id ?? "")).toEqual({
      gateway_clearing: 30_000,
      accounts_receivable: -30_000,
    });
    const result = await request(app).get(`/api/v1/public/credit-repayments/${attempt.reference}`);
    expect(result.body.data).toMatchObject({ status: "paid", appliedPaisa: 30_000 });
    expect((await request(app).get("/api/v1/public/credit-repayments/PNOTREAL00000")).status).toBe(
      404,
    );
    // Coming back twice books nothing more.
    await payAtGateway(attempt.redirectUrl as string);
    expect(await s.balance()).toBe(50_000);

    // The whole balance, but the customer pays more at the gateway: the rest is refunded.
    const secondId = newId();
    const whole = await request(app).post(url).send({ id: secondId, provider: "bkash" });
    expect(whole.body.data.attempts[0]).toMatchObject({ id: secondId, amountPaisa: 50_000 });
    await payAtGateway(whole.body.data.attempts[0].redirectUrl as string, "600.00");
    expect(await s.balance()).toBe(0);
    const [intent] = await db.select().from(paymentIntents).where(eq(paymentIntents.id, secondId));
    expect(intent).toMatchObject({
      amountPaisa: 60_000,
      appliedPaisa: 50_000,
      refundedPaisa: 10_000,
    });
    const [refund] = await db
      .select()
      .from(paymentRefunds)
      .where(eq(paymentRefunds.intentId, secondId));
    expect(refund).toMatchObject({ amountPaisa: 10_000, reason: "overpaid" });
    expect(await journalOf("payment_intent", secondId)).toEqual({
      gateway_clearing: 10_000,
      order_prepayments: -10_000,
    });
    // Nothing owed: nothing more can be started.
    const done = await request(app).post(url).send({ id: newId(), provider: "bkash" });
    expect(done.body.error.details.rule).toBe("CREDIT_REPAYMENT_INVALID");
    // A forged link is not found.
    expect(
      (await request(app).get(`/api/v1/public/statements/${"x".repeat(43)}/repayment`)).status,
    ).toBe(404);
  });

  it("pays by Bangla QR from the app; staff confirm it by hand", async () => {
    const headers = await shopper();
    const account = await request(app).get("/api/v1/store/account").set(headers);
    const s = await scene(account.body.data.customer.id as string);
    const customer = { headers };
    await s.bill(40_000, 10);
    await setting(s.owner.headers, "payments.banglaQrMerchant", MERCHANT, s.branch.id);
    const page = await request(app).get("/api/v1/store/credit").set(customer.headers);
    expect(page.status, JSON.stringify(page.body)).toBe(200);
    expect(page.body.data).toMatchObject({ balancePaisa: 40_000, providers: ["bangla_qr"] });
    const id = newId();
    const started = await request(app)
      .post("/api/v1/store/credit/pay")
      .set(customer.headers)
      .send({ id, provider: "bangla_qr", amountPaisa: 25_000 });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect(started.body.data.attempts[0].qrPayload).toContain("MID0012345");
    const confirmed = await request(app)
      .post(`/api/v1/online-payments/intents/${id}/confirm`)
      .set(s.owner.headers)
      .send({ transactionId: `BQ${newId().slice(-10).toUpperCase()}` });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect(await s.balance()).toBe(15_000);
    const [payment] = await db
      .select()
      .from(customerPayments)
      .where(eq(customerPayments.intentId, id));
    expect(await journalOf("customer_payment", payment?.id ?? "")).toEqual({
      mfs_clearing: 25_000,
      accounts_receivable: -25_000,
    });
  });

  it("takes bank transfer claims that staff verify or reject", async () => {
    const s = await scene();
    await s.bill(60_000, 10);
    const url = `/api/v1/public/statements/${s.token}/transfer-claims`;
    const claim = (body: object) =>
      request(app)
        .post(url)
        .send({
          id: newId(),
          bankName: "DBBL",
          transferredOn: today(),
          reference: `TRF${newId().slice(-8)}`,
          amountPaisa: 20_000,
          ...body,
        });
    // Not offered until the shop's account is set.
    expect((await claim({})).body.error.details.rule).toBe("CREDIT_REPAYMENT_INVALID");
    await setting(s.owner.headers, "credit.repaymentBankAccount", BANK);
    expect(
      (await request(app).get(`/api/v1/public/statements/${s.token}/repayment`)).body.data
        .bankAccount,
    ).toMatchObject({ bankName: "Sonali Bank" });

    const first = await claim({ reference: "TRF-0001" });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.data.claims[0]).toMatchObject({ status: "pending", amountPaisa: 20_000 });
    const claimId = first.body.data.claims[0].id as string;
    // The same bank reference is not claimed twice; a slip needs the app.
    const twice = await claim({ reference: "trf-0001" });
    expect(twice.status).toBe(409);
    const slip = await claim({ slipFileId: newId() });
    expect(slip.status).toBe(400);

    // A cashier sees nothing to verify; the manager verifies.
    const list = await request(app)
      .get("/api/v1/credit-transfer-claims?status=pending")
      .set(s.manager.headers);
    expect(list.status).toBe(200);
    expect(list.body.data.map((row: { id: string }) => row.id)).toContain(claimId);
    const byCashier = await request(app)
      .post(`/api/v1/credit-transfer-claims/${claimId}/verify`)
      .set(s.cashier.headers)
      .send({});
    expect(byCashier.status).toBe(403);
    const verified = await request(app)
      .post(`/api/v1/credit-transfer-claims/${claimId}/verify`)
      .set(s.manager.headers)
      .send({ note: "On the bank statement" });
    expect(verified.status, JSON.stringify(verified.body)).toBe(200);
    expect(verified.body.data).toMatchObject({
      status: "verified",
      decidedBy: { id: s.manager.user.id },
    });
    expect(verified.body.data.payment.number).toBeTruthy();
    expect(await s.balance()).toBe(40_000);
    expect(await journalOf("customer_payment", verified.body.data.payment.id)).toEqual({
      bank: 20_000,
      accounts_receivable: -20_000,
    });
    const twiceDecided = await request(app)
      .post(`/api/v1/credit-transfer-claims/${claimId}/reject`)
      .set(s.manager.headers)
      .send({ reason: "Too late" });
    expect(twiceDecided.status).toBe(409);

    // A claim for 400 is sent; meanwhile 300 more is paid, so 100 goes to the wallet.
    const big = await claim({ amountPaisa: 40_000, reference: "TRF-0002" });
    const bigId = big.body.data.claims[0].id as string;
    const other = await claim({ amountPaisa: 30_000, reference: "TRF-0003" });
    const otherId = other.body.data.claims[0].id as string;
    await request(app)
      .post(`/api/v1/credit-transfer-claims/${otherId}/verify`)
      .set(s.manager.headers)
      .send({})
      .expect(200);
    const partly = await request(app)
      .post(`/api/v1/credit-transfer-claims/${bigId}/verify`)
      .set(s.manager.headers)
      .send({});
    expect(partly.status, JSON.stringify(partly.body)).toBe(200);
    expect(await s.balance()).toBe(0);
    expect(await balanceOf(db, s.customerId)).toBe(30_000);

    // Rejected claims free their reference; nothing owed now refuses verification.
    const late = await claim({ reference: "TRF-0004" });
    expect(late.body.error.details.rule).toBe("CREDIT_REPAYMENT_INVALID");
    const rejected = await request(app)
      .post(`/api/v1/credit-transfer-claims/${bigId}/reject`)
      .set(s.manager.headers)
      .send({ reason: "x" });
    expect(rejected.status).toBe(409);
  });
});
