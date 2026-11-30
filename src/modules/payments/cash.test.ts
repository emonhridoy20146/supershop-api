import { businessDateOf, priceCart, type PosCatalogDto } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { accounts, journalEntries, journalLines } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildProduct, buildTerminal, uniqueBranchCode } from "../../test/builders";
import { actor, openStock } from "../inventory/doc-test-helpers";
import { app, scene, type Headers } from "../purchasing/test-support";

const today = businessDateOf(new Date());

async function newBranch(headers: Headers) {
  const res = await request(app)
    .post("/api/v1/branches")
    .set(headers)
    .send({ id: newId(), code: uniqueBranchCode(), name: "Cash test branch" });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.id as string;
}

async function cashAccountsOf(headers: Headers, branchId: string) {
  const res = await request(app).get("/api/v1/cash-accounts").query({ branchId }).set(headers);
  expect(res.status).toBe(200);
  const rows: { id: string; type: string; branch: { id: string } | null; balancePaisa: number }[] =
    res.body.data;
  const own = (type: string) => {
    const row = rows.find(
      (candidate) => candidate.type === type && candidate.branch?.id === branchId,
    );
    if (!row) throw new Error(`no ${type}`);
    return row;
  };
  return { rows, till: own("till"), safe: own("safe") };
}

async function journalOf(sourceType: string, sourceId: string) {
  const [entry] = await db
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.sourceType, sourceType), eq(journalEntries.sourceId, sourceId)));
  if (!entry) return null;
  return db
    .select({
      code: accounts.code,
      debit: journalLines.debitPaisa,
      credit: journalLines.creditPaisa,
    })
    .from(journalLines)
    .innerJoin(accounts, eq(accounts.id, journalLines.accountId))
    .where(eq(journalLines.journalEntryId, entry.id));
}

describe("cash accounts and transfers (PAY-03, PAY-04)", () => {
  it("adds a bank account on its own sub-ledger, deposits from the safe, and shows the position", async () => {
    const { owner } = await scene();
    const branchId = await newBranch(owner.headers);
    const headers = { ...owner.headers, "x-branch-id": branchId };
    const { safe } = await cashAccountsOf(headers, branchId);

    const bankId = newId();
    const created = await request(app).post("/api/v1/cash-accounts").set(headers).send({
      id: bankId,
      type: "bank",
      name: "Sonali current",
      branchId,
      bankName: "Sonali Bank",
      accountNo: "0123456789",
      openingBalancePaisa: 500_000,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({ type: "bank", balancePaisa: 500_000 });
    expect(created.body.data.ledgerAccount.code).toMatch(/^1120\d\d$/);
    const duplicate = await request(app)
      .post("/api/v1/cash-accounts")
      .set(headers)
      .send({ id: newId(), type: "bank", name: "sonali current", branchId, bankName: "Sonali" });
    expect(duplicate.status).toBe(409);

    // An empty safe cannot deposit; the till never transfers.
    const deposit = (amountPaisa: number, fromAccountId = safe.id) =>
      request(app)
        .post("/api/v1/cash-transfers")
        .set(headers)
        .send({
          id: newId(),
          fromAccountId,
          toAccountId: bankId,
          amountPaisa,
          reference: "SLIP-11",
        });
    expect((await deposit(1_000)).body.error.details.rule).toBe("CASH_INSUFFICIENT");
    const { till } = await cashAccountsOf(headers, branchId);
    expect((await deposit(1_000, till.id)).body.error.details.rule).toBe(
      "TRANSFER_ACCOUNT_INVALID",
    );

    // Bank → safe (cash withdrawn), then part of it deposited back.
    const withdrawal = await request(app)
      .post("/api/v1/cash-transfers")
      .set(headers)
      .send({ id: newId(), fromAccountId: bankId, toAccountId: safe.id, amountPaisa: 200_000 });
    expect(withdrawal.status, JSON.stringify(withdrawal.body)).toBe(201);
    expect(withdrawal.body.data).toMatchObject({ isDeposit: false });
    const deposited = await deposit(150_000);
    expect(deposited.status).toBe(201);
    expect(deposited.body.data).toMatchObject({ isDeposit: true, amountPaisa: 150_000 });
    expect(deposited.body.data.number).toMatch(/CT/);
    const journal = await journalOf("cash_transfer", deposited.body.data.id);
    expect(journal?.map((line) => [line.debit, line.credit]).sort()).toEqual([
      [0, 150_000],
      [150_000, 0],
    ]);

    const deposits = await request(app)
      .get("/api/v1/cash-transfers")
      .query({ branchId, kind: "deposit" })
      .set(headers);
    expect(deposits.body.data.map((row: { id: string }) => row.id)).toEqual([
      deposited.body.data.id,
    ]);

    const position = await request(app)
      .get("/api/v1/cash-position")
      .query({ branchId, date: today })
      .set(headers);
    expect(position.status).toBe(200);
    const data = position.body.data;
    const row = (id: string) =>
      data.rows.find((candidate: { account: { id: string } }) => candidate.account.id === id);
    expect(row(bankId)).toMatchObject({
      openingPaisa: 0,
      inPaisa: 650_000,
      outPaisa: 200_000,
      closingPaisa: 450_000,
    });
    expect(row(safe.id)).toMatchObject({ closingPaisa: 50_000 });
    expect(data.byType).toMatchObject({ bank: 450_000, safe: 50_000 });
    expect(data.depositsPaisa).toBe(150_000);

    // A safe holding cash stays; an account with money in it is not switched off.
    expect(
      (
        await request(app)
          .patch(`/api/v1/cash-accounts/${safe.id}`)
          .set(headers)
          .send({ isActive: false })
      ).status,
    ).toBe(422);
    const off = await request(app)
      .patch(`/api/v1/cash-accounts/${bankId}`)
      .set(headers)
      .send({ isActive: false });
    expect(off.body.error.details.rule).toBe("PAYMENT_ACCOUNT_INVALID");
    const renamed = await request(app)
      .patch(`/api/v1/cash-accounts/${bankId}`)
      .set(headers)
      .send({ name: "Sonali CD" });
    expect(renamed.body.data.name).toBe("Sonali CD");
  });

  it("keeps branch staff to their branch's accounts", async () => {
    const { owner, branch } = await scene();
    const other = await newBranch(owner.headers);
    const keeper = await actor({ roles: ["accountant"], branchIds: [branch.id] }, branch.id);
    const { safe } = await cashAccountsOf(owner.headers, other);
    expect(
      (await request(app).get(`/api/v1/cash-accounts/${safe.id}`).set(keeper.headers)).status,
    ).toBe(404);
    const companyWide = await request(app)
      .post("/api/v1/cash-accounts")
      .set(keeper.headers)
      .send({ id: newId(), type: "mfs", name: "bKash merchant", branchId: null });
    expect(companyWide.status).toBe(403);
  });
});

describe("MFS verification (PAY-05)", () => {
  it("lists unverified wallet takings and moves verified ones into the wallet", async () => {
    const { owner } = await scene();
    const branchId = await newBranch(owner.headers);
    const headers = { ...owner.headers, "x-branch-id": branchId };
    const terminal = await buildTerminal(db, { branchId });
    const cashier = await actor({ roles: ["cashier"], branchIds: [branchId] }, branchId);
    const shift = await request(app)
      .post("/api/v1/shifts")
      .set(cashier.headers)
      .send({ id: newId(), terminalId: terminal.id, openingFloatPaisa: 10_000 });
    expect(shift.status).toBe(201);
    const product = await buildProduct(db, { vatRateBp: 0, variant: { pricePaisa: 25_000 } });
    await openStock(app, headers, [
      { variantId: product.variant.id, qtyMilli: 10_000, unitCostPaisa: 20_000 },
    ]);
    const catalog: PosCatalogDto = (
      await request(app).get("/api/v1/pos/catalog").set(cashier.headers)
    ).body.data;
    for (const reference of ["TRXA0000001", "TRXA0000002"]) {
      const lines = [{ id: newId(), variantId: product.variant.id, qtyMilli: 1000 }];
      const payments = [{ method: "bkash" as const, amountPaisa: 25_000, reference }];
      const priced = priceCart(
        { branchId, channel: "pos", at: new Date().toISOString(), lines, payments },
        { items: catalog.items, promotions: catalog.promotions },
        catalog.rules,
      );
      const sold = await request(app)
        .post("/api/v1/sales")
        .set(cashier.headers)
        .send({ id: newId(), lines, payments, expectedTotalPaisa: priced.totals.totalPaisa });
      expect(sold.status, JSON.stringify(sold.body)).toBe(201);
    }

    const listed = await request(app).get("/api/v1/mfs-payments").query({ branchId }).set(headers);
    expect(listed.status).toBe(200);
    expect(listed.body.meta).toMatchObject({ total: 2, totalPaisa: 50_000 });
    const keys = listed.body.data.map((row: { key: string }) => row.key);
    const firstReference = listed.body.data[0].reference as string;

    const wallet = await request(app)
      .post("/api/v1/cash-accounts")
      .set(headers)
      .send({
        id: newId(),
        type: "mfs",
        name: "bKash merchant",
        branchId,
        accountNo: "01711000000",
      });
    expect(wallet.status).toBe(201);
    const { safe } = await cashAccountsOf(headers, branchId);
    const wrong = await request(app)
      .post("/api/v1/mfs-payments/verify")
      .set(headers)
      .send({ cashAccountId: safe.id, keys });
    expect(wrong.body.error.details.rule).toBe("PAYMENT_ACCOUNT_INVALID");
    expect(
      (
        await request(app)
          .post("/api/v1/mfs-payments/verify")
          .set(headers)
          .send({ cashAccountId: wallet.body.data.id, keys: ["sale:nope"] })
      ).status,
    ).toBe(400);

    const before = (
      await request(app).get("/api/v1/cash-position").query({ branchId }).set(headers)
    ).body.data;
    expect(before.unverifiedMfs).toEqual({ count: 2, amountPaisa: 50_000 });
    const verified = await request(app)
      .post("/api/v1/mfs-payments/verify")
      .set(headers)
      .send({ cashAccountId: wallet.body.data.id, keys: [keys[0]] });
    expect(verified.status, JSON.stringify(verified.body)).toBe(200);
    expect(verified.body.data).toEqual({ verified: 1, amountPaisa: 25_000 });
    const again = await request(app)
      .post("/api/v1/mfs-payments/verify")
      .set(headers)
      .send({ cashAccountId: wallet.body.data.id, keys: [keys[0]] });
    expect(again.body.error.details.rule).toBe("MFS_VERIFY_INVALID");

    const walletNow = await request(app)
      .get(`/api/v1/cash-accounts/${wallet.body.data.id}`)
      .set(headers);
    expect(walletNow.body.data.balancePaisa).toBe(25_000);
    const open = await request(app).get("/api/v1/mfs-payments").query({ branchId }).set(headers);
    expect(open.body.meta.total).toBe(1);
    const done = await request(app)
      .get("/api/v1/mfs-payments")
      .query({ branchId, status: "verified" })
      .set(headers);
    expect(done.body.data[0]).toMatchObject({
      verifiedBy: { id: owner.user.id },
      reference: firstReference,
    });

    const cashierVerify = await request(app)
      .post("/api/v1/mfs-payments/verify")
      .set(cashier.headers)
      .send({ cashAccountId: wallet.body.data.id, keys: [keys[1]] });
    expect(cashierVerify.status).toBe(403);
  });
});
