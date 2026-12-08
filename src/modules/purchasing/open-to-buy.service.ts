/**
 * PUR-15 (D-194): open-to-buy budgets. A budget caps a month's buying, company-wide or for a
 * branch, for all goods or a category and those below it. Spent = approved purchase orders dated
 * in the month (closed ones at what was received) plus goods received without an order. Approving
 * an order past a budget is held by `purchasing.otbControl`.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  addPaisa,
  businessDateOf,
  paisa,
  subtractPaisa,
  type OtbBreachDto,
  type OtbBudgetDto,
  type createOtbBudgetBodySchema,
  type otbBudgetListQuerySchema,
  type updateOtbBudgetBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, inArray, isNull, or, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { isPgError, PG_ERROR, pgError } from "../../db/errors";
import { otbBudgets } from "../../db/schema";
import { conflictError, duplicateError, forbidden, notFound, ruleError } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertFresh } from "../catalog/common";
import { assertBranchInScope, branchRefs, isBranchVisible } from "../inventory/scope";
import { getSetting } from "../org/settings.service";
import * as repository from "./open-to-buy.repository";
import type { BudgetRow } from "./open-to-buy.repository";

/** `YYYY-MM` is the first seven characters of a `YYYY-MM-DD` date. */
const YEAR_MONTH_LENGTH = 7;

async function spentPaisaOf(database: DbOrTx, budget: BudgetRow) {
  const used = await repository.spentOf(database, budget);
  return {
    ...used,
    spentPaisa: addPaisa(paisa(used.orderedPaisa), paisa(used.receivedDirectPaisa)),
  };
}

async function dtos(database: DbOrTx, rows: readonly BudgetRow[]): Promise<OtbBudgetDto[]> {
  const [branches, categoryNames, spent] = await Promise.all([
    branchRefs(
      database,
      rows.flatMap((row) => (row.branchId ? [row.branchId] : [])),
    ),
    repository.categoryRefs(
      database,
      rows.flatMap((row) => (row.categoryId ? [row.categoryId] : [])),
    ),
    Promise.all(rows.map((row) => spentPaisaOf(database, row))),
  ]);
  return rows.map((row, index) => {
    const used = spent[index] ?? { orderedPaisa: 0, receivedDirectPaisa: 0, spentPaisa: paisa(0) };
    return {
      id: row.id,
      period: row.period,
      branch: row.branchId ? (branches.get(row.branchId) ?? null) : null,
      category: row.categoryId ? (categoryNames.get(row.categoryId) ?? null) : null,
      budgetPaisa: row.budgetPaisa,
      orderedPaisa: used.orderedPaisa,
      receivedDirectPaisa: used.receivedDirectPaisa,
      spentPaisa: used.spentPaisa,
      remainingPaisa: subtractPaisa(paisa(row.budgetPaisa), used.spentPaisa),
      notes: row.notes,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  });
}

function scopeCondition(context: AuthedContext): SQL | undefined {
  const scope = context.actor.branchIds;
  return scope === "all"
    ? undefined
    : or(isNull(otbBudgets.branchId), inArray(otbBudgets.branchId, [...scope]));
}

function assertVisible(context: AuthedContext, row: BudgetRow | undefined): BudgetRow {
  if (!row || (row.branchId !== null && !isBranchVisible(context, row.branchId))) {
    throw notFound("Budget");
  }
  return row;
}

export async function get(context: AuthedContext, id: string): Promise<OtbBudgetDto> {
  const [dto] = await dtos(db, [assertVisible(context, await repository.findBudget(db, id))]);
  if (!dto) throw notFound("Budget");
  return dto;
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof otbBudgetListQuerySchema>,
): Promise<{ rows: OtbBudgetDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const where = and(
    scopeCondition(context),
    query.period ? eq(otbBudgets.period, query.period) : undefined,
    query.branchId ? eq(otbBudgets.branchId, query.branchId) : undefined,
  );
  const column = query.sort.field === "period" ? otbBudgets.period : otbBudgets.createdAt;
  const direction = query.sort.direction === "asc" ? asc : desc;
  const result = await repository.listBudgets(db, where, direction(column), pageWindow(query));
  return { rows: await dtos(db, result.rows), total: result.total };
}

function duplicateScope(error: unknown): never {
  if (
    isPgError(error, PG_ERROR.UNIQUE_VIOLATION) &&
    pgError(error)?.constraint === "otb_budgets_scope_uq"
  ) {
    throw duplicateError(
      "period",
      "A budget for this month, branch and category already exists; change that one",
    );
  }
  throw error;
}

export async function create(
  context: AuthedContext,
  body: z.output<typeof createOtbBudgetBodySchema>,
): Promise<{ budget: OtbBudgetDto; created: boolean }> {
  const existing = await repository.findBudget(db, body.id);
  if (existing) {
    if (existing.period !== body.period) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different budget already has this id");
    }
    return { budget: await get(context, body.id), created: false };
  }
  if (body.branchId) assertBranchInScope(context, body.branchId);
  else if (context.actor.branchIds !== "all") {
    throw forbidden("Only someone who sees every branch can set a company-wide budget");
  }
  if (body.categoryId && !(await repository.categoryRefs(db, [body.categoryId])).size) {
    throw notFound("Category");
  }
  try {
    await db.transaction(async (tx) => {
      const row = await repository.insertBudget(tx, {
        id: body.id,
        period: body.period,
        branchId: body.branchId,
        categoryId: body.categoryId,
        budgetPaisa: body.budgetPaisa,
        notes: body.notes,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "otb_budget.created",
        entityType: "otb_budget",
        entityId: row.id,
        branchId: row.branchId,
        after: { period: row.period, categoryId: row.categoryId, budgetPaisa: row.budgetPaisa },
      });
    });
  } catch (error) {
    duplicateScope(error);
  }
  return { budget: await get(context, body.id), created: true };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateOtbBudgetBodySchema>,
): Promise<OtbBudgetDto> {
  await db.transaction(async (tx) => {
    const current = assertVisible(context, await repository.lockBudget(tx, id));
    if (current.branchId) assertBranchInScope(context, current.branchId);
    else if (context.actor.branchIds !== "all") {
      throw forbidden("Only someone who sees every branch can change a company-wide budget");
    }
    assertFresh(current, body.ifUnmodifiedSince, "budget");
    const next = {
      budgetPaisa: body.budgetPaisa ?? current.budgetPaisa,
      notes: body.notes === undefined ? current.notes : body.notes,
    };
    await repository.updateBudget(tx, id, { ...next, updatedBy: context.actor.id });
    await audit.record(tx, context, {
      action: "otb_budget.updated",
      entityType: "otb_budget",
      entityId: id,
      branchId: current.branchId,
      before: { budgetPaisa: current.budgetPaisa, notes: current.notes },
      after: next,
    });
  });
  return get(context, id);
}

/**
 * The budgets an order would break: for each budget of the month that covers the order's branch,
 * the order's lines in its category added to what it has spent.
 */
export async function breachesOf(
  database: DbOrTx,
  order: { id: string; branchId: string; period: string },
): Promise<OtbBreachDto[]> {
  const budgets = await repository.budgetsCovering(database, order.period, order.branchId);
  const checked = await Promise.all(
    budgets.map(async (budget): Promise<OtbBreachDto | null> => {
      const orderPaisa = await repository.orderAmountIn(database, order.id, budget.categoryId);
      if (orderPaisa === 0) return null;
      const { spentPaisa } = await spentPaisaOf(database, budget);
      if (addPaisa(spentPaisa, paisa(orderPaisa)) <= budget.budgetPaisa) return null;
      return {
        budgetId: budget.id,
        period: budget.period,
        branchId: budget.branchId,
        categoryId: budget.categoryId,
        budgetPaisa: budget.budgetPaisa,
        spentPaisa,
        orderPaisa,
      };
    }),
  );
  return checked.filter((breach): breach is OtbBreachDto => breach !== null);
}

/**
 * Holds an approval that would break a budget (`purchasing.otbControl`): `block` lets only someone
 * with `otb.override` approve, and only when they confirm; `warn` asks for confirmation; `off`
 * lets it through. Gives back the breaches let through, for the audit row.
 */
export async function enforce(
  tx: Tx,
  context: AuthedContext,
  order: { readonly id: string; readonly branchId: string },
  confirmed: boolean,
): Promise<OtbBreachDto[]> {
  const control = await getSetting("purchasing.otbControl", order.branchId, tx);
  if (control === "off") return [];
  const period = businessDateOf(new Date()).slice(0, YEAR_MONTH_LENGTH);
  const breaches = await breachesOf(tx, { id: order.id, branchId: order.branchId, period });
  if (breaches.length === 0) return breaches;
  const canOverride = context.actor.permissions.has("otb.override");
  if (control === "block" && !canOverride) {
    throw ruleError(
      BUSINESS_RULES.OTB_EXCEEDED,
      "This order goes past an open-to-buy budget; someone allowed to override must approve it",
      { breaches, control, canOverride },
    );
  }
  if (!confirmed) {
    throw ruleError(
      BUSINESS_RULES.OTB_EXCEEDED,
      "This order goes past an open-to-buy budget; confirm it to approve",
      { breaches, control, canOverride },
    );
  }
  return breaches;
}
