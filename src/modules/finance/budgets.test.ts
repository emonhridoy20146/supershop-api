import { businessDateOf, fiscalYearOf } from "@supershop/shared";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { newId } from "../../lib/ids";
import { uniqueBranchCode } from "../../test/builders";
import { app, scene, staff, type Headers } from "../purchasing/test-support";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

/** A branch with ৳10,000 in its safe and the expense categories. */
async function world() {
  const { owner } = await scene();
  const made = await post(owner.headers, "/branches", {
    id: newId(),
    code: uniqueBranchCode(),
    name: "Finance branch",
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const branch = made.body.data as { id: string };
  const headers = { ...owner.headers, "x-branch-id": branch.id };
  const cash = await get(headers, `/cash-accounts?branchId=${branch.id}`);
  const safe = cash.body.data.find(
    (row: { type: string; branch: { id: string } | null }) =>
      row.type === "safe" && row.branch?.id === branch.id,
  ).id as string;
  const capital = await post(headers, "/owner-transactions", {
    id: newId(),
    type: "capital",
    cashAccountId: safe,
    amountPaisa: 1_000_000,
    note: "Float",
  });
  expect(capital.status, JSON.stringify(capital.body)).toBe(201);
  const categories = await get(headers, "/expense-categories");
  const category = categories.body.data[0] as { id: string; account: { id: string; code: string } };
  return { owner, branch, headers, safe, category };
}

describe("cost centres, budgets and consolidation (FIN-04, 05, 06)", () => {
  it("charges departments, compares with budget, and consolidates the branches", async () => {
    const { branch, headers, safe, category } = await world();
    const ops = newId();
    const created = await post(headers, "/cost-centres", {
      id: ops,
      code: "ops",
      name: "Operations",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({ code: "OPS", branch: null, isActive: true });
    const sales = newId();
    await post(headers, "/cost-centres", {
      id: sales,
      code: "SALES",
      name: "Sales floor",
      branchId: branch.id,
    }).expect(201);
    expect(
      (await post(headers, "/cost-centres", { id: newId(), code: "OPS", name: "Again" })).status,
    ).toBe(400);
    const clerk = await staff(branch.id, ["account.view"]);
    expect(
      (await post(clerk.headers, "/cost-centres", { id: newId(), code: "X1", name: "X" })).status,
    ).toBe(403);

    // ৳1,000 to operations, ৳500 to the sales floor, ৳200 to nobody.
    const expense = (amountPaisa: number, costCentreId?: string) =>
      post(headers, "/expenses", {
        id: newId(),
        categoryId: category.id,
        amountPaisa,
        cashAccountId: safe,
        ...(costCentreId ? { costCentreId } : {}),
      });
    const first = await expense(100_000, ops);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.data.costCentre).toMatchObject({ id: ops, code: "OPS" });
    await expense(50_000, sales).expect(201);
    await expense(20_000).expect(201);

    const today = businessDateOf(new Date());
    const pnl = await get(
      headers,
      `/reports/profit_and_loss?groupBy=cost_centre&from=${today}&to=${today}`,
    );
    expect(pnl.status, JSON.stringify(pnl.body)).toBe(200);
    const row = pnl.body.data.rows.find(
      (line: { cells: { code: string } }) => line.cells.code === category.account.code,
    );
    expect(row.cells).toMatchObject({
      b_OPS: 100_000,
      b_SALES: 50_000,
      b_No_cost_centre: 20_000,
      amount: 170_000,
    });

    // Budgets: ৳1,500 for the business this month, ৳1,000 for the branch.
    const { startYear } = fiscalYearOf(today);
    const month = Number(today.slice(5, 7));
    const set = await request(app)
      .put("/api/v1/budgets")
      .set(headers)
      .send({
        fiscalYear: startYear,
        rows: [
          { accountId: category.account.id, month, amountPaisa: 150_000 },
          { accountId: category.account.id, branchId: branch.id, month, amountPaisa: 100_000 },
        ],
      });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body.data.rows).toHaveLength(2);
    expect(set.body.data.months).toHaveLength(12);
    const versus = await get(headers, `/budgets/vs-actual?fiscalYear=${startYear}`);
    expect(versus.status, JSON.stringify(versus.body)).toBe(200);
    const line = versus.body.data.rows.find(
      (entry: { account: { id: string } }) => entry.account.id === category.account.id,
    );
    expect(line).toMatchObject({
      budgetPaisa: 150_000,
      actualPaisa: 170_000,
      variancePaisa: -20_000,
      usedBp: 11_333,
    });
    const department = await get(
      headers,
      `/budgets/vs-actual?fiscalYear=${startYear}&branchId=${branch.id}&costCentreId=${ops}`,
    );
    expect(
      department.body.data.rows.find(
        (entry: { account: { id: string } }) => entry.account.id === category.account.id,
      ),
    ).toMatchObject({ budgetPaisa: 0, actualPaisa: 100_000, usedBp: null });
    const cleared = await request(app)
      .put("/api/v1/budgets")
      .set(headers)
      .send({
        fiscalYear: startYear,
        rows: [{ accountId: category.account.id, branchId: branch.id, month, amountPaisa: 0 }],
      });
    expect(cleared.body.data.rows).toHaveLength(1);

    // Consolidation: the business as one balances and inter-branch nets to nil.
    const sheet = await get(headers, `/reports/consolidated_balance_sheet?asOf=${today}`);
    expect(sheet.status, JSON.stringify(sheet.body)).toBe(200);
    expect(sheet.body.data.totals.difference).toBe(0);
    expect(sheet.body.data.columns.map((column: { key: string }) => column.key).slice(-2)).toEqual([
      "eliminations",
      "consolidated",
    ]);
    const inter = await get(headers, `/reports/inter_branch_balances?asOf=${today}`);
    expect(inter.body.data.totals.balance).toBe(0);
    const consolidatedPnl = await get(headers, "/reports/consolidated_profit_and_loss");
    expect(consolidatedPnl.body.data.totals.expenses).toBeGreaterThanOrEqual(170_000);
    const local = await staff(branch.id, [
      "report.accounting",
      "consolidation.view",
      "account.view",
    ]);
    expect((await get(local.headers, "/reports/consolidated_balance_sheet")).status).toBe(403);
  });
});

describe("petty cash imprest (FIN-11)", () => {
  it("spends out of the float, tops it back to the imprest, and takes money back", async () => {
    const { branch, headers, safe, category } = await world();
    const floatId = newId();
    const opened = await post(headers, "/petty-cash", {
      id: floatId,
      branchId: branch.id,
      imprestPaisa: 20_000,
      sourceCashAccountId: safe,
    });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    expect(opened.body.data).toMatchObject({
      imprestPaisa: 20_000,
      balancePaisa: 20_000,
      topUpDuePaisa: 0,
      cashAccount: { name: "Petty cash" },
    });
    const entry = (body: object) => post(headers, `/petty-cash/${floatId}/entries`, body);
    const spent = await entry({
      id: newId(),
      type: "spend",
      amountPaisa: 5000,
      accountId: category.account.id,
      description: "Tea for the delivery crew",
    });
    expect(spent.status, JSON.stringify(spent.body)).toBe(201);
    expect(spent.body.data).toMatchObject({ amountPaisa: -5000, type: "spend" });
    const tooMuch = await entry({
      id: newId(),
      type: "spend",
      amountPaisa: 30_000,
      accountId: category.account.id,
      description: "Too much",
    });
    expect(tooMuch.body.error.details.rule).toBe("CASH_INSUFFICIENT");
    expect((await get(headers, `/petty-cash/${floatId}`)).body.data).toMatchObject({
      balancePaisa: 15_000,
      topUpDuePaisa: 5000,
    });
    const topped = await entry({ id: newId(), type: "top_up", sourceCashAccountId: safe });
    expect(topped.body.data).toMatchObject({ type: "top_up", amountPaisa: 5000 });
    const full = await entry({ id: newId(), type: "top_up", sourceCashAccountId: safe });
    expect(full.status).toBe(400);
    await entry({
      id: newId(),
      type: "return",
      amountPaisa: 1000,
      accountId: category.account.id,
      description: "Change handed back",
    }).expect(201);
    expect((await get(headers, `/petty-cash/${floatId}`)).body.data.balancePaisa).toBe(21_000);
    const listed = await get(headers, `/petty-cash/${floatId}/entries`);
    expect(listed.body.meta.total).toBe(4);
    const clerk = await staff(branch.id, ["cash_account.view"]);
    expect((await get(clerk.headers, "/petty-cash")).status).toBe(403);
  });
});
