/**
 * Payroll runs (HRM-06, HRM-07, HRM-08, HRM-16; D-145). A run covers one month for one branch
 * or every branch. It is prepared as a draft (payslips worked out from salary structures,
 * attendance, rosters, leave and advances), adjusted, then approved by someone other than the
 * preparer — approval posts salary expense against salaries payable, deductions and advance
 * recovery — and paid by method: cash from the safe, a bank file, or an MFS list.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  addPaisa,
  addWorkingDays,
  consentCovers,
  businessDateOf,
  formatBDT,
  formatTakaPlain,
  isDeductionCode,
  paisa,
  payTotals,
  periodBounds,
  subtractPaisa,
  type EmployeeAdvanceDto,
  type PayLineCode,
  type PayrollRunDto,
  type PayslipDto,
  type SalaryPaymentMethod,
  type createAdvanceBodySchema,
  type createPayrollRunBodySchema,
  type advanceListQuerySchema,
  type payrollPaymentBodySchema,
  type payrollRunListQuerySchema,
  type payslipAdjustmentBodySchema,
  type payslipListQuerySchema,
  type SettingValue,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { AppError, conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { PdfLayout } from "../../lib/pdf-layout";
import type { AuthedContext } from "../../lib/request-context";
import { findOriginal } from "../accounting/posting.repository";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import * as commissionsRepository from "./commissions.repository";
import { getSetting } from "../org/settings.service";
import * as complianceRepository from "./compliance.repository";
import { idTaken } from "../inventory/doc-support";
import { assertBranchInScope, branchRefs, isBranchVisible } from "../inventory/scope";
import { payOut, usableAccount } from "../payments/cash-out";
import { userRefs } from "../purchasing/common";
import { statutoryValue } from "../statutory/statutory.service";
import * as hrRepository from "./hr.repository";
import type { EmployeeRow } from "./hr.repository";
import { computePay, incomeTaxLine, payInputs, payRules, type PayLine } from "./pay-calc";
import * as repository from "./payroll.repository";
import type { AdvanceRow, PayrollRunRow, PayslipLineRow, PayslipRow } from "./payroll.repository";
import * as timeRepository from "./time.repository";
import { sellerIdentity } from "../org/seller-identity";
import { assertNotOwnDocument } from "../workflow/self-approval";

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

function state(message: string, details: Record<string, unknown> = {}): AppError {
  return ruleError(BUSINESS_RULES.PAYROLL_STATE, message, details);
}

const METHOD_ACCOUNT: Readonly<Record<SalaryPaymentMethod, string>> = {
  cash: "safe",
  bank: "bank",
  mfs: "mfs",
};

/** A business-wide run is for those who see every branch. */
function runVisible(context: AuthedContext, run: PayrollRunRow): boolean {
  return run.branchId === null
    ? context.actor.branchIds === "all"
    : isBranchVisible(context, run.branchId);
}

async function visibleRun(context: AuthedContext, id: string): Promise<PayrollRunRow> {
  const run = await repository.findRun(db, id);
  if (!run || !runVisible(context, run)) throw notFound("Payroll run");
  return run;
}

export function halfDays(value: number): string {
  return (value / 2).toFixed(1);
}

// DTOs ------------------------------------------------------------------------------------------

async function payslipDtos(
  database: DbOrTx,
  rows: readonly PayslipRow[],
  runs: ReadonlyMap<string, PayrollRunRow>,
): Promise<PayslipDto[]> {
  const [lines, people] = await Promise.all([
    repository.linesOfPayslips(
      database,
      rows.map((row) => row.id),
    ),
    timeRepository.employeesByIds(
      database,
      rows.map((row) => row.employeeId),
    ),
  ]);
  const byId = new Map(people.map((row) => [row.id, row]));
  const [designations, branches] = await Promise.all([
    hrRepository.designationsById(
      database,
      people.map((row) => row.designationId),
    ),
    branchRefs(
      database,
      people.map((row) => row.branchId),
    ),
  ]);
  return rows.map((row) => {
    const run = runs.get(row.runId);
    const employee = byId.get(row.employeeId);
    const branch = employee ? branches.get(employee.branchId) : undefined;
    if (!run || !employee || !branch) throw notFound("Payslip");
    return {
      id: row.id,
      runId: row.runId,
      period: run.period,
      runStatus: run.status,
      employee: {
        id: employee.id,
        code: employee.code,
        name: employee.name,
        designation: employee.designationId
          ? (designations.get(employee.designationId)?.name ?? null)
          : null,
      },
      branch,
      workedDays: Number(row.workedDays),
      absentDays: Number(row.absentDays),
      overtimeMinutes: row.overtimeMinutes,
      lines: lines
        .filter((line) => line.payslipId === row.id)
        .map((line) => ({
          id: line.id,
          code: line.code as PayLineCode,
          label: line.label,
          amountPaisa: line.amountPaisa,
        })),
      grossPaisa: row.grossPaisa,
      deductionsPaisa: row.deductionsPaisa,
      netPaisa: row.netPaisa,
      paymentMethod: row.paymentMethod,
      paidAt: row.paidAt?.toISOString() ?? null,
      paymentRef: row.paymentRef,
    };
  });
}

async function runDtos(
  database: DbOrTx,
  rows: readonly PayrollRunRow[],
  detail: boolean,
): Promise<PayrollRunDto[]> {
  const [slips, branches, users] = await Promise.all([
    repository.payslipsOfRuns(
      database,
      rows.map((row) => row.id),
    ),
    branchRefs(
      database,
      rows.flatMap((row) => (row.branchId ? [row.branchId] : [])),
    ),
    userRefs(
      database,
      rows.flatMap((row) => [row.createdBy, row.approvedBy]),
    ),
  ]);
  const today = businessDateOf(new Date());
  const runsById = new Map(rows.map((row) => [row.id, row]));
  const detailSlips = detail ? await payslipDtos(database, slips, runsById) : [];
  const out: PayrollRunDto[] = [];
  for (const row of rows) {
    const own = slips.filter((slip) => slip.runId === row.id);
    const unpaid = { cash: 0, bank: 0, mfs: 0 };
    for (const slip of own) {
      if (slip.paidAt === null) {
        unpaid[slip.paymentMethod] = addPaisa(
          paisa(unpaid[slip.paymentMethod]),
          paisa(slip.netPaisa),
        );
      }
    }
    const dto: PayrollRunDto = {
      id: row.id,
      period: row.period,
      branch: row.branchId ? (branches.get(row.branchId) ?? null) : null,
      status: row.status,
      festivalBonus: row.festivalBonus,
      employeeCount: own.length,
      paidCount: own.filter((slip) => slip.paidAt !== null).length,
      grossPaisa: row.grossPaisa,
      deductionsPaisa: row.deductionsPaisa,
      netPaisa: row.netPaisa,
      unpaidByMethod: unpaid,
      payByOn: row.payByOn,
      overdue: row.status !== "paid" && row.status !== "cancelled" && today > row.payByOn,
      journalEntryId: row.journalEntryId,
      createdAt: row.createdAt.toISOString(),
      createdBy: users(row.createdBy),
      approvedAt: row.approvedAt?.toISOString() ?? null,
      approvedBy: users(row.approvedBy),
      paidAt: row.paidAt?.toISOString() ?? null,
    };
    if (!detail) {
      out.push(dto);
      continue;
    }
    const { from, to } = periodBounds(row.period);
    const inRun = new Set(own.map((slip) => slip.employeeId));
    const people = await repository.employeesForRun(database, row.branchId, to);
    const attendance = await repository.attendanceBetween(database, [...inRun], from, to);
    let skipped: NonNullable<PayrollRunDto["skipped"]> = [];
    if (row.status === "draft") {
      const elsewhere = await repository.employeesInLiveRuns(database, row.period, row.id);
      skipped = people
        .filter((person) => !inRun.has(person.id))
        .map((person) => ({
          employee: { id: person.id, code: person.code, name: person.name },
          reason: elsewhere.has(person.id)
            ? ("in_another_run" as const)
            : ("no_salary_structure" as const),
        }));
    }
    out.push({
      ...dto,
      payslips: detailSlips.filter((slip) => slip.runId === row.id),
      pendingAttendance: attendance.filter((record) => record.status === "pending").length,
      skipped,
    });
  }
  return out;
}

export async function getRun(context: AuthedContext, id: string): Promise<PayrollRunDto> {
  const run = await visibleRun(context, id);
  const [dto] = await runDtos(db, [run], true);
  if (!dto) throw notFound("Payroll run");
  return dto;
}

export async function listRuns(
  context: AuthedContext,
  query: z.output<typeof payrollRunListQuerySchema>,
): Promise<{ rows: PayrollRunDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listRuns(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: await runDtos(db, result.rows, false), total: result.total };
}

// Preparing -------------------------------------------------------------------------------------

/** Works out every payslip of a draft run again; manual adjustments are kept. */
async function calculate(tx: Tx, run: PayrollRunRow): Promise<void> {
  const { from, to, days } = periodBounds(run.period);
  const kept = await repository.linesOfPayslips(
    tx,
    (await repository.payslipsOfRuns(tx, [run.id])).map((slip) => slip.id),
  );
  const previous = await repository.payslipsOfRuns(tx, [run.id]);
  const adjustmentsOf = (employeeId: string): PayslipLineRow[] => {
    const slip = previous.find((row) => row.employeeId === employeeId);
    return slip
      ? kept.filter(
          (line) =>
            line.payslipId === slip.id &&
            (line.code === "adjustment_earning" || line.code === "adjustment_deduction"),
        )
      : [];
  };
  await repository.deletePayslipsOfRun(tx, run.id);
  const elsewhere = await repository.employeesInLiveRuns(tx, run.period, run.id);
  const people = (await repository.employeesForRun(tx, run.branchId, to)).filter(
    (person) => !elsewhere.has(person.id),
  );
  const ids = people.map((person) => person.id);
  const [inputs, rules, bonuses, advances, commissions] = await Promise.all([
    payInputs(tx, ids, from, to),
    payRules(tx, to),
    repository.bonusesInYear(tx, ids, Number(run.period.slice(0, 4))),
    repository.openAdvances(tx, ids),
    commissionsRepository.unpaidFor(tx, run.period, ids),
  ]);
  const slips: Parameters<typeof repository.insertPayslips>[1] = [];
  const lines: Parameters<typeof repository.insertPayslips>[2] = [];
  let gross = paisa(0);
  let deductions = paisa(0);
  const absenceMethods = new Map<string, SettingValue<"hr.absenceDeductionMethod">>();
  for (const branchId of new Set(people.map((person) => person.branchId))) {
    absenceMethods.set(branchId, await getSetting("hr.absenceDeductionMethod", branchId, tx));
  }
  for (const person of people) {
    const pay = computePay({
      employee: person,
      absenceMethod: absenceMethods.get(person.branchId) ?? "basic_days_in_month",
      inputs,
      from,
      to,
      until: to,
      periodDays: days,
      rules,
      festivalBonus: run.festivalBonus,
      bonusesThisYear: bonuses.get(person.id) ?? 0,
    });
    if (!pay) continue;
    const own: PayLine[] = [
      ...pay.lines,
      // HRM-09 (D-178): the month's calculated commissions, one line per scheme.
      ...commissions
        .filter((earning) => earning.employeeId === person.id)
        .map((earning) => ({
          code: "commission" as const,
          label: `Commission: ${earning.schemeName}`,
          amountPaisa: earning.amountPaisa,
        })),
      ...adjustmentsOf(person.id).map((line) => ({
        code: line.code as PayLineCode,
        label: line.label,
        amountPaisa: line.amountPaisa,
      })),
    ];
    // HRM-17: income tax before advances — the law's claim comes first.
    const tax = incomeTaxLine({
      employee: person,
      pay,
      rules,
      periodDays: days,
      netLeftPaisa: payTotals(own).netPaisa,
    });
    if (tax) own.push(tax);
    // Advances: each month's instalment, oldest first, never more than leaves the net at nothing.
    let room = payTotals(own).netPaisa;
    for (const advance of advances.filter((row) => row.employeeId === person.id)) {
      if (room <= 0) break;
      const outstanding = subtractPaisa(paisa(advance.amountPaisa), paisa(advance.recoveredPaisa));
      const instalment = Math.min(advance.monthlyRecoveryPaisa, outstanding, room);
      if (instalment <= 0) continue;
      own.push({
        code: "advance",
        label: `Advance of ${advance.givenOn}`,
        amountPaisa: -instalment,
      });
      room = subtractPaisa(room, paisa(instalment));
    }
    const totals = payTotals(own);
    if (totals.netPaisa < 0) {
      throw state(`Adjustments leave ${person.name}'s pay below nothing`, {
        employeeId: person.id,
      });
    }
    const slipId = newId();
    slips.push({
      id: slipId,
      runId: run.id,
      employeeId: person.id,
      workedDays: halfDays(pay.workedHalfDays),
      absentDays: halfDays(pay.absentHalfDays),
      overtimeMinutes: pay.overtimeMinutes,
      grossPaisa: totals.grossPaisa,
      deductionsPaisa: totals.deductionsPaisa,
      netPaisa: totals.netPaisa,
      paymentMethod: person.paymentMethod,
    });
    for (const line of own) {
      lines.push({ id: newId(), payslipId: slipId, ...line });
    }
    gross = addPaisa(gross, totals.grossPaisa);
    deductions = addPaisa(deductions, totals.deductionsPaisa);
  }
  await repository.insertPayslips(tx, slips, lines);
  await repository.updateRun(tx, run.id, {
    grossPaisa: gross,
    deductionsPaisa: deductions,
    netPaisa: subtractPaisa(gross, deductions),
  });
}

async function holidaySet(database: DbOrTx, from: string, days: number): Promise<Set<string>> {
  const rows = await timeRepository.holidaysBetween(
    database,
    from,
    periodBounds(addMonthsTo(from, Math.ceil(days / 28) + 1)).to,
  );
  // A branch's own holiday does not move a business-wide deadline.
  return new Set(rows.filter((row) => row.branchId === null).map((row) => row.date));
}

function addMonthsTo(date: string, months: number): string {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7)) - 1 + months;
  const target = new Date(Date.UTC(year, month, 1));
  return target.toISOString().slice(0, 7);
}

/** HRM-16: the day a deadline of `count` working days after `date` falls on. */
export async function deadline(database: DbOrTx, date: string, count: number): Promise<string> {
  return addWorkingDays(date, count, await holidaySet(database, date, count * 2));
}

/** Prepares a month's draft run. Idempotent on `id`. */
export async function createRun(
  context: AuthedContext,
  body: z.output<typeof createPayrollRunBodySchema>,
): Promise<{ run: PayrollRunDto; created: boolean }> {
  const existing = await repository.findRun(db, body.id);
  if (existing) {
    if (!runVisible(context, existing)) throw idTaken();
    if (existing.period !== body.period || existing.branchId !== body.branchId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different run already has this id");
    }
    return { run: await getRun(context, existing.id), created: false };
  }
  if (body.branchId) assertBranchInScope(context, body.branchId);
  else if (context.actor.branchIds !== "all") {
    throw forbidden("A run for every branch needs access to every branch");
  }
  const { to } = periodBounds(body.period);
  const today = businessDateOf(new Date());
  if (to >= today) throw invalid("period", "Run payroll once the month has ended");
  // One live run per person and month: a branch run and a business-wide run may not overlap.
  const live = await repository.liveRunsOf(db, body.period);
  const clash = live.find(
    (run) => run.branchId === null || body.branchId === null || run.branchId === body.branchId,
  );
  if (clash) {
    throw ruleError(
      BUSINESS_RULES.PAYROLL_OVERLAP,
      `Payroll for ${body.period} already covers these staff`,
      { runId: clash.id },
    );
  }
  const dueDays = await statutoryValue("labour.wageDueWorkingDays", to);
  const payByOn = await deadline(db, to, dueDays);
  try {
    await db.transaction(async (tx) => {
      await repository.insertRun(tx, {
        id: body.id,
        period: body.period,
        branchId: body.branchId,
        festivalBonus: body.festivalBonus,
        payByOn,
        createdBy: context.actor.id,
      });
      const run = await repository.lockRun(tx, body.id);
      if (!run) throw notFound("Payroll run");
      await calculate(tx, run);
      await audit.record(tx, context, {
        action: "payroll.prepared",
        entityType: "payroll_run",
        entityId: body.id,
        branchId: body.branchId,
        after: { period: body.period, festivalBonus: body.festivalBonus, payByOn },
      });
    });
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION)) {
      throw ruleError(
        BUSINESS_RULES.PAYROLL_OVERLAP,
        `Payroll for ${body.period} already covers these staff`,
      );
    }
    throw error;
  }
  return { run: await getRun(context, body.id), created: true };
}

async function draftRun(tx: Tx, context: AuthedContext, id: string): Promise<PayrollRunRow> {
  const run = await repository.lockRun(tx, id);
  if (!run || !runVisible(context, run)) throw notFound("Payroll run");
  if (run.status !== "draft") {
    throw state(`The ${run.period} run is ${run.status}`, { status: run.status });
  }
  return run;
}

export async function recalculate(context: AuthedContext, id: string): Promise<PayrollRunDto> {
  await db.transaction(async (tx) => {
    const run = await draftRun(tx, context, id);
    await calculate(tx, run);
    await audit.record(tx, context, {
      action: "payroll.prepared",
      entityType: "payroll_run",
      entityId: id,
      branchId: run.branchId,
      after: { period: run.period, recalculated: true },
    });
  });
  return getRun(context, id);
}

async function refreshTotals(tx: Tx, runId: string, payslipId: string): Promise<void> {
  const lines = await repository.linesOfPayslips(tx, [payslipId]);
  const totals = payTotals(lines);
  if (totals.netPaisa < 0) throw invalid("amountPaisa", "This leaves the pay below nothing");
  await repository.updatePayslip(tx, payslipId, totals);
  const slips = await repository.payslipsOfRuns(tx, [runId]);
  const gross = addPaisa(paisa(0), ...slips.map((slip) => paisa(slip.grossPaisa)));
  const deductions = addPaisa(paisa(0), ...slips.map((slip) => paisa(slip.deductionsPaisa)));
  await repository.updateRun(tx, runId, {
    grossPaisa: gross,
    deductionsPaisa: deductions,
    netPaisa: subtractPaisa(gross, deductions),
  });
}

/** A one-off earning or deduction on a draft payslip. */
export async function addAdjustment(
  context: AuthedContext,
  runId: string,
  payslipId: string,
  body: z.output<typeof payslipAdjustmentBodySchema>,
): Promise<PayrollRunDto> {
  await db.transaction(async (tx) => {
    const run = await draftRun(tx, context, runId);
    const slip = await repository.findPayslip(tx, payslipId);
    if (!slip || slip.runId !== run.id) throw notFound("Payslip");
    const code = body.kind === "earning" ? "adjustment_earning" : "adjustment_deduction";
    const amount = body.kind === "earning" ? body.amountPaisa : -body.amountPaisa;
    await repository.insertPayslipLine(tx, {
      id: newId(),
      payslipId,
      code,
      label: body.label,
      amountPaisa: amount,
    });
    await refreshTotals(tx, run.id, payslipId);
    await audit.record(tx, context, {
      action: "payroll.adjusted",
      entityType: "payslip",
      entityId: payslipId,
      branchId: run.branchId,
      after: { code, label: body.label, amountPaisa: amount },
    });
  });
  return getRun(context, runId);
}

export async function removeAdjustment(
  context: AuthedContext,
  runId: string,
  payslipId: string,
  lineId: string,
): Promise<PayrollRunDto> {
  await db.transaction(async (tx) => {
    const run = await draftRun(tx, context, runId);
    const slip = await repository.findPayslip(tx, payslipId);
    if (!slip || slip.runId !== run.id) throw notFound("Payslip");
    const line = (await repository.linesOfPayslips(tx, [payslipId])).find(
      (row) => row.id === lineId,
    );
    if (!line) throw notFound("Payslip line");
    if (line.code !== "adjustment_earning" && line.code !== "adjustment_deduction") {
      throw invalid("lineId", "Only adjustments are removed; recalculate for the rest");
    }
    await repository.deletePayslipLine(tx, lineId);
    await refreshTotals(tx, run.id, payslipId);
    await audit.record(tx, context, {
      action: "payroll.adjusted",
      entityType: "payslip",
      entityId: payslipId,
      branchId: run.branchId,
      before: { code: line.code, label: line.label, amountPaisa: line.amountPaisa },
      after: null,
    });
  });
  return getRun(context, runId);
}

export async function cancelRun(context: AuthedContext, id: string): Promise<PayrollRunDto> {
  await db.transaction(async (tx) => {
    const run = await draftRun(tx, context, id);
    await repository.updateRun(tx, id, { status: "cancelled" });
    await audit.record(tx, context, {
      action: "payroll.cancelled",
      entityType: "payroll_run",
      entityId: id,
      branchId: run.branchId,
      before: { status: "draft" },
      after: { status: "cancelled" },
    });
  });
  return getRun(context, id);
}

// Approval and posting --------------------------------------------------------------------------

/** Applies recovered amounts to an employee's open advances, oldest first. */
export async function recoverAdvances(tx: Tx, employeeId: string, amountPaisa: number) {
  let left = amountPaisa;
  for (const advance of await repository.lockOpenAdvances(tx, employeeId)) {
    if (left <= 0) break;
    const outstanding = subtractPaisa(paisa(advance.amountPaisa), paisa(advance.recoveredPaisa));
    const take = Math.min(outstanding, left);
    await repository.setRecovered(
      tx,
      advance.id,
      addPaisa(paisa(advance.recoveredPaisa), paisa(take)),
    );
    left = subtractPaisa(paisa(left), paisa(take));
  }
  if (left > 0) throw state("More is recovered than the employee owes", { employeeId });
}

/** Sums a code group of pay lines (deductions as a positive figure). */
export function sumOf(
  lines: readonly { readonly code: string; readonly amountPaisa: number }[],
  codes: readonly string[],
): number {
  const total = addPaisa(
    paisa(0),
    ...lines.filter((line) => codes.includes(line.code)).map((line) => paisa(line.amountPaisa)),
  );
  return total < 0 ? subtractPaisa(paisa(0), total) : total;
}

export async function approveRun(context: AuthedContext, id: string): Promise<PayrollRunDto> {
  await db.transaction(async (tx) => {
    const run = await draftRun(tx, context, id);
    await assertNotOwnDocument(tx, context, {
      makers: [run.createdBy],
      rule: BUSINESS_RULES.SELF_APPROVAL,
      message: "Someone else approves the run you prepared",
      entityType: "payroll_run",
      entityId: id,
      branchId: run.branchId,
    });
    const slips = await repository.payslipsOfRuns(tx, [id]);
    if (slips.length === 0) throw state("The run has no payslips");
    const lines = await repository.linesOfPayslips(
      tx,
      slips.map((slip) => slip.id),
    );
    const people = new Map(
      (
        await timeRepository.employeesByIds(
          tx,
          slips.map((slip) => slip.employeeId),
        )
      ).map((row) => [row.id, row]),
    );
    const { to } = periodBounds(run.period);
    const journal: Parameters<typeof posting.post>[2]["lines"][number][] = [];
    for (const slip of slips) {
      const employee = people.get(slip.employeeId);
      if (!employee) throw notFound("Employee");
      const own = lines.filter((line) => line.payslipId === slip.id);
      const advance = sumOf(own, ["advance"]);
      const tax = sumOf(own, ["income_tax"]);
      const other = subtractPaisa(
        subtractPaisa(paisa(slip.deductionsPaisa), paisa(advance)),
        paisa(tax),
      );
      const branchId = employee.branchId;
      journal.push(
        { account: "salaries", debitPaisa: slip.grossPaisa, branchId },
        { account: "staff_advances", creditPaisa: advance, branchId },
        { account: "salary_tax_payable", creditPaisa: tax, branchId },
        { account: "payroll_deductions", creditPaisa: other, branchId },
        { account: "salaries_payable", creditPaisa: slip.netPaisa, branchId },
      );
      if (advance > 0) await recoverAdvances(tx, employee.id, advance);
    }
    await commissionsRepository.markPaid(tx, run.period, slips);
    const journalEntryId = await posting.post(tx, context, {
      sourceType: "payroll_run",
      sourceId: id,
      businessDate: to,
      branchId: run.branchId,
      memo: `Payroll ${run.period}`,
      lines: journal,
    });
    await repository.updateRun(tx, id, {
      status: "approved",
      journalEntryId,
      approvedAt: new Date(),
      approvedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "payroll.approved",
      entityType: "payroll_run",
      entityId: id,
      branchId: run.branchId,
      before: { status: "draft" },
      after: {
        status: "approved",
        grossPaisa: run.grossPaisa,
        deductionsPaisa: run.deductionsPaisa,
        netPaisa: run.netPaisa,
        payslips: slips.length,
      },
    });
  });
  return getRun(context, id);
}

// Paying (HRM-08) -------------------------------------------------------------------------------

function csvCell(value: string): string {
  // Spreadsheet formula injection: a leading =, +, - or @ is quoted with an apostrophe.
  const safe = /^[=+\-@]/.test(value) ? `'${value}` : value;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** The bank transfer file or the MFS disbursement list of a run's unpaid payslips. */
export async function paymentFile(
  context: AuthedContext,
  id: string,
  method: "bank" | "mfs",
): Promise<{ bytes: Buffer; fileName: string; contentType: string }> {
  const run = await visibleRun(context, id);
  if (run.status !== "approved") {
    throw state("Payment files are made for an approved run", { status: run.status });
  }
  const slips = (await repository.payslipsOfRuns(db, [id])).filter(
    (slip) => slip.paymentMethod === method && slip.paidAt === null && slip.netPaisa > 0,
  );
  const people = new Map(
    (
      await timeRepository.employeesByIds(
        db,
        slips.map((slip) => slip.employeeId),
      )
    ).map((row) => [row.id, row]),
  );
  const header =
    method === "bank"
      ? ["Employee code", "Name", "Bank", "Account number", "Amount (BDT)", "Narration"]
      : ["Employee code", "Name", "Provider", "Wallet number", "Amount (BDT)", "Narration"];
  const rows = [header];
  let total = paisa(0);
  for (const slip of slips) {
    const employee = people.get(slip.employeeId);
    if (!employee) continue;
    rows.push([
      employee.code,
      employee.name,
      (method === "bank" ? employee.bankName : employee.mfsProvider) ?? "",
      (method === "bank" ? employee.bankAccountNo : employee.mfsNumber) ?? "",
      formatTakaPlain(paisa(slip.netPaisa)),
      `Salary ${run.period}`,
    ]);
    total = addPaisa(total, paisa(slip.netPaisa));
  }
  rows.push(["", "Total", "", "", formatTakaPlain(total), `${slips.length} payments`]);
  await db.transaction(async (tx) => {
    await audit.record(tx, context, {
      action: "data.exported",
      entityType: "payroll_run",
      entityId: id,
      branchId: run.branchId,
      after: { file: `${method} payment list`, period: run.period, rows: slips.length },
    });
  });
  const csv = rows.map((row) => row.map(csvCell).join(",")).join("\r\n");
  return {
    bytes: Buffer.from(`\uFEFF${csv}\r\n`, "utf8"),
    fileName: `salary-${method}-${run.period}.csv`,
    contentType: "text/csv; charset=utf-8",
  };
}

/** Pays a run's payslips of one method from a cash, bank or MFS account. Idempotent on `id`. */
export async function pay(
  context: AuthedContext,
  runId: string,
  body: z.output<typeof payrollPaymentBodySchema>,
): Promise<PayrollRunDto> {
  const run = await visibleRun(context, runId);
  if (await findOriginal(db, "payroll_payment", body.id)) return getRun(context, runId);
  const today = businessDateOf(new Date());
  const paidOn = body.paidOn ?? today;
  if (paidOn > today) throw invalid("paidOn", "A payment cannot be dated in the future");
  if (paidOn < periodBounds(run.period).to) {
    throw invalid("paidOn", "Salaries are paid after the month they are for");
  }
  await db.transaction(async (tx) => {
    const locked = await repository.lockRun(tx, runId);
    if (!locked) throw notFound("Payroll run");
    if (locked.status !== "approved") {
      throw state(
        locked.status === "paid" ? "The run is paid in full" : "Approve the run before paying",
        { status: locked.status },
      );
    }
    const unpaid = (await repository.payslipsOfRuns(tx, [runId])).filter(
      (slip) => slip.paidAt === null && slip.paymentMethod === body.method,
    );
    let chosen = unpaid;
    if (body.payslipIds) {
      const wanted = new Set(body.payslipIds);
      chosen = unpaid.filter((slip) => wanted.has(slip.id));
      if (chosen.length !== wanted.size) {
        throw invalid("payslipIds", `Choose unpaid ${body.method} payslips of this run`);
      }
    }
    if (chosen.length === 0) throw invalid("method", `No ${body.method} payslips are left to pay`);
    const people = new Map(
      (
        await timeRepository.employeesByIds(
          tx,
          chosen.map((slip) => slip.employeeId),
        )
      ).map((row) => [row.id, row]),
    );
    const branchesPaid = new Set([...people.values()].map((row) => row.branchId));
    const single = branchesPaid.size === 1 ? [...branchesPaid][0] : undefined;
    const account = await usableAccount(tx, body.cashAccountId, locked.branchId ?? single ?? "", {
      allowTill: false,
    });
    if (account.type !== METHOD_ACCOUNT[body.method]) {
      throw ruleError(
        BUSINESS_RULES.PAYMENT_ACCOUNT_INVALID,
        `Pay ${body.method} salaries from a ${METHOD_ACCOUNT[body.method]} account`,
        { field: "cashAccountId" },
      );
    }
    // HRM-18: wages by bank or wallet only with each worker's written consent.
    if (body.method !== "cash") {
      const consents = await complianceRepository.consentsOf(
        tx,
        chosen.map((slip) => slip.employeeId),
      );
      const lacking = [...new Set(chosen.map((slip) => slip.employeeId))].filter(
        (employeeId) =>
          !consentCovers(
            consents.filter((row) => row.employeeId === employeeId),
            "digital_wage",
            paidOn,
          ),
      );
      if (lacking.length > 0) {
        throw ruleError(
          BUSINESS_RULES.DIGITAL_WAGE_CONSENT,
          `${lacking.length} worker(s) have not agreed in writing to be paid by ${body.method}`,
          { employeeIds: lacking },
        );
      }
    }
    const total = addPaisa(paisa(0), ...chosen.map((slip) => paisa(slip.netPaisa)));
    const accountBranch = account.branchId ?? locked.branchId ?? single ?? context.branchId;
    if (total > 0) {
      await payOut(tx, {
        account,
        branchId: accountBranch ?? "",
        amountPaisa: total,
        actorId: context.actor.id,
        refType: "payroll_payment",
        refId: body.id,
        reason: `Salaries ${locked.period}`,
      });
      await posting.post(tx, context, {
        sourceType: "payroll_payment",
        sourceId: body.id,
        businessDate: paidOn,
        branchId: account.branchId ?? locked.branchId,
        memo: `Salaries ${locked.period} (${body.method})`,
        lines: [
          ...chosen.map((slip) => ({
            account: "salaries_payable" as const,
            debitPaisa: slip.netPaisa,
            branchId: people.get(slip.employeeId)?.branchId ?? null,
          })),
          { account: { id: account.ledgerAccountId }, creditPaisa: total },
        ],
      });
    }
    const paidAt = new Date();
    await repository.markPayslipsPaid(
      tx,
      chosen.map((slip) => slip.id),
      { paidAt, paymentRef: body.reference ?? body.id },
    );
    const left = (await repository.payslipsOfRuns(tx, [runId])).filter(
      (slip) => slip.paidAt === null,
    );
    if (left.length === 0) await repository.updateRun(tx, runId, { status: "paid", paidAt });
    await audit.record(tx, context, {
      action: "payroll.paid",
      entityType: "payroll_run",
      entityId: runId,
      branchId: locked.branchId,
      after: {
        batchId: body.id,
        method: body.method,
        cashAccountId: account.id,
        payslips: chosen.length,
        amountPaisa: total,
        paidOn,
        reference: body.reference,
      },
    });
  });
  return getRun(context, runId);
}

// Payslips --------------------------------------------------------------------------------------

async function ownEmployeeId(context: AuthedContext): Promise<string> {
  const own = await hrRepository.employeeOfUser(db, context.actor.id);
  if (!own) throw forbidden("Your account is not linked to an employee record");
  return own.id;
}

export async function listPayslips(
  context: AuthedContext,
  query: z.output<typeof payslipListQuerySchema>,
): Promise<{ rows: PayslipDto[]; total: number }> {
  const { page, pageSize, sort, mine, ...filters } = query;
  let scope = context.actor.branchIds;
  let employeeId = filters.employeeId;
  if (mine === "true") {
    employeeId = await ownEmployeeId(context);
    scope = "all";
  } else if (!context.actor.permissions.has("payroll.view")) {
    throw forbidden();
  }
  // An employee sees their payslips once the run is approved.
  const result = await repository.listPayslips(
    db,
    { ...filters, employeeId, scope, approvedOnly: mine === "true" },
    { page, pageSize, sort },
  );
  const runs = new Map<string, PayrollRunRow>();
  for (const runId of new Set(result.rows.map((row) => row.runId))) {
    const run = await repository.findRun(db, runId);
    if (run) runs.set(runId, run);
  }
  return { rows: await payslipDtos(db, result.rows, runs), total: result.total };
}

async function visiblePayslip(
  context: AuthedContext,
  id: string,
): Promise<{ slip: PayslipRow; run: PayrollRunRow; employee: EmployeeRow }> {
  const slip = await repository.findPayslip(db, id);
  const run = slip ? await repository.findRun(db, slip.runId) : undefined;
  const employee = slip ? await hrRepository.findEmployee(db, slip.employeeId) : undefined;
  if (!slip || !run || !employee || run.status === "cancelled") throw notFound("Payslip");
  const own = employee.userId === context.actor.id && context.actor.permissions.has("hr.self");
  const manager =
    context.actor.permissions.has("payroll.view") && isBranchVisible(context, employee.branchId);
  if (manager || (own && run.status !== "draft")) return { slip, run, employee };
  throw notFound("Payslip");
}

export async function getPayslip(context: AuthedContext, id: string): Promise<PayslipDto> {
  const { slip, run } = await visiblePayslip(context, id);
  const [dto] = await payslipDtos(db, [slip], new Map([[run.id, run]]));
  if (!dto) throw notFound("Payslip");
  return dto;
}

export async function payslipPdf(
  context: AuthedContext,
  id: string,
): Promise<{ bytes: Buffer; fileName: string }> {
  const dto = await getPayslip(context, id);
  // ORG-13: the employer is the legal entity of the employee's branch.
  const identity = await sellerIdentity(db, dto.branch.id);
  const businessName = identity.legalName ?? identity.name;
  const title = `Payslip · ${dto.period}`;
  const layout = new PdfLayout(title, businessName);
  layout.header({
    businessName,
    businessLines: [identity.address],
    title,
    subtitleLines: [dto.runStatus === "draft" ? "DRAFT — not approved" : null],
  });
  layout.blocks([
    {
      label: "Employee",
      lines: [dto.employee.name, `Code ${dto.employee.code}`, dto.employee.designation],
    },
    {
      label: "Period",
      lines: [
        dto.period,
        dto.branch.name,
        `Worked ${dto.workedDays} days · absent ${dto.absentDays}`,
        dto.overtimeMinutes > 0 ? `Overtime ${dto.overtimeMinutes} minutes` : null,
      ],
    },
  ]);
  const columns = [
    { label: "Item", share: 0.7, align: "left" as const },
    { label: "Amount", share: 0.3, align: "right" as const },
  ];
  layout.table(
    "Earnings",
    columns,
    dto.lines
      .filter((line) => !isDeductionCode(line.code))
      .map((line) => [line.label, formatBDT(paisa(line.amountPaisa))]),
    "No earnings",
  );
  layout.table(
    "Deductions",
    columns,
    dto.lines
      .filter((line) => isDeductionCode(line.code))
      .map((line) => [line.label, formatBDT(paisa(-line.amountPaisa))]),
    "No deductions",
  );
  layout.pairs([
    ["Gross pay", formatBDT(paisa(dto.grossPaisa))],
    ["Deductions", formatBDT(paisa(dto.deductionsPaisa))],
    ["Net pay", formatBDT(paisa(dto.netPaisa))],
  ]);
  layout.paragraph(
    dto.paidAt
      ? `Paid by ${dto.paymentMethod} on ${dto.paidAt.slice(0, 10)}${dto.paymentRef ? ` (ref ${dto.paymentRef})` : ""}.`
      : `To be paid by ${dto.paymentMethod}.`,
  );
  const bytes = await layout.finish(`${businessName} · ${title} · ${dto.employee.code}`);
  return { bytes, fileName: `payslip-${dto.employee.code}-${dto.period}.pdf` };
}

// Advances --------------------------------------------------------------------------------------

async function advanceDtos(
  database: DbOrTx,
  rows: readonly AdvanceRow[],
): Promise<EmployeeAdvanceDto[]> {
  const [people, users] = await Promise.all([
    timeRepository.employeesByIds(
      database,
      rows.map((row) => row.employeeId),
    ),
    userRefs(
      database,
      rows.map((row) => row.createdBy),
    ),
  ]);
  const byId = new Map(people.map((row) => [row.id, row]));
  return rows.map((row) => {
    const employee = byId.get(row.employeeId);
    if (!employee) throw notFound("Advance");
    return {
      id: row.id,
      employee: { id: employee.id, code: employee.code, name: employee.name },
      givenOn: row.givenOn,
      amountPaisa: row.amountPaisa,
      recoveredPaisa: row.recoveredPaisa,
      outstandingPaisa: subtractPaisa(paisa(row.amountPaisa), paisa(row.recoveredPaisa)),
      monthlyRecoveryPaisa: row.monthlyRecoveryPaisa,
      note: row.note,
      journalEntryId: row.journalEntryId,
      createdAt: row.createdAt.toISOString(),
      createdBy: users(row.createdBy),
    };
  });
}

export async function listAdvances(
  context: AuthedContext,
  query: z.output<typeof advanceListQuerySchema>,
): Promise<{ rows: EmployeeAdvanceDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listAdvances(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: await advanceDtos(db, result.rows), total: result.total };
}

/** Pays an advance (or staff loan) out of a cash account; recovered from payroll. */
export async function giveAdvance(
  context: AuthedContext,
  body: z.output<typeof createAdvanceBodySchema>,
): Promise<{ advance: EmployeeAdvanceDto; created: boolean }> {
  const existing = await repository.findAdvance(db, body.id);
  if (existing) {
    if (existing.employeeId !== body.employeeId || existing.amountPaisa !== body.amountPaisa) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different advance already has this id");
    }
    const [dto] = await advanceDtos(db, [existing]);
    if (!dto) throw notFound("Advance");
    return { advance: dto, created: false };
  }
  const employee = await hrRepository.findEmployee(db, body.employeeId);
  if (!employee || !isBranchVisible(context, employee.branchId)) throw notFound("Employee");
  if (employee.status === "separated") {
    throw invalid("employeeId", "No advance to someone who has left");
  }
  if (body.monthlyRecoveryPaisa > body.amountPaisa) {
    throw invalid("monthlyRecoveryPaisa", "Recover no more each month than the advance");
  }
  const today = businessDateOf(new Date());
  const givenOn = body.givenOn ?? today;
  if (givenOn > today) throw invalid("givenOn", "An advance cannot be dated in the future");
  await db.transaction(async (tx) => {
    const account = await usableAccount(tx, body.cashAccountId, employee.branchId, {
      allowTill: false,
    });
    await payOut(tx, {
      account,
      branchId: employee.branchId,
      amountPaisa: body.amountPaisa,
      actorId: context.actor.id,
      refType: "employee_advance",
      refId: body.id,
      reason: `Advance to ${employee.name}`,
    });
    const journalEntryId = await posting.post(tx, context, {
      sourceType: "employee_advance",
      sourceId: body.id,
      businessDate: givenOn,
      branchId: employee.branchId,
      memo: `Advance to ${employee.code} ${employee.name}`,
      lines: [
        { account: "staff_advances", debitPaisa: body.amountPaisa },
        {
          account: { id: account.ledgerAccountId },
          creditPaisa: body.amountPaisa,
          branchId: account.branchId,
        },
      ],
    });
    await repository.insertAdvance(tx, {
      id: body.id,
      employeeId: employee.id,
      givenOn,
      amountPaisa: body.amountPaisa,
      monthlyRecoveryPaisa: body.monthlyRecoveryPaisa,
      note: body.note,
      journalEntryId,
      createdBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "advance.given",
      entityType: "employee_advance",
      entityId: body.id,
      branchId: employee.branchId,
      after: {
        employeeId: employee.id,
        amountPaisa: body.amountPaisa,
        monthlyRecoveryPaisa: body.monthlyRecoveryPaisa,
        givenOn,
        cashAccountId: account.id,
      },
    });
  });
  const created = await repository.findAdvance(db, body.id);
  if (!created) throw notFound("Advance");
  const [dto] = await advanceDtos(db, [created]);
  if (!dto) throw notFound("Advance");
  return { advance: dto, created: true };
}
