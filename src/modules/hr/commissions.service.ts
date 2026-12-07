/**
 * HRM-09 commission and incentive schemes (task 7.14 part 2, D-178). A scheme's rule pays on what
 * each employee sold (their own bills) in a month; earnings are calculated per month, can be
 * recalculated until the payroll run that pays them is approved, and reach the payslip as a
 * `commission` earning line.
 */
import {
  CONFLICT_REASONS,
  commissionFor,
  periodBounds,
  type CommissionBasis,
  type commissionCalculateBodySchema,
  type CommissionCalculateResultDto,
  type CommissionEarningDto,
  type commissionEarningListQuerySchema,
  type CommissionRule,
  type commissionSchemeBodySchema,
  type CommissionSchemeDto,
  type commissionSchemeListQuerySchema,
  type updateCommissionSchemeBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db } from "../../db/client";
import { conflictError, forbidden, notFound } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { likePattern, pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope } from "../inventory/scope";
import { listBranchScope } from "../purchasing/common";
import { num, type SqlRow } from "../reports/report-kit";
import * as repo from "./commissions.repository";

/** Schemes span the business: defining or calculating them needs every branch. */
function assertAllBranches(context: AuthedContext): void {
  if (context.actor.branchIds !== "all") {
    throw forbidden("Commission schemes need access to every branch");
  }
}

function schemeDto(row: repo.SchemeRow): CommissionSchemeDto {
  return {
    id: row.id,
    name: row.name,
    rule: row.rule,
    validFrom: row.validFrom,
    validTo: row.validTo,
    isActive: row.isActive,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function createScheme(
  context: AuthedContext,
  body: z.output<typeof commissionSchemeBodySchema>,
): Promise<CommissionSchemeDto> {
  assertAllBranches(context);
  const row = await db.transaction(async (tx) => {
    const inserted = await repo.insertScheme(tx, {
      ...body,
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
    });
    if (!inserted) throw conflictError(CONFLICT_REASONS.DUPLICATE, "This scheme already exists");
    await audit.record(tx, context, {
      action: "commission_scheme.created",
      entityType: "commission_scheme",
      entityId: inserted.id,
      branchId: null,
      after: inserted,
    });
    return inserted;
  });
  return schemeDto(row);
}

export async function updateScheme(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateCommissionSchemeBodySchema>,
): Promise<CommissionSchemeDto> {
  assertAllBranches(context);
  const row = await db.transaction(async (tx) => {
    const before = await repo.findScheme(tx, id, true);
    if (!before) throw notFound("Commission scheme");
    const validTo = body.validTo === undefined ? before.validTo : body.validTo;
    if (validTo !== null && validTo < before.validFrom) {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "The scheme would end before it starts");
    }
    const after = await repo.updateScheme(tx, id, {
      ...(body.name === undefined ? {} : { name: body.name }),
      ...(body.rule === undefined ? {} : { rule: body.rule }),
      ...(body.validTo === undefined ? {} : { validTo: body.validTo }),
      ...(body.isActive === undefined ? {} : { isActive: body.isActive }),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "commission_scheme.updated",
      entityType: "commission_scheme",
      entityId: id,
      branchId: null,
      before,
      after,
    });
    return after ?? before;
  });
  return schemeDto(row);
}

export async function getScheme(id: string): Promise<CommissionSchemeDto> {
  const row = await repo.findScheme(db, id);
  if (!row) throw notFound("Commission scheme");
  return schemeDto(row);
}

export async function listSchemes(
  query: z.output<typeof commissionSchemeListQuerySchema>,
): Promise<{ rows: CommissionSchemeDto[]; total: number }> {
  const { limit, offset } = pageWindow(query);
  const { rows, total } = await repo.listSchemes(db, {
    active: query.active,
    q: query.q ? likePattern(query.q) : undefined,
    sort: query.sort,
    limit,
    offset,
  });
  return { rows: rows.map(schemeDto), total };
}

/** The amount a rule measures from an employee's sums. */
const BASIS_AMOUNT: Readonly<Record<CommissionBasis, (row: SqlRow) => number>> = {
  net_sales: (row) => num(row.net),
  gross_margin: (row) => num(row.net) - num(row.cost),
  quantity: (row) => num(row.qty),
};

/** The days of a month a scheme covers. */
function coveredDays(
  scheme: repo.SchemeRow,
  from: string,
  to: string,
): { from: string; to: string } {
  return {
    from: scheme.validFrom > from ? scheme.validFrom : from,
    to: scheme.validTo !== null && scheme.validTo < to ? scheme.validTo : to,
  };
}

async function earningsOf(
  scheme: repo.SchemeRow,
  rule: CommissionRule,
  period: string,
  calculatedBy: string,
) {
  const month = periodBounds(period);
  const days = coveredDays(scheme, month.from, month.to);
  const bases = await repo.employeeBases(db, { ...days, rule });
  return bases.flatMap((row) => {
    const basisAmount = BASIS_AMOUNT[rule.basis](row);
    const amountPaisa = commissionFor(rule, basisAmount);
    return amountPaisa > 0
      ? [
          {
            id: newId(),
            schemeId: scheme.id,
            employeeId: String(row.employee_id),
            branchId: String(row.branch_id),
            period,
            basis: rule.basis,
            basisAmount,
            amountPaisa,
            calculatedBy,
          },
        ]
      : [];
  });
}

/**
 * Works out a month's earnings for one scheme or every scheme valid in it. A scheme whose earnings
 * for the month were already paid by an approved payroll run is refused.
 */
export async function calculate(
  context: AuthedContext,
  body: z.output<typeof commissionCalculateBodySchema>,
): Promise<CommissionCalculateResultDto> {
  assertAllBranches(context);
  const { from, to } = periodBounds(body.period);
  return db.transaction(async (tx) => {
    const schemes = await repo.schemesIn(tx, from, to, body.schemeId);
    if (body.schemeId && schemes.length === 0) {
      throw notFound("Active commission scheme for this month");
    }
    const results = await schemes.reduce<Promise<{ earnings: number; total: number }>>(
      async (previous, scheme) => {
        const sum = await previous;
        if ((await repo.paidCount(tx, scheme.id, body.period)) > 0) {
          throw conflictError(
            CONFLICT_REASONS.INVALID_STATE,
            `${scheme.name} for ${body.period} is already paid by an approved payroll run`,
            { schemeId: scheme.id },
          );
        }
        const rows = await earningsOf(scheme, scheme.rule, body.period, context.actor.id);
        await repo.replaceEarnings(tx, scheme.id, body.period, rows);
        return {
          earnings: sum.earnings + rows.length,
          total: rows.reduce((total, row) => total + row.amountPaisa, sum.total),
        };
      },
      Promise.resolve({ earnings: 0, total: 0 }),
    );
    const result = {
      period: body.period,
      schemes: schemes.length,
      earnings: results.earnings,
      totalPaisa: results.total,
    };
    await audit.record(tx, context, {
      action: "commission.calculated",
      entityType: "commission",
      entityId: body.schemeId ?? newId(),
      branchId: null,
      after: result,
    });
    return result;
  });
}

export async function listEarnings(
  context: AuthedContext,
  query: z.output<typeof commissionEarningListQuerySchema>,
): Promise<{ rows: CommissionEarningDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { limit, offset } = pageWindow(query);
  const { rows, total } = await repo.listEarnings(db, {
    branchIds: listBranchScope(context, query.branchId),
    period: query.period,
    schemeId: query.schemeId,
    employeeId: query.employeeId,
    sort: query.sort,
    limit,
    offset,
  });
  return {
    total,
    rows: rows.map((row) => ({
      id: row.id,
      scheme: { id: row.schemeId, name: row.schemeName },
      employee: { id: row.employeeId, code: row.employeeCode, name: row.employeeName },
      branchId: row.branchId,
      period: row.period,
      basis: row.basis,
      basisAmount: row.basisAmount,
      amountPaisa: row.amountPaisa,
      payslipId: row.payslipId,
      calculatedAt: row.calculatedAt.toISOString(),
    })),
  };
}
