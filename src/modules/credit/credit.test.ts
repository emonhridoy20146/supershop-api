import { addBusinessDays, businessDateOf } from "@supershop/shared";
import { and, eq, sql } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db, type Tx } from "../../db/client";
import {
  auditLog,
  creditAccounts,
  creditInvoices,
  customerLedger,
  customers,
  heldCarts,
  saleInvoices,
  sales,
} from "../../db/schema";
import { AppError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { buildBranch, buildTerminal, uniquePhone } from "../../test/builders";
import { devOutbox } from "../sms/provider";
import { previousMonth, sendActivitySms, sendMonthlyStatements } from "./credit-notify.service";
import { actor } from "../inventory/doc-test-helpers";
import * as ledgerService from "./credit-ledger.service";
import { sealPhone } from "../customers/sealed";

const app = createApp();
const URL = "/api/v1/credit-accounts";
const today = () => businessDateOf(new Date());

async function scene() {
  const branch = await buildBranch(db);
  const terminal = await buildTerminal(db, { branchId: branch.id });
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const manager = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
  const cashier = await actor({ roles: ["cashier"], branchIds: [branch.id] }, branch.id);
  const customerId = newId();
  await db.insert(customers).values({
    id: customerId,
    code: `C${customerId.slice(-7).toUpperCase()}`,
    name: "Karim Traders",
  });
  return { branch, terminal, owner, manager, cashier, customerId };
}

type Scene = Awaited<ReturnType<typeof scene>>;

async function openAccount(world: Scene, limitPaisa: number, extra: object = {}) {
  const res = await request(app)
    .post(URL)
    .set(world.owner.headers)
    .send({ customerId: world.customerId, limitPaisa, reason: "Known for years", ...extra });
  expect(res.status).toBe(201);
  return res.body.data;
}

/** A credit sale row (what task 3.9 writes), so open items can point at a real sale. */
async function insertCreditSale(tx: Tx, world: Scene, totalPaisa: number) {
  const id = newId();
  const soldAt = new Date();
  const invoiceNo = `${world.terminal.code}-${id.slice(-10)}`;
  await tx.insert(sales).values({
    id,
    soldAt,
    branchId: world.branch.id,
    terminalId: world.terminal.id,
    cashierId: world.cashier.id,
    customerId: world.customerId,
    invoiceNo,
    businessDate: businessDateOf(soldAt),
    subtotalPaisa: totalPaisa,
    lineDiscountPaisa: 0,
    billDiscountPaisa: 0,
    discountPaisa: 0,
    netPaisa: totalPaisa,
    vatPaisa: 0,
    roundingPaisa: 0,
    totalPaisa,
    paidPaisa: totalPaisa,
    changePaisa: 0,
    creditPaisa: totalPaisa,
    vatRegistered: false,
    pricingHash: "0".repeat(64),
    pricingEngineVersion: "1",
  });
  await tx.insert(saleInvoices).values({
    invoiceNo,
    saleId: id,
    soldAt,
    branchId: world.branch.id,
    terminalId: world.terminal.id,
  });
  return { id, soldAt, invoiceNo };
}

/** One credit sale end to end at the ledger level: check under the lock, then post. */
async function creditSale(
  world: Scene,
  amountPaisa: number,
  options: { overrideApproved?: boolean; pauseMs?: number } = {},
) {
  return db.transaction(async (tx) => {
    await ledgerService.assertCanBuy(tx, {
      customerId: world.customerId,
      amountPaisa,
      businessDate: today(),
      overrideApproved: options.overrideApproved ?? false,
    });
    if (options.pauseMs) await tx.execute(sql`select pg_sleep(${options.pauseMs / 1000})`);
    const sale = await insertCreditSale(tx, world, amountPaisa);
    return ledgerService.postDebit(tx, {
      customerId: world.customerId,
      branchId: world.branch.id,
      source: "sale",
      itemId: sale.id,
      sale,
      reference: sale.invoiceNo,
      businessDate: today(),
      amountPaisa,
      ledgerType: "sale",
      refType: "sale",
      refId: sale.id,
      createdBy: world.cashier.id,
    });
  });
}

async function ruleOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return null;
  } catch (error) {
    if (error instanceof AppError) return (error.details as { rule?: string }).rule;
    throw error;
  }
}

/** Invariant 2 (docs/03 §3): the cached balance = the last ledger balance = Σ open amounts. */
async function expectBalanced(customerId: string) {
  const [account] = await db
    .select()
    .from(creditAccounts)
    .where(eq(creditAccounts.customerId, customerId));
  const [last] = await db
    .select({ balance: customerLedger.balanceAfterPaisa })
    .from(customerLedger)
    .where(eq(customerLedger.customerId, customerId))
    .orderBy(sql`${customerLedger.createdAt} desc, ${customerLedger.id} desc`)
    .limit(1);
  const [open] = await db
    .select({
      sum: sql<string>`coalesce(sum(${creditInvoices.amountPaisa} - ${creditInvoices.paidPaisa} - ${creditInvoices.creditedPaisa}), 0)::text`,
    })
    .from(creditInvoices)
    .where(and(eq(creditInvoices.customerId, customerId), eq(creditInvoices.status, "open")));
  expect(last?.balance ?? 0).toBe(account?.balancePaisa);
  expect(Number(open?.sum)).toBe(account?.balancePaisa);
}

describe("credit accounts (CRD-01, CRD-02)", () => {
  it("opens an account, keeps the limit to credit.limit.update, and logs every change", async () => {
    const world = await scene();
    const refused = await request(app)
      .post(URL)
      .set(world.manager.headers)
      .send({ customerId: world.customerId, limitPaisa: 500_000, reason: "Regular" });
    expect(refused.status).toBe(403);
    const opened = await request(app).post(URL).set(world.manager.headers).send({
      customerId: world.customerId,
      limitPaisa: 0,
      termsDays: 15,
      graceDays: 3,
      reason: "New",
    });
    expect(opened.status).toBe(201);
    expect(opened.body.data).toMatchObject({
      customer: { id: world.customerId, name: "Karim Traders" },
      status: "active",
      limitPaisa: 0,
      termsDays: 15,
      graceDays: 3,
      balancePaisa: 0,
      availablePaisa: 0,
      overdueSince: null,
      overdueBlocked: false,
    });
    const twice = await request(app)
      .post(URL)
      .set(world.manager.headers)
      .send({ customerId: world.customerId, limitPaisa: 0, termsDays: 30, reason: "Again" });
    expect(twice.body.error.details.rule).toBe("CREDIT_ACCOUNT_EXISTS");

    expect(
      (
        await request(app)
          .post(`${URL}/${world.customerId}/limit`)
          .set(world.manager.headers)
          .send({ limitPaisa: 1, reason: "x" })
      ).status,
    ).toBe(403);
    const raised = await request(app)
      .post(`${URL}/${world.customerId}/limit`)
      .set(world.owner.headers)
      .send({ limitPaisa: 1_000_000, reason: "Pays on time" });
    expect(raised.body.data).toMatchObject({ limitPaisa: 1_000_000, availablePaisa: 1_000_000 });
    const history = await request(app)
      .get(`${URL}/${world.customerId}/limit-changes`)
      .set(world.manager.headers);
    expect(
      history.body.data.map(
        (c: { oldLimitPaisa: number | null; newLimitPaisa: number; reason: string }) => [
          c.oldLimitPaisa,
          c.newLimitPaisa,
          c.reason,
        ],
      ),
    ).toEqual([
      [0, 1_000_000, "Pays on time"],
      [null, 0, "New"],
    ]);
    const terms = await request(app)
      .patch(`${URL}/${world.customerId}`)
      .set(world.manager.headers)
      .send({ termsDays: 7 });
    expect(terms.body.data.termsDays).toBe(7);
    const actions = (
      await db
        .select({ action: auditLog.action })
        .from(auditLog)
        .where(eq(auditLog.entityId, world.customerId))
    ).map((row) => row.action);
    expect(actions).toEqual([
      "credit_account.opened",
      "credit_account.limit_changed",
      "credit_account.updated",
    ]);
    const listed = await request(app)
      .get(`${URL}?q=Karim&status=active`)
      .set(world.manager.headers);
    expect(listed.body.data.map((a: { customer: { id: string } }) => a.customer.id)).toContain(
      world.customerId,
    );
  });
});

describe("credit check at sale (CRD-03, CRD-04)", () => {
  it("refuses over the limit and with an overdue bill, and lets an approval pass up to the ceiling", async () => {
    const world = await scene();
    await openAccount(world, 100_000, { termsDays: 30, graceDays: 5 });
    // Within the limit.
    await creditSale(world, 60_000);
    const over = await ruleOf(creditSale(world, 50_000));
    expect(over).toBe("CREDIT_LIMIT");
    // The default ceiling is 10 %: up to ৳1,100 with an approval.
    await creditSale(world, 50_000, { overrideApproved: true });
    expect(await ruleOf(creditSale(world, 1, { overrideApproved: true }))).toBe(
      "CREDIT_OVERRIDE_CEILING",
    );

    const check = await request(app)
      .post(`${URL}/${world.customerId}/check`)
      .set(world.cashier.headers)
      .send({ amountPaisa: 100 });
    expect(check.body.data).toMatchObject({
      allowed: false,
      problems: ["CREDIT_LIMIT"],
      overridable: false,
      balancePaisa: 110_000,
      availablePaisa: 0,
      overrideCeilingPaisa: 110_000,
    });
    await expectBalanced(world.customerId);
  });

  it("blocks new credit once a bill is overdue beyond the grace days", async () => {
    const world = await scene();
    await openAccount(world, 1_000_000, { graceDays: 3 });
    // An old khata debt that fell due 10 days ago.
    const opening = await request(app)
      .post(`${URL}/${world.customerId}/opening-balances`)
      .set(world.manager.headers)
      .send({
        id: newId(),
        amountPaisa: 20_000,
        dueDate: addBusinessDays(today(), -10),
        reference: "Khata p. 7",
        reason: "Brought over from the paper book",
      });
    expect(opening.status).toBe(201);
    expect(opening.body.data).toMatchObject({
      balancePaisa: 20_000,
      overdueSince: addBusinessDays(today(), -10),
      overdueBlocked: true,
    });
    expect(await ruleOf(creditSale(world, 1000))).toBe("CREDIT_OVERDUE");
    await creditSale(world, 1000, { overrideApproved: true });

    // On hold: nothing passes, not even with an approval.
    await request(app)
      .post(`${URL}/${world.customerId}/status`)
      .set(world.manager.headers)
      .send({ status: "hold", reason: "Cheque bounced" })
      .expect(200);
    expect(await ruleOf(creditSale(world, 1000, { overrideApproved: true }))).toBe(
      "CREDIT_ACCOUNT_INACTIVE",
    );
    const check = await request(app)
      .post(`${URL}/${world.customerId}/check`)
      .set(world.cashier.headers)
      .send({ amountPaisa: 1000 });
    expect(check.body.data).toMatchObject({
      allowed: false,
      problems: ["CREDIT_ACCOUNT_INACTIVE", "CREDIT_OVERDUE"],
      overridable: false,
      status: "hold",
    });
    // A customer without an account.
    const stranger = newId();
    await db
      .insert(customers)
      .values({ id: stranger, code: `C${stranger.slice(-7).toUpperCase()}`, name: "Walk-in" });
    expect(
      await ruleOf(
        db.transaction((tx) =>
          ledgerService.assertCanBuy(tx, {
            customerId: stranger,
            amountPaisa: 100,
            businessDate: today(),
            overrideApproved: true,
          }),
        ),
      ),
    ).toBe("CREDIT_ACCOUNT_INACTIVE");
  });

  it("never lets two counters spend the same limit at once", async () => {
    const world = await scene();
    await openAccount(world, 100_000);
    // Each sale fits on its own; together they do not. The first holds the account lock while it
    // pauses, so the second sees the first's balance.
    const results = await Promise.allSettled([
      creditSale(world, 70_000, { pauseMs: 300 }),
      creditSale(world, 70_000, { pauseMs: 300 }),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0]?.reason as AppError).details).toMatchObject({
      rule: "CREDIT_LIMIT",
      balancePaisa: 70_000,
    });
    const [account] = await db
      .select()
      .from(creditAccounts)
      .where(eq(creditAccounts.customerId, world.customerId));
    expect(account?.balancePaisa).toBe(70_000);
    await expectBalanced(world.customerId);
  });
});

describe("customer ledger and open items (CRD-05)", () => {
  it("adds and settles open items oldest first, with a running balance", async () => {
    const world = await scene();
    await openAccount(world, 2_000_000, { termsDays: 30 });
    const oldDebt = newId();
    await request(app)
      .post(`${URL}/${world.customerId}/opening-balances`)
      .set(world.manager.headers)
      .send({
        id: oldDebt,
        amountPaisa: 30_000,
        dueDate: today(),
        reference: "Khata p. 2",
        reason: "Paper book",
      })
      .expect(201);
    const sale = await creditSale(world, 50_000);
    expect(sale.dueDate).toBe(addBusinessDays(today(), 30));
    const debit = newId();
    await request(app)
      .post(`${URL}/${world.customerId}/adjustments`)
      .set(world.manager.headers)
      .send({
        id: debit,
        direction: "debit",
        amountPaisa: 5000,
        dueDate: today(),
        reference: "Delivery",
        reason: "Delivery charge not billed",
      })
      .expect(201);

    // Lowering the balance by hand is for the owner (credit.write_off).
    const credit = {
      id: newId(),
      direction: "credit",
      amountPaisa: 40_000,
      reference: "Settlement",
      reason: "Agreed discount on old debt",
    };
    expect(
      (
        await request(app)
          .post(`${URL}/${world.customerId}/adjustments`)
          .set(world.manager.headers)
          .send(credit)
      ).status,
    ).toBe(403);
    const settled = await request(app)
      .post(`${URL}/${world.customerId}/adjustments`)
      .set(world.owner.headers)
      .send(credit);
    expect(settled.status).toBe(201);
    expect(settled.body.data.balancePaisa).toBe(45_000);
    expect(
      (
        await request(app)
          .post(`${URL}/${world.customerId}/adjustments`)
          .set(world.owner.headers)
          .send(credit)
      ).status,
    ).toBe(200);
    const tooMuch = await request(app)
      .post(`${URL}/${world.customerId}/adjustments`)
      .set(world.owner.headers)
      .send({ ...credit, id: newId(), amountPaisa: 45_001 });
    expect(tooMuch.body.error.details.rule).toBe("CREDIT_EXCEEDS_BALANCE");

    // FIFO: the old debt (due first) is settled, then 10,000 of the next due item (the delivery).
    const items = await request(app)
      .get(`${URL}/${world.customerId}/items?status=all`)
      .set(world.manager.headers);
    const byId = new Map(items.body.data.map((i: { id: string }) => [i.id, i]));
    expect(byId.get(oldDebt)).toMatchObject({
      source: "opening",
      status: "paid",
      creditedPaisa: 30_000,
      outstandingPaisa: 0,
    });
    expect(byId.get(debit)).toMatchObject({
      source: "adjustment",
      status: "paid",
      creditedPaisa: 5000,
    });
    const open = await request(app)
      .get(`${URL}/${world.customerId}/items`)
      .set(world.manager.headers);
    expect(open.body.data).toMatchObject([
      {
        source: "sale",
        amountPaisa: 50_000,
        creditedPaisa: 5000,
        outstandingPaisa: 45_000,
        daysOverdue: 0,
      },
    ]);

    const page = await request(app)
      .get(`${URL}/${world.customerId}/ledger`)
      .set(world.manager.headers);
    expect(page.body.data.openingBalancePaisa).toBe(0);
    expect(page.body.data.closingBalancePaisa).toBe(45_000);
    expect(
      page.body.data.entries.map(
        (e: {
          type: string;
          debitPaisa: number;
          creditPaisa: number;
          balanceAfterPaisa: number;
        }) => [e.type, e.debitPaisa, e.creditPaisa, e.balanceAfterPaisa],
      ),
    ).toEqual([
      ["opening", 30_000, 0, 30_000],
      ["sale", 50_000, 0, 80_000],
      ["adjustment", 5000, 0, 85_000],
      ["adjustment", 0, 40_000, 45_000],
    ]);
    const later = await request(app)
      .get(`${URL}/${world.customerId}/ledger?from=${addBusinessDays(today(), 1)}`)
      .set(world.manager.headers);
    expect(later.body.data).toMatchObject({
      openingBalancePaisa: 45_000,
      closingBalancePaisa: 45_000,
      entries: [],
    });
    await expectBalanced(world.customerId);
    await expect(
      db.delete(customerLedger).where(eq(customerLedger.customerId, world.customerId)),
    ).rejects.toThrow();
  });

  it("applies a return to its own sale first, and refreshes the overdue date nightly", async () => {
    const world = await scene();
    await openAccount(world, 1_000_000, { graceDays: 5 });
    await request(app)
      .post(`${URL}/${world.customerId}/opening-balances`)
      .set(world.manager.headers)
      .send({
        id: newId(),
        amountPaisa: 10_000,
        dueDate: addBusinessDays(today(), -1),
        reference: "Old",
        reason: "Paper book",
      })
      .expect(201);
    const sale = await creditSale(world, 20_000);
    const [item] = await db
      .select()
      .from(creditInvoices)
      .where(
        and(eq(creditInvoices.customerId, world.customerId), eq(creditInvoices.source, "sale")),
      );
    expect(sale.balanceAfterPaisa).toBe(30_000);
    const result = await db.transaction((tx) =>
      ledgerService.postCredit(tx, {
        customerId: world.customerId,
        branchId: world.branch.id,
        amountPaisa: 25_000,
        businessDate: today(),
        ledgerType: "return",
        refType: "sale_return",
        refId: newId(),
        apply: { kind: "item_first", itemId: item?.id ?? "" },
        createdBy: world.cashier.id,
      }),
    );
    expect(result.allocations).toEqual([
      { itemId: item?.id, amountPaisa: 20_000 },
      { itemId: expect.any(String), amountPaisa: 5000 },
    ]);
    // Clear the cached date by hand to see the refresh put it back.
    await db
      .update(creditAccounts)
      .set({ overdueSince: null })
      .where(eq(creditAccounts.customerId, world.customerId));
    expect(await ledgerService.refreshAllOverdue()).toBeGreaterThanOrEqual(1);
    const [account] = await db
      .select()
      .from(creditAccounts)
      .where(eq(creditAccounts.customerId, world.customerId));
    expect(account?.overdueSince).toBe(addBusinessDays(today(), -1));
    await expectBalanced(world.customerId);
  });
});

describe("account types, scope and held bills (CRD-13, CRD-14, CRD-15)", () => {
  it("limits where and how much an account buys, and counts bills put aside against the limit", async () => {
    const world = await scene();
    const elsewhere = await buildBranch(db);
    const opened = await openAccount(world, 20_000, {
      accountType: "staff",
      allowedBranchIds: [world.branch.id],
      allowedChannels: ["pos"],
      maxPerSalePaisa: 5000,
    });
    expect(opened).toMatchObject({
      accountType: "staff",
      allowedBranchIds: [world.branch.id],
      allowedChannels: ["pos"],
      maxPerSalePaisa: 5000,
      heldPaisa: 0,
      availablePaisa: 20_000,
    });
    const check = (headers: Record<string, string>, amountPaisa: number, channel = "pos") =>
      request(app)
        .post(`${URL}/${world.customerId}/check`)
        .set(headers)
        .send({ amountPaisa, channel });

    expect((await check(world.cashier.headers, 4000)).body.data).toMatchObject({
      allowed: true,
      problems: [],
    });
    // Above the per-bill maximum: refused, and no manager can lift it.
    expect((await check(world.cashier.headers, 6000)).body.data).toMatchObject({
      allowed: false,
      problems: ["CREDIT_OVER_SALE_MAX"],
      overridable: false,
    });
    const away = await actor({ roles: ["manager"], branchIds: [elsewhere.id] }, elsewhere.id);
    expect((await check(away.headers, 1000)).body.data.problems).toEqual([
      "CREDIT_BRANCH_NOT_ALLOWED",
    ]);
    expect((await check(world.cashier.headers, 1000, "online")).body.data.problems).toEqual([
      "CREDIT_CHANNEL_NOT_ALLOWED",
    ]);

    // A bill put aside at another counter holds ৳170 of the ৳200 limit.
    await db.insert(heldCarts).values({
      id: newId(),
      branchId: world.branch.id,
      terminalId: world.terminal.id,
      cashierId: world.manager.id,
      label: "Waiting for change",
      lineCount: 1,
      cart: {
        customerId: world.customerId,
        lines: [],
        charges: [],
        couponCodes: [],
        billDiscount: null,
        declinedRewardPromotionIds: [],
        buyer: null,
        payments: [{ method: "credit", amountPaisa: 17_000 }],
      } as never,
    });
    const held = await check(world.cashier.headers, 4000);
    expect(held.body.data).toMatchObject({
      allowed: false,
      problems: ["CREDIT_LIMIT"],
      availablePaisa: 3000,
    });
    const account = await request(app).get(`${URL}/${world.customerId}`).set(world.owner.headers);
    expect(account.body.data).toMatchObject({ heldPaisa: 17_000, availablePaisa: 3000 });

    // Scope changes are audited like the terms.
    const changed = await request(app)
      .patch(`${URL}/${world.customerId}`)
      .set(world.owner.headers)
      .send({ allowedBranchIds: [], allowedChannels: ["pos", "online"], maxPerSalePaisa: null });
    expect(changed.status).toBe(200);
    expect(changed.body.data).toMatchObject({ allowedBranchIds: [], maxPerSalePaisa: null });
    const [row] = await db
      .select()
      .from(creditAccounts)
      .where(eq(creditAccounts.customerId, world.customerId));
    expect(row?.allowedChannels).toEqual(["pos", "online"]);
  });
});

describe("credit SMS and monthly statements (CRD-16, CRD-17)", () => {
  const messagesTo = (phone: string) => devOutbox().filter((sent) => sent.to === phone);

  it("tells the customer every credit sale and payment once, with the new balance", async () => {
    const world = await scene();
    const phone = uniquePhone();
    await db.update(customers).set(sealPhone(phone)).where(eq(customers.id, world.customerId));
    await openAccount(world, 1_000_000);
    await creditSale(world, 12_000);
    await sendActivitySms();
    const sale = messagesTo(phone);
    expect(sale).toHaveLength(1);
    expect(sale[0]?.template).toBe("credit_sale");
    expect(sale[0]?.text).toContain("Tk 120.00");
    expect(sale[0]?.text).toContain("Balance now Tk 120.00");
    // A second run (or a second worker) sends nothing again.
    await sendActivitySms();
    expect(messagesTo(phone)).toHaveLength(1);

    const shift = await request(app)
      .post("/api/v1/shifts")
      .set(world.cashier.headers)
      .send({ id: newId(), terminalId: world.terminal.id, openingFloatPaisa: 0 });
    expect(shift.status).toBe(201);
    const paid = await request(app)
      .post("/api/v1/customer-payments")
      .set(world.cashier.headers)
      .send({ id: newId(), customerId: world.customerId, method: "cash", amountPaisa: 5_000 });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    await sendActivitySms();
    const all = messagesTo(phone);
    expect(all).toHaveLength(2);
    expect(all[1]?.template).toBe("credit_payment");
    expect(all[1]?.text).toContain(paid.body.data.number as string);
    expect(all[1]?.text).toContain("Balance now Tk 70.00");

    // Switched off: nothing is sent.
    await request(app)
      .put("/api/v1/settings/credit.activitySms")
      .set(world.owner.headers)
      .send({ value: false })
      .expect(200);
    try {
      await creditSale(world, 1_000);
      expect(await sendActivitySms()).toEqual({ sent: 0, failed: 0, skipped: 0 });
      expect(messagesTo(phone)).toHaveLength(2);
    } finally {
      await request(app)
        .put("/api/v1/settings/credit.activitySms")
        .set(world.owner.headers)
        .send({ value: true })
        .expect(200);
    }
  });

  it("sends last month's figures with a link that opens the statement, once", async () => {
    const world = await scene();
    const phone = uniquePhone();
    await db.update(customers).set(sealPhone(phone)).where(eq(customers.id, world.customerId));
    await openAccount(world, 1_000_000);
    await creditSale(world, 30_000);
    // Run "on the 1st of next month": this month is the statement month.
    const thisMonth = today().slice(0, 7);
    const [year, month] = thisMonth.split("-").map(Number) as [number, number];
    const firstOfNext =
      month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, "0")}-01`;
    expect(previousMonth(firstOfNext).label).toBe(thisMonth);

    const first = await sendMonthlyStatements(firstOfNext);
    expect(first.month).toBe(thisMonth);
    const sent = messagesTo(phone).filter((message) => message.template === "credit_statement");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain("purchases Tk 300.00");
    expect(sent[0]?.text).toContain("balance Tk 300.00");
    const token = sent[0]?.text.match(/\/st\/([A-Za-z0-9_-]{43})/)?.[1];
    expect(token).toBeDefined();

    const opened = await request(app).get(`/api/v1/public/statements/${token}`);
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    expect(opened.body.data).toMatchObject({
      customer: { id: world.customerId },
      from: `${thisMonth}-01`,
      debitsPaisa: 30_000,
      closingBalancePaisa: 30_000,
    });
    // Staff names stay inside the shop.
    expect(
      opened.body.data.entries.every((entry: { createdBy: unknown }) => entry.createdBy === null),
    ).toBe(true);
    const pdf = await request(app).get(`/api/v1/public/statements/${token}/pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers["content-type"]).toBe("application/pdf");
    expect((await request(app).get(`/api/v1/public/statements/${"x".repeat(43)}`)).status).toBe(
      404,
    );
    expect((await request(app).get("/api/v1/public/statements/short")).status).toBe(404);

    // A second run sends nothing more to this customer.
    await sendMonthlyStatements(firstOfNext);
    expect(
      messagesTo(phone).filter((message) => message.template === "credit_statement"),
    ).toHaveLength(1);
  });
});
