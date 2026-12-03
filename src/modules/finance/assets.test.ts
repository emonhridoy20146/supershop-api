import { addMonths, businessDateOf, depreciationThrough } from "@supershop/shared";
import { sql } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { newId } from "../../lib/ids";
import { buildSupplier } from "../../test/builders";
import { app, scene, staff, supplierBalance, type Headers } from "../purchasing/test-support";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

/** Journal of a source by system key (or account code), debit − credit. */
async function journal(sourceType: string, sourceId: string) {
  const result = await db.execute<{ key: string; debit: string; credit: string }>(
    sql`select coalesce(a.system_key, a.code) as key, sum(l.debit_paisa)::text as debit, sum(l.credit_paisa)::text as credit
        from journal_entries e join journal_lines l on l.journal_entry_id = e.id join accounts a on a.id = l.account_id
        where e.source_type = ${sourceType} and e.source_id = ${sourceId}
        group by 1 order by 1`,
  );
  return Object.fromEntries(
    result.rows.map((row) => [row.key, Number(row.debit) - Number(row.credit)]),
  );
}

async function bank(headers: Headers, branchId: string) {
  const id = newId();
  const created = await post(headers, "/cash-accounts", {
    id,
    type: "bank",
    name: `Sonali ${id.slice(-4)}`,
    branchId,
    bankName: "Sonali Bank",
    accountNo: `01${id.slice(-8).replace(/\D/g, "1")}`,
    openingBalancePaisa: 5_000_000,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return { id, code: created.body.data.ledgerAccount.code as string };
}

describe("fixed assets and depreciation (FIN-02, FIN-14)", () => {
  it("buys, depreciates both books month by month, and disposes with a loss", async () => {
    const { owner, branch } = await scene();
    const headers = { ...owner.headers, "x-branch-id": branch.id };
    const dealer = await buildSupplier(db);
    const account = await bank(headers, branch.id);
    const thisMonth = businessDateOf(new Date()).slice(0, 7);
    const start = addMonths(`${thisMonth}-01`, -3).slice(0, 7);
    const nextMonth = addMonths(`${start}-01`, 1).slice(0, 7);

    // A van on credit: ৳12,000, ৳2,000 salvage, 36 months; tax book 20 % on a ৳10,000 cap.
    const vanId = newId();
    const van = await post(headers, "/fixed-assets", {
      id: vanId,
      code: "FA-VAN-1",
      name: "Delivery van",
      category: "Vehicles",
      branchId: branch.id,
      acquiredOn: `${start}-05`,
      costPaisa: 1_200_000,
      salvagePaisa: 200_000,
      method: "straight_line",
      lifeMonths: 36,
      taxMethod: "straight_line",
      taxRateBp: 2000,
      taxCostCapPaisa: 1_000_000,
      funding: { source: "supplier", supplierId: dealer.id },
    });
    expect(van.status, JSON.stringify(van.body)).toBe(201);
    expect(van.body.data).toMatchObject({
      assetAccount: { code: "1700" },
      accounting: { accumulatedPaisa: 0, bookValuePaisa: 1_200_000, lastPeriod: null },
      tax: { bookValuePaisa: 1_000_000 },
    });
    expect(await supplierBalance(dealer.id)).toBe(1_200_000);
    expect(await journal("fixed_asset", vanId)).toEqual({
      accounts_payable: -1_200_000,
      fixed_assets: 1_200_000,
    });
    const taken = await post(headers, "/fixed-assets", {
      id: newId(),
      code: "fa-van-1",
      name: "Second van",
      category: "Vehicles",
      branchId: branch.id,
      acquiredOn: `${start}-05`,
      costPaisa: 100,
      method: "straight_line",
      lifeMonths: 1,
      funding: { source: "capital" },
    });
    expect(taken.status).toBe(400);
    expect(taken.body.error.details).toEqual([
      { path: "code", message: "Another asset already uses this code" },
    ]);

    // A fridge paid from the bank: ৳1,000, 24 % a year on the reducing balance.
    const fridgeId = newId();
    const fridge = await post(headers, "/fixed-assets", {
      id: fridgeId,
      code: "FA-FRIDGE-1",
      name: "Display fridge",
      category: "Equipment",
      branchId: branch.id,
      acquiredOn: `${start}-20`,
      costPaisa: 100_000,
      method: "reducing_balance",
      lifeMonths: 120,
      rateBp: 2400,
      funding: { source: "cash", cashAccountId: account.id },
    });
    expect(fridge.status, JSON.stringify(fridge.body)).toBe(201);
    expect(await journal("fixed_asset", fridgeId)).toEqual({
      [account.code]: -100_000,
      fixed_assets: 100_000,
    });

    const vanBasis = {
      basisPaisa: 1_200_000,
      salvagePaisa: 200_000,
      method: "straight_line" as const,
      lifeMonths: 36,
      rateBp: null,
      startMonth: start,
    };
    const fridgeBasis = {
      basisPaisa: 100_000,
      salvagePaisa: 0,
      method: "reducing_balance" as const,
      lifeMonths: null,
      rateBp: 2400,
      startMonth: start,
    };
    const first = await post(headers, "/depreciation-runs", {
      id: newId(),
      book: "accounting",
      period: nextMonth,
    });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const firstTotal =
      depreciationThrough(vanBasis, nextMonth) + depreciationThrough(fridgeBasis, nextMonth);
    expect(first.body.data.totalPaisa).toBe(firstTotal);
    expect(first.body.data.lines).toHaveLength(2);
    expect(await journal("depreciation_run", first.body.data.id)).toEqual({
      accumulated_depreciation: -firstTotal,
      depreciation: firstTotal,
    });
    const again = await post(headers, "/depreciation-runs", {
      id: newId(),
      book: "accounting",
      period: nextMonth,
    });
    expect(again.body.error.details.rule).toBe("DEPRECIATION_PERIOD");
    const future = await post(headers, "/depreciation-runs", {
      id: newId(),
      book: "accounting",
      period: addMonths(`${thisMonth}-01`, 1).slice(0, 7),
    });
    expect(future.body.error.details.rule).toBe("DEPRECIATION_PERIOD");

    // Skipping a month catches up.
    const catchUp = await post(headers, "/depreciation-runs", {
      id: newId(),
      book: "accounting",
      period: thisMonth,
    });
    const vanDue = depreciationThrough(vanBasis, thisMonth);
    expect(catchUp.body.data.totalPaisa).toBe(
      vanDue + depreciationThrough(fridgeBasis, thisMonth) - firstTotal,
    );
    const tax = await post(headers, "/depreciation-runs", {
      id: newId(),
      book: "tax",
      period: thisMonth,
    });
    const taxDue = depreciationThrough(
      { ...vanBasis, basisPaisa: 1_000_000, salvagePaisa: 0, lifeMonths: null, rateBp: 2000 },
      thisMonth,
    );
    expect(tax.body.data).toMatchObject({ totalPaisa: taxDue, journalEntryId: null });
    expect(tax.body.data.lines).toHaveLength(1);
    const seen = await get(headers, `/fixed-assets/${vanId}`);
    expect(seen.body.data).toMatchObject({
      accounting: { accumulatedPaisa: vanDue, lastPeriod: thisMonth },
      tax: { accumulatedPaisa: taxDue, bookValuePaisa: 1_000_000 - taxDue },
    });

    // Sold for ৳10,000 into the bank: cost and depreciation leave, the rest is a loss.
    const sold = await post(headers, `/fixed-assets/${vanId}/dispose`, {
      status: "disposed",
      disposedOn: businessDateOf(new Date()),
      proceedsPaisa: 1_000_000,
      cashAccountId: account.id,
      reason: "Replaced by a bigger van",
    });
    expect(sold.status, JSON.stringify(sold.body)).toBe(200);
    expect(sold.body.data).toMatchObject({ status: "disposed", disposalProceedsPaisa: 1_000_000 });
    const loss = 1_200_000 - vanDue - 1_000_000;
    expect(await journal("fixed_asset_disposal", vanId)).toEqual({
      [account.code]: 1_000_000,
      accumulated_depreciation: vanDue,
      asset_disposal: loss,
      fixed_assets: -1_200_000,
    });
    const twice = await post(headers, `/fixed-assets/${vanId}/dispose`, {
      status: "written_off",
      disposedOn: businessDateOf(new Date()),
      reason: "Again",
    });
    expect(twice.body.error.details.rule).toBe("ASSET_NOT_ACTIVE");
    const listed = await get(headers, "/fixed-assets?status=active");
    expect(listed.body.data.map((row: { code: string }) => row.code)).toEqual(["FA-FRIDGE-1"]);

    const viewer = await staff(branch.id, ["account.view", "asset.view"]);
    expect((await get(viewer.headers, "/fixed-assets")).status).toBe(200);
    expect(
      (
        await post(viewer.headers, "/depreciation-runs", {
          id: newId(),
          book: "tax",
          period: thisMonth,
        })
      ).status,
    ).toBe(403);
  });
});

describe("loans (FIN-09)", () => {
  it("receives a loan, repays its instalments in order, and closes it", async () => {
    const { owner, branch } = await scene();
    const headers = { ...owner.headers, "x-branch-id": branch.id };
    const account = await bank(headers, branch.id);
    const id = newId();
    const created = await post(headers, "/loans", {
      id,
      code: "LN-2026-1",
      type: "bank_loan",
      lender: "Sonali Bank, Madhupur",
      branchId: branch.id,
      principalPaisa: 1_200_000,
      rateBp: 1200,
      startOn: businessDateOf(new Date()),
      termMonths: 3,
      repaymentMethod: "equal_principal",
      cashAccountId: account.id,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({
      repaymentMethod: "equal_principal",
      emiPaisa: null,
      outstandingPaisa: 1_200_000,
      liabilityAccount: { code: "2400" },
      nextDue: { installmentNo: 1, principalPaisa: 400_000, interestPaisa: 12_000 },
    });
    expect(
      created.body.data.schedule.map((row: { interestPaisa: number }) => row.interestPaisa),
    ).toEqual([12_000, 8000, 4000]);
    expect(await journal("loan", id)).toEqual({
      [account.code]: 1_200_000,
      loans_payable: -1_200_000,
    });

    const outOfOrder = await post(headers, `/loans/${id}/repayments`, {
      installmentNo: 2,
      cashAccountId: account.id,
    });
    expect(outOfOrder.body.error.details).toMatchObject({
      rule: "LOAN_INSTALMENT",
      nextInstallmentNo: 1,
    });
    const paid = await post(headers, `/loans/${id}/repayments`, {
      installmentNo: 1,
      cashAccountId: account.id,
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(paid.body.data).toMatchObject({
      outstandingPaisa: 800_000,
      nextDue: { installmentNo: 2 },
    });
    const firstId = await db.execute<{ id: string }>(
      sql`select id from loan_schedule where loan_id = ${id} and installment_no = 1`,
    );
    expect(await journal("loan_repayment", firstId.rows[0]?.id ?? "")).toEqual({
      [account.code]: -412_000,
      loan_interest: 12_000,
      loans_payable: 400_000,
    });
    for (const installmentNo of [2, 3]) {
      await post(headers, `/loans/${id}/repayments`, { installmentNo, cashAccountId: account.id });
    }
    const closed = await get(headers, `/loans/${id}`);
    expect(closed.body.data).toMatchObject({ isActive: false, outstandingPaisa: 0, nextDue: null });
    const done = await post(headers, `/loans/${id}/repayments`, {
      installmentNo: 3,
      cashAccountId: account.id,
    });
    expect(done.body.error.details.rule).toBe("LOAN_INSTALMENT");
    expect((await get(headers, "/loans?status=closed")).body.meta.total).toBe(1);

    // A business-wide loan is repaid from a business-wide bank account.
    const headOffice = newId();
    await post(headers, "/cash-accounts", {
      id: headOffice,
      type: "bank",
      name: "Head office current",
      branchId: null,
      bankName: "Sonali Bank",
      accountNo: "9876543210",
      openingBalancePaisa: 1_000_000,
    }).expect(201);
    const company = newId();
    await post(headers, "/loans", {
      id: company,
      code: "LN-CO-1",
      type: "owner_loan",
      lender: "Owner",
      principalPaisa: 200_000,
      rateBp: 0,
      startOn: businessDateOf(new Date()),
      termMonths: 2,
      cashAccountId: headOffice,
    }).expect(201);
    const paidCompany = await request(app)
      .post(`/api/v1/loans/${company}/repayments`)
      .set(owner.headers)
      .send({ installmentNo: 1, cashAccountId: headOffice });
    expect(paidCompany.status, JSON.stringify(paidCompany.body)).toBe(200);
    expect(paidCompany.body.data.outstandingPaisa).toBe(100_000);
    // Only the business-wide loan is still running.
    expect(
      (await get(headers, "/loans")).body.data.map((loan: { code: string }) => loan.code),
    ).toEqual(["LN-CO-1"]);
  });

  it("repays by the same payment every month by default (EMI, D-159 Q-FIN1)", async () => {
    const { owner, branch } = await scene();
    const headers = { ...owner.headers, "x-branch-id": branch.id };
    const account = await bank(headers, branch.id);
    const emi = await post(headers, "/loans", {
      id: newId(),
      code: "LN-EMI-1",
      type: "bank_loan",
      lender: "Sonali Bank, Madhupur",
      branchId: branch.id,
      principalPaisa: 1_200_000,
      rateBp: 1200,
      startOn: businessDateOf(new Date()),
      termMonths: 3,
      cashAccountId: account.id,
    });
    expect(emi.status, JSON.stringify(emi.body)).toBe(201);
    expect(emi.body.data).toMatchObject({ repaymentMethod: "emi", emiPaisa: 408_027 });
    const rows = emi.body.data.schedule as { principalPaisa: number; interestPaisa: number }[];
    expect(rows.slice(0, 2).map((row) => row.principalPaisa + row.interestPaisa)).toEqual([
      408_027, 408_027,
    ]);
    expect(rows.reduce((sum, row) => sum + row.principalPaisa, 0)).toBe(1_200_000);
  });
});
