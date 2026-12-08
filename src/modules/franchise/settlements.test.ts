import { addBusinessDays, businessDateOf, type SystemAccountKey } from "@supershop/shared";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { newId } from "../../lib/ids";
import { systemContext } from "../../lib/request-context";
import { systemRole } from "../../test/builders";
import * as posting from "../accounting/posting.service";
import { app, crmScene } from "../crm/test-support";
import { actor } from "../inventory/doc-test-helpers";
import type { Headers } from "../purchasing/test-support";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

/** Posts journal lines straight to the branch on a past day (sales and costs of the store). */
async function margin(
  branchId: string,
  businessDate: string,
  lines: { account: SystemAccountKey; debitPaisa?: number; creditPaisa?: number }[],
) {
  await db.transaction((tx) =>
    posting.post(tx, systemContext("test"), {
      sourceType: "test_margin",
      sourceId: newId(),
      businessDate,
      branchId,
      memo: "Store margin (test)",
      lines: lines.map((line) =>
        line.debitPaisa === undefined
          ? { account: line.account, creditPaisa: line.creditPaisa ?? 0 }
          : { account: line.account, debitPaisa: line.debitPaisa },
      ),
    }),
  );
}

beforeAll(async () => {
  await systemRole(db, "cashier");
  await systemRole(db, "accountant");
});

describe("investor settlements (FRN-03)", () => {
  it("drafts, approves by a second person, pays, and carries losses and late postings", async () => {
    const world = await crmScene();
    const owner = world.owner.headers;
    const branchId = world.branch.id;
    const accountant = await actor({ roles: ["accountant"], branchIds: [branchId] }, branchId);
    const tag = newId().slice(-6).toUpperCase();
    const today = businessDateOf(new Date());
    const day = (offset: number) => addBusinessDays(today, offset);

    const investorId = newId();
    await post(owner, "/investors", {
      id: investorId,
      code: `set-${tag}`,
      name: `Settled Investor ${tag}`,
      phone: "01711000001",
    }).expect(201);
    const storeId = newId();
    await post(owner, "/investor-stores", {
      id: storeId,
      investorId,
      branchId,
      startsOn: day(-10),
      investedPaisa: 300_000_000,
      profitShareBp: 4000,
      agreementRef: `AGR-${tag}`,
    }).expect(201);
    const bankId = newId();
    await post(owner, "/cash-accounts", {
      id: bankId,
      type: "bank",
      name: `Investor bank ${tag}`,
      branchId,
      bankName: "Sonali Bank",
      // Any non-digit: "a" in "4f2a" matches, "7" is kept. https://regex101.com/?regex=%5CD&testString=4f2a
      accountNo: `77${bankId.slice(-8).replace(/\D/g, "3")}`,
      openingBalancePaisa: 10_000_000,
    }).expect(201);

    // Period one: gross profit 400,000 less an electricity charge of 50,000.
    await margin(branchId, day(-8), [
      { account: "accounts_receivable", debitPaisa: 1_000_000 },
      { account: "sales", creditPaisa: 1_000_000 },
      { account: "cogs", debitPaisa: 600_000 },
      { account: "inventory", creditPaisa: 600_000 },
    ]);
    const electricityId = newId();
    await post(accountant.headers, "/investor-charges", {
      id: electricityId,
      investorStoreId: storeId,
      kind: "electricity",
      chargedOn: day(-6),
      amountPaisa: 50_000,
      description: `DESCO ${tag}`,
    }).expect(201);

    const firstId = newId();
    const draft = { id: firstId, investorStoreId: storeId, periodTo: day(-4) };
    const open = await post(owner, "/investor-settlements", { ...draft, periodTo: today });
    expect(open.body.error.details).toMatchObject({ rule: "INVESTOR_SETTLEMENT_ORDER" });
    const created = await post(owner, "/investor-settlements", draft);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({
      status: "draft",
      periodFrom: day(-10),
      periodTo: day(-4),
      figures: { salesPaisa: 1_000_000, costOfSalesPaisa: 600_000, grossProfitPaisa: 400_000 },
      priorAdjustmentPaisa: 0,
      profitForSharePaisa: 400_000,
      sharePaisa: 160_000,
      chargesPaisa: 50_000,
      netPaisa: 110_000,
    });
    // The settlement prefix: "INS-0001" matches, "SAL-0001" does not. https://regex101.com/?regex=%5EINS&testString=INS-0001
    expect(created.body.data.number).toMatch(/^INS/);
    expect(created.body.data.charges).toHaveLength(1);
    await post(owner, "/investor-settlements", draft).expect(200);
    const second = await post(owner, "/investor-settlements", {
      id: newId(),
      investorStoreId: storeId,
      periodTo: day(-1),
    });
    expect(second.body.error.details).toMatchObject({ rule: "INVESTOR_SETTLEMENT_ORDER" });

    // Maker-checker: the drafter cannot approve.
    const own = await post(owner, `/investor-settlements/${firstId}/approve`);
    expect(own.body.error.details).toMatchObject({ rule: "MAKER_CHECKER" });
    const approved = await post(accountant.headers, `/investor-settlements/${firstId}/approve`);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.data).toMatchObject({ status: "approved", netPaisa: 110_000 });
    expect(approved.body.data.charges[0]).toMatchObject({
      id: electricityId,
      settlementId: firstId,
    });
    const locked = await post(accountant.headers, `/investor-charges/${electricityId}/void`, {
      reason: "Wrong store",
    });
    expect(locked.body.error.details).toMatchObject({ rule: "INVESTOR_CHARGE_SETTLED" });

    const pdf = await get(accountant.headers, `/investor-settlements/${firstId}/statement.pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers["content-type"]).toContain("application/pdf");

    // Paid by bank; the method must match the account.
    const payment = {
      id: newId(),
      paidOn: today,
      method: "cash",
      cashAccountId: bankId,
      reference: `TRX-${tag}`,
    };
    const wrong = await post(
      accountant.headers,
      `/investor-settlements/${firstId}/payment`,
      payment,
    );
    expect(wrong.body.error.details).toMatchObject({ rule: "PAYMENT_ACCOUNT_INVALID" });
    const paid = await post(accountant.headers, `/investor-settlements/${firstId}/payment`, {
      ...payment,
      method: "bank",
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(paid.body.data).toMatchObject({
      status: "paid",
      payment: { direction: "to_investor", amountPaisa: 110_000, method: "bank" },
    });
    await post(accountant.headers, `/investor-settlements/${firstId}/payment`, {
      ...payment,
      method: "bank",
    }).expect(200);
    const final = await post(accountant.headers, `/investor-settlements/${firstId}/cancel`, {
      reason: "Too late",
    });
    expect(final.body.error.details).toMatchObject({ rule: "INVESTOR_SETTLEMENT_STATE" });
    expect((await get(owner, `/investors/${investorId}`)).body.data.balancePaisa).toBe(0);

    // Period two: a loss of 500,000, a late sale of 100,000 into period one, a 30,000 charge.
    await margin(branchId, day(-2), [
      { account: "cogs", debitPaisa: 500_000 },
      { account: "inventory", creditPaisa: 500_000 },
    ]);
    await margin(branchId, day(-7), [
      { account: "accounts_receivable", debitPaisa: 100_000 },
      { account: "sales", creditPaisa: 100_000 },
    ]);
    await post(accountant.headers, "/investor-charges", {
      id: newId(),
      investorStoreId: storeId,
      kind: "maintenance",
      chargedOn: day(-2),
      amountPaisa: 30_000,
      description: `AC repair ${tag}`,
    }).expect(201);
    const twoId = newId();
    const two = await post(accountant.headers, "/investor-settlements", {
      id: twoId,
      investorStoreId: storeId,
      periodTo: day(-1),
    });
    expect(two.status, JSON.stringify(two.body)).toBe(201);
    expect(two.body.data).toMatchObject({
      periodFrom: day(-3),
      figures: { grossProfitPaisa: -500_000 },
      priorAdjustmentPaisa: 100_000,
      lossBroughtForwardPaisa: 0,
      profitForSharePaisa: -400_000,
      sharePaisa: 0,
      lossCarriedPaisa: -400_000,
      chargesPaisa: 30_000,
      netPaisa: -30_000,
    });

    // Approved, cancelled (charges released), drafted again, then the investor pays.
    await post(owner, `/investor-settlements/${twoId}/approve`).expect(200);
    const cancelled = await post(owner, `/investor-settlements/${twoId}/cancel`, {
      reason: "Charge dates to recheck",
    });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body.data).toMatchObject({ status: "cancelled", charges: [] });
    const againId = newId();
    await post(accountant.headers, "/investor-settlements", {
      id: againId,
      investorStoreId: storeId,
      periodTo: day(-1),
    }).expect(201);
    await post(owner, `/investor-settlements/${againId}/approve`).expect(200);
    const received = await post(owner, `/investor-settlements/${againId}/payment`, {
      id: newId(),
      paidOn: today,
      method: "bank",
      cashAccountId: bankId,
      reference: `DEP-${tag}`,
    });
    expect(received.status, JSON.stringify(received.body)).toBe(200);
    expect(received.body.data.payment).toMatchObject({
      direction: "from_investor",
      amountPaisa: 30_000,
    });

    // By business date: both charges are dated before the settlements.
    const ledger = await get(accountant.headers, `/investors/${investorId}/ledger`);
    expect(ledger.body.data.entries.map((entry: { kind: string }) => entry.kind)).toEqual([
      "charge",
      "charge",
      "profit_share",
      "payment",
      "receipt",
    ]);
    expect(ledger.body.data.closingPaisa).toBe(0);
    const listed = await get(
      accountant.headers,
      `/investor-settlements?investorStoreId=${storeId}&status=paid`,
    );
    expect(listed.body.meta.total).toBe(2);
  });
});
