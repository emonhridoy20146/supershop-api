/**
 * Cost centres (FIN-05) and budgets against actual (FIN-04), D-141. Budgets are set per account,
 * branch (or the whole business), cost centre (or none) and month of a fiscal year; actuals come
 * from the journal (income credit − debit, expenses debit − credit).
 */
import {
  addPaisa,
  budgetVariance,
  businessDateOf,
  fiscalYearOf,
  paisa,
  subtractPaisa,
  type BudgetDto,
  type BudgetRowDto,
  type BudgetVsActualDto,
  type CostCentreDto,
  type budgetQuerySchema,
  type budgetVsActualQuerySchema,
  type costCentreListQuerySchema,
  type createCostCentreBodySchema,
  type setBudgetsBodySchema,
  type updateCostCentreBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import { AppError, notFound } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, branchRefs, isBranchVisible } from "../inventory/scope";
import { fiscalYearStartMonth } from "../org/number-series.repository";
import { accountRefs } from "./assets.repository";
import * as repository from "./budgets.repository";
import type { CostCentreRow } from "./budgets.repository";

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

// Cost centres ----------------------------------------------------------------------------------

async function costCentreDtos(
  database: DbOrTx,
  rows: readonly CostCentreRow[],
): Promise<CostCentreDto[]> {
  const branches = await branchRefs(
    database,
    rows.flatMap((row) => (row.branchId ? [row.branchId] : [])),
  );
  return rows.map((row) => ({
    id: row.id,
    code: row.code,
    name: row.name,
    branch: row.branchId ? (branches.get(row.branchId) ?? null) : null,
    isActive: row.isActive,
  }));
}

export async function listCostCentres(
  context: AuthedContext,
  query: z.output<typeof costCentreListQuerySchema>,
): Promise<CostCentreDto[]> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const rows = await repository.listCostCentres(db, { ...query, scope: context.actor.branchIds });
  return costCentreDtos(db, rows);
}

async function costCentre(context: AuthedContext, id: string): Promise<CostCentreRow> {
  const row = await repository.findCostCentre(db, id);
  if (!row || (row.branchId !== null && !isBranchVisible(context, row.branchId))) {
    throw notFound("Cost centre");
  }
  return row;
}

export async function getCostCentre(context: AuthedContext, id: string): Promise<CostCentreDto> {
  const [dto] = await costCentreDtos(db, [await costCentre(context, id)]);
  if (!dto) throw notFound("Cost centre");
  return dto;
}

export async function createCostCentre(
  context: AuthedContext,
  body: z.output<typeof createCostCentreBodySchema>,
): Promise<{ costCentre: CostCentreDto; created: boolean }> {
  const existing = await repository.findCostCentre(db, body.id);
  if (existing) return { costCentre: await getCostCentre(context, existing.id), created: false };
  if (body.branchId) assertBranchInScope(context, body.branchId);
  if (await repository.isCodeTaken(db, body.code)) {
    throw invalid("code", "Another cost centre uses this code");
  }
  await db.transaction(async (tx) => {
    await repository.insertCostCentre(tx, body);
    await audit.record(tx, context, {
      action: "cost_centre.created",
      entityType: "cost_centre",
      entityId: body.id,
      branchId: body.branchId,
      after: body,
    });
  });
  return { costCentre: await getCostCentre(context, body.id), created: true };
}

export async function updateCostCentre(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateCostCentreBodySchema>,
): Promise<CostCentreDto> {
  const current = await costCentre(context, id);
  await db.transaction(async (tx) => {
    await repository.updateCostCentre(tx, id, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
    });
    await audit.record(tx, context, {
      action: "cost_centre.updated",
      entityType: "cost_centre",
      entityId: id,
      branchId: current.branchId,
      before: { name: current.name, isActive: current.isActive },
      after: body,
    });
  });
  return getCostCentre(context, id);
}

/**
 * A cost centre a journal line may carry: in use, and of the line's branch when it belongs to
 * one. Shared by manual journals, expenses and petty cash.
 */
export async function assertUsableCostCentre(
  database: DbOrTx,
  id: string,
  branchId: string | null,
  path: string,
): Promise<void> {
  const row = await repository.findCostCentre(database, id);
  if (!row || !row.isActive) throw invalid(path, "Choose a cost centre in use");
  if (row.branchId !== null && row.branchId !== branchId) {
    throw invalid(path, "That cost centre belongs to another branch");
  }
}

// Budgets ---------------------------------------------------------------------------------------

/** The twelve months (`YYYY-MM`) of a fiscal year, in order. */
async function monthsOf(fiscalYear: number) {
  const startMonth = await fiscalYearStartMonth(db);
  const year = fiscalYearOf(`${fiscalYear}-${String(startMonth).padStart(2, "0")}-01`, startMonth);
  const months = Array.from({ length: 12 }, (_, index) => {
    const zero = startMonth - 1 + index;
    const y = fiscalYear + Math.floor(zero / 12);
    return `${y}-${String((zero % 12) + 1).padStart(2, "0")}`;
  });
  return { year, months };
}

function scopeOf(context: AuthedContext, branchId: string | undefined) {
  if (branchId) assertBranchInScope(context, branchId);
  else if (context.actor.branchIds !== "all") {
    throw invalid("branchId", "Choose a branch: the whole business needs access to every branch");
  }
}

export async function setBudgets(
  context: AuthedContext,
  body: z.output<typeof setBudgetsBodySchema>,
): Promise<BudgetDto> {
  const accountIds = [...new Set(body.rows.map((row) => row.accountId))];
  const accountMap = await accountRefs(db, accountIds);
  const centres = await repository.costCentresById(
    db,
    body.rows.flatMap((row) => (row.costCentreId ? [row.costCentreId] : [])),
  );
  for (const [index, row] of body.rows.entries()) {
    const account = accountMap.get(row.accountId);
    if (!account || (account.type !== "income" && account.type !== "expense")) {
      throw invalid(`rows.${index}.accountId`, "Budgets are set on income and expense accounts");
    }
    if (row.branchId) assertBranchInScope(context, row.branchId);
    else if (context.actor.branchIds !== "all") {
      throw invalid(`rows.${index}.branchId`, "A business-wide budget needs every branch");
    }
    if (row.costCentreId) {
      const centre = centres.get(row.costCentreId);
      if (!centre || (centre.branchId !== null && centre.branchId !== row.branchId)) {
        throw invalid(`rows.${index}.costCentreId`, "Choose a cost centre of this branch");
      }
    }
  }
  await db.transaction(async (tx) => {
    for (const row of body.rows) {
      await repository.setBudget(tx, {
        ...row,
        fiscalYear: body.fiscalYear,
        updatedBy: context.actor.id,
      });
    }
    await audit.record(tx, context, {
      action: "budget.set",
      entityType: "budget",
      entityId: null,
      branchId: null,
      after: {
        fiscalYear: body.fiscalYear,
        rows: body.rows.length,
        totalPaisa: addPaisa(paisa(0), ...body.rows.map((row) => paisa(row.amountPaisa))),
      },
    });
  });
  return getBudgets(context, { fiscalYear: body.fiscalYear });
}

export async function getBudgets(
  context: AuthedContext,
  query: z.output<typeof budgetQuerySchema>,
): Promise<BudgetDto> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { year, months } = await monthsOf(query.fiscalYear);
  const rows = (await repository.budgetRows(db, query)).filter(({ budget }) =>
    budget.branchId === null ? true : isBranchVisible(context, budget.branchId),
  );
  const [branches, centres] = await Promise.all([
    branchRefs(
      db,
      rows.flatMap(({ budget }) => (budget.branchId ? [budget.branchId] : [])),
    ),
    repository.costCentresById(
      db,
      rows.flatMap(({ budget }) => (budget.costCentreId ? [budget.costCentreId] : [])),
    ),
  ]);
  const grouped = new Map<
    string,
    Omit<BudgetRowDto, "months" | "totalPaisa"> & { months: number[]; totalPaisa: number }
  >();
  for (const { budget, account } of rows) {
    const key = `${budget.accountId}|${budget.branchId}|${budget.costCentreId}`;
    let entry = grouped.get(key);
    if (!entry) {
      const centre = budget.costCentreId ? centres.get(budget.costCentreId) : undefined;
      entry = {
        account,
        branch: budget.branchId ? (branches.get(budget.branchId) ?? null) : null,
        costCentre: centre ? { id: centre.id, code: centre.code, name: centre.name } : null,
        months: Array.from({ length: 12 }, () => 0),
        totalPaisa: 0,
      };
      grouped.set(key, entry);
    }
    const index = months.findIndex((month) => Number(month.slice(5)) === budget.month);
    if (index >= 0) entry.months[index] = budget.amountPaisa;
    entry.totalPaisa = addPaisa(paisa(entry.totalPaisa), paisa(budget.amountPaisa));
  }
  return { fiscalYear: query.fiscalYear, label: year.label, months, rows: [...grouped.values()] };
}

/** FIN-04: budget against actual from the fiscal year's start through a month. */
export async function budgetVsActual(
  context: AuthedContext,
  query: z.output<typeof budgetVsActualQuerySchema>,
): Promise<BudgetVsActualDto> {
  scopeOf(context, query.branchId);
  const { year, months } = await monthsOf(query.fiscalYear);
  const thisMonth = businessDateOf(new Date()).slice(0, 7);
  const last = query.through ?? (months.includes(thisMonth) ? thisMonth : (months.at(-1) ?? ""));
  const upto = months.indexOf(last);
  if (upto < 0) throw invalid("through", `Choose a month of ${year.label}`);
  const counted = new Set(months.slice(0, upto + 1).map((month) => Number(month.slice(5))));
  const [lastYear, lastMonth] = last.split("-").map(Number) as [number, number];
  const to = `${last}-${String(new Date(Date.UTC(lastYear, lastMonth, 0)).getUTCDate()).padStart(2, "0")}`;
  const budgetRows = (
    await repository.budgetRows(db, {
      fiscalYear: query.fiscalYear,
      branchId: query.branchId,
      costCentreId: query.costCentreId,
      exact: true,
    })
  ).filter(({ budget }) => counted.has(budget.month));
  const actualRows = await repository.actuals(db, {
    from: year.startsOn,
    to,
    branchId: query.branchId,
    costCentreId: query.costCentreId,
  });
  const byAccount = new Map<
    string,
    {
      account: { id: string; code: string; name: string; type: string };
      budget: number;
      actual: number;
    }
  >();
  for (const { budget, account } of budgetRows) {
    const entry = byAccount.get(account.id) ?? { account, budget: 0, actual: 0 };
    entry.budget = addPaisa(paisa(entry.budget), paisa(budget.amountPaisa));
    byAccount.set(account.id, entry);
  }
  for (const row of actualRows) {
    const entry = byAccount.get(row.id) ?? {
      account: { id: row.id, code: row.code, name: row.name, type: row.type },
      budget: 0,
      actual: 0,
    };
    entry.actual =
      row.type === "income"
        ? subtractPaisa(paisa(row.credit), paisa(row.debit))
        : subtractPaisa(paisa(row.debit), paisa(row.credit));
    byAccount.set(row.id, entry);
  }
  const rows = [...byAccount.values()]
    .sort((a, b) => a.account.code.localeCompare(b.account.code))
    .map(({ account, budget, actual }) => ({
      account,
      budgetPaisa: budget,
      actualPaisa: actual,
      ...budgetVariance(account.type === "income" ? "income" : "expense", budget, actual),
    }));
  const sum = (type: string, pick: (row: (typeof rows)[number]) => number) =>
    addPaisa(
      paisa(0),
      ...rows.filter((row) => row.account.type === type).map((row) => paisa(pick(row))),
    );
  return {
    fiscalYear: query.fiscalYear,
    from: year.startsOn,
    to,
    rows,
    totals: {
      incomeBudgetPaisa: sum("income", (row) => row.budgetPaisa),
      incomeActualPaisa: sum("income", (row) => row.actualPaisa),
      expenseBudgetPaisa: sum("expense", (row) => row.budgetPaisa),
      expenseActualPaisa: sum("expense", (row) => row.actualPaisa),
    },
  };
}
