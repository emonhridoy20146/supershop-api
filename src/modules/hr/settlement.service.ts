/**
 * Final settlement on separation (HRM-10, HRM-16; D-145): salary for the months not yet in an
 * approved payroll run up to the last day, unused earned leave, the service benefit for the kind
 * of separation, notice pay in lieu (termination) or the notice the worker owes (resignation),
 * less advances still outstanding. Prepared as a draft; approval by someone else posts it and
 * records the separation on the employee; payment follows, due within 30 working days.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  addPaisa,
  businessDateOf,
  completedServiceYears,
  formatBDT,
  isDeductionCode,
  paisa,
  payTotals,
  periodBounds,
  periodOf,
  proratePaisa,
  serviceBenefit,
  structureOn,
  subtractPaisa,
  type FinalSettlementDto,
  type PayLineCode,
  type createSettlementBodySchema,
  type settlementListQuerySchema,
  type settlementPaymentBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { getSetting } from "../org/settings.service";
import { idTaken } from "../inventory/doc-support";
import { assertBranchInScope, branchRefs, isBranchVisible } from "../inventory/scope";
import { payOut, usableAccount } from "../payments/cash-out";
import { userRefs } from "../purchasing/common";
import { statutoryValue } from "../statutory/statutory.service";
import * as hrRepository from "./hr.repository";
import type { EmployeeRow } from "./hr.repository";
import { computePay, payInputs, payRules, type PayLine } from "./pay-calc";
import { deadline, recoverAdvances, sumOf } from "./payroll.service";
import * as repository from "./payroll.repository";
import type { SettlementRow } from "./payroll.repository";
import { balances } from "./time.service";
import * as timeRepository from "./time.repository";
import { assertNotOwnDocument } from "../workflow/self-approval";

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

function blocked(message: string, details: Record<string, unknown> = {}): AppError {
  return ruleError(BUSINESS_RULES.SETTLEMENT_BLOCKED, message, details);
}

function nextPeriod(period: string): string {
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7));
  return month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, "0")}`;
}

async function dtos(
  database: DbOrTx,
  rows: readonly SettlementRow[],
): Promise<FinalSettlementDto[]> {
  const [lines, people, branches, users] = await Promise.all([
    repository.linesOfSettlements(
      database,
      rows.map((row) => row.id),
    ),
    timeRepository.employeesByIds(
      database,
      rows.map((row) => row.employeeId),
    ),
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    userRefs(
      database,
      rows.flatMap((row) => [row.createdBy, row.approvedBy]),
    ),
  ]);
  const today = businessDateOf(new Date());
  const byId = new Map(people.map((row) => [row.id, row]));
  return rows.map((row) => {
    const employee = byId.get(row.employeeId);
    const branch = branches.get(row.branchId);
    if (!employee || !branch) throw notFound("Final settlement");
    return {
      id: row.id,
      employee: { id: employee.id, code: employee.code, name: employee.name },
      branch,
      separationType: row.separationType,
      joinedOn: employee.joinedOn,
      leftOn: row.leftOn,
      serviceYears: row.serviceYears,
      lines: lines
        .filter((line) => line.settlementId === row.id)
        .map((line) => ({
          id: line.id,
          code: line.code as PayLineCode,
          label: line.label,
          amountPaisa: line.amountPaisa,
        })),
      grossPaisa: row.grossPaisa,
      deductionsPaisa: row.deductionsPaisa,
      netPaisa: row.netPaisa,
      status: row.status,
      payByOn: row.payByOn,
      overdue: row.status !== "paid" && row.status !== "cancelled" && today > row.payByOn,
      note: row.note,
      journalEntryId: row.journalEntryId,
      createdAt: row.createdAt.toISOString(),
      createdBy: users(row.createdBy),
      approvedAt: row.approvedAt?.toISOString() ?? null,
      approvedBy: users(row.approvedBy),
      paidAt: row.paidAt?.toISOString() ?? null,
      paymentRef: row.paymentRef,
    };
  });
}

export async function get(context: AuthedContext, id: string): Promise<FinalSettlementDto> {
  const row = await repository.findSettlement(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Final settlement");
  const [dto] = await dtos(db, [row]);
  if (!dto) throw notFound("Final settlement");
  return dto;
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof settlementListQuerySchema>,
): Promise<{ rows: FinalSettlementDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listSettlements(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: await dtos(db, result.rows), total: result.total };
}

/** The dues of an employee leaving on `leftOn` (HRM-10). */
async function dues(
  database: DbOrTx,
  employee: EmployeeRow,
  body: z.output<typeof createSettlementBodySchema>,
): Promise<{ lines: PayLine[]; serviceYears: number }> {
  const lastPeriod = periodOf(body.leftOn);
  const periods = await repository.payrollPeriodsOf(database, employee.id);
  if (periods.some((row) => row.status === "draft")) {
    throw blocked(`${employee.name} is in a payroll run still in draft; finish or cancel it`);
  }
  if (periods.some((row) => row.period > lastPeriod)) {
    throw blocked(`${employee.name} is already paid for a month after the last day`);
  }
  const paidUpTo = periods[0]?.period ?? null;
  let month = paidUpTo ? nextPeriod(paidUpTo) : periodOf(employee.joinedOn);
  const lines: PayLine[] = [];
  const rules = await payRules(database, body.leftOn);
  const absenceMethod = await getSetting("hr.absenceDeductionMethod", employee.branchId, database);
  while (month <= lastPeriod) {
    const { from, to, days } = periodBounds(month);
    const inputs = await payInputs(database, [employee.id], from, to);
    const pay = computePay({
      employee,
      absenceMethod,
      inputs,
      from,
      to,
      until: body.leftOn,
      periodDays: days,
      rules,
      festivalBonus: false,
      bonusesThisYear: 0,
    });
    if (pay) {
      const earned = addPaisa(
        paisa(0),
        ...pay.lines
          .filter((line) => !isDeductionCode(line.code))
          .map((line) => paisa(line.amountPaisa)),
      );
      if (earned > 0) {
        lines.push({
          code: "unpaid_salary",
          label: `Salary ${month} (${pay.workedHalfDays / 2} days worked)`,
          amountPaisa: earned,
        });
      }
      for (const line of pay.lines.filter((row) => isDeductionCode(row.code))) {
        lines.push({ ...line, label: `${line.label} (${month})` });
      }
    }
    month = nextPeriod(month);
  }

  const structure = structureOn(
    await hrRepository.structuresOf(database, [employee.id]),
    body.leftOn,
  );
  if (!structure) throw invalid("employeeId", "Set a salary structure for this employee first");
  const basic = paisa(
    structure.components.find((line) => line.component === "basic")?.amountPaisa ?? 0,
  );
  const gross = addPaisa(
    paisa(0),
    ...structure.components
      .filter((line) => line.component !== "deduction")
      .map((line) => paisa(line.amountPaisa)),
  );

  // Unused earned leave (carry-forward paid types) at a day's gross (monthly gross ÷ 30).
  const types = (await timeRepository.listLeaveTypes(database, true)).filter(
    (type) => type.isPaid && type.carryForward,
  );
  if (types.length > 0) {
    const year = Number(body.leftOn.slice(0, 4));
    const left = await balances(database, employee.id, year);
    for (const type of types) {
      const balance = left.find((row) => row.leaveType.id === type.id);
      const halfDays = Math.round((balance?.availableDays ?? 0) * 2);
      if (halfDays <= 0) continue;
      lines.push({
        code: "leave_encashment",
        label: `${type.name}: ${halfDays / 2} days unused`,
        amountPaisa: proratePaisa(gross, halfDays, 60),
      });
    }
  }

  const serviceYears = completedServiceYears(employee.joinedOn, body.leftOn);
  const keys = [
    "labour.benefitDaysResignationShort",
    "labour.benefitDaysResignationLong",
    "labour.benefitDaysTermination",
    "labour.benefitDaysRetirement",
    "labour.benefitDaysDeath",
    "labour.benefitDaysDismissal",
  ] as const;
  const [resignationShort, resignationLong, termination, retirement, death, dismissal] =
    await Promise.all(keys.map((key) => statutoryValue(key, body.leftOn, database)));
  const benefit = serviceBenefit({
    separationType: body.separationType,
    basicPaisa: basic,
    years: serviceYears,
    days: {
      resignationShort: resignationShort ?? 0,
      resignationLong: resignationLong ?? 0,
      termination: termination ?? 0,
      retirement: retirement ?? 0,
      death: death ?? 0,
      dismissal: dismissal ?? 0,
    },
  });
  if (benefit.amountPaisa > 0) {
    lines.push({
      code: "service_benefit",
      label: `Service benefit: ${benefit.daysPerYear} days' basic × ${serviceYears} years`,
      amountPaisa: benefit.amountPaisa,
    });
  }
  if (body.noticePayDays > 0) {
    lines.push({
      code: "notice_pay",
      label: `Pay in lieu of notice (${body.noticePayDays} days' basic)`,
      amountPaisa: proratePaisa(basic, body.noticePayDays, 30),
    });
  }
  if (body.noticeShortfallDays > 0) {
    lines.push({
      code: "notice_shortfall",
      label: `Notice not served (${body.noticeShortfallDays} days' basic)`,
      amountPaisa: -proratePaisa(basic, body.noticeShortfallDays, 30),
    });
  }
  // Advances still owed come off what is left.
  const owed = addPaisa(
    paisa(0),
    ...(await repository.openAdvances(database, [employee.id])).map((advance) =>
      subtractPaisa(paisa(advance.amountPaisa), paisa(advance.recoveredPaisa)),
    ),
  );
  const room = payTotals(lines).netPaisa;
  const recover = Math.min(owed, Math.max(room, 0));
  if (recover > 0) {
    lines.push({
      code: "advance",
      label:
        recover < owed
          ? `Advances outstanding (${formatBDT(paisa(recover))} of ${formatBDT(owed)})`
          : "Advances outstanding",
      amountPaisa: -recover,
    });
  }
  return { lines, serviceYears };
}

/** Prepares the final settlement. Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: z.output<typeof createSettlementBodySchema>,
): Promise<{ settlement: FinalSettlementDto; created: boolean }> {
  const existing = await repository.findSettlement(db, body.id);
  if (existing) {
    if (!isBranchVisible(context, existing.branchId)) throw idTaken();
    if (existing.employeeId !== body.employeeId || existing.leftOn !== body.leftOn) {
      throw conflictError(
        CONFLICT_REASONS.ID_MISMATCH,
        "A different settlement already has this id",
      );
    }
    return { settlement: await get(context, existing.id), created: false };
  }
  if (body.noticePayDays > 0 && body.separationType !== "termination") {
    throw invalid("noticePayDays", "Pay in lieu of notice is for a termination");
  }
  if (body.noticeShortfallDays > 0 && body.separationType !== "resignation") {
    throw invalid("noticeShortfallDays", "Notice owed by the worker is for a resignation");
  }
  const employee = await hrRepository.findEmployee(db, body.employeeId);
  if (!employee || !isBranchVisible(context, employee.branchId)) throw notFound("Employee");
  if (employee.status === "separated") {
    throw blocked(`${employee.name} has already left`);
  }
  if (await repository.liveSettlementOf(db, employee.id)) {
    throw blocked(`${employee.name} already has a final settlement`);
  }
  const today = businessDateOf(new Date());
  if (body.leftOn > today) throw invalid("leftOn", "Settle once the last day has come");
  if (body.leftOn < employee.joinedOn) throw invalid("leftOn", "Before the employee joined");
  const { lines, serviceYears } = await dues(db, employee, body);
  const totals = payTotals(lines);
  const dueDays = await statutoryValue("labour.finalDuesWorkingDays", body.leftOn);
  const payByOn = await deadline(db, body.leftOn, dueDays);
  try {
    await db.transaction(async (tx) => {
      await repository.insertSettlement(
        tx,
        {
          id: body.id,
          employeeId: employee.id,
          branchId: employee.branchId,
          separationType: body.separationType,
          leftOn: body.leftOn,
          serviceYears,
          ...totals,
          payByOn,
          note: body.note,
          createdBy: context.actor.id,
        },
        lines.map((line) => ({ id: newId(), settlementId: body.id, ...line })),
      );
      await audit.record(tx, context, {
        action: "settlement.prepared",
        entityType: "final_settlement",
        entityId: body.id,
        branchId: employee.branchId,
        after: {
          employeeId: employee.id,
          separationType: body.separationType,
          leftOn: body.leftOn,
          serviceYears,
          ...totals,
          payByOn,
        },
      });
    });
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION)) {
      throw blocked(`${employee.name} already has a final settlement`);
    }
    throw error;
  }
  return { settlement: await get(context, body.id), created: true };
}

async function lockVisible(tx: Tx, context: AuthedContext, id: string): Promise<SettlementRow> {
  const row = await repository.lockSettlement(tx, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Final settlement");
  return row;
}

function wrongState(row: SettlementRow, wanted: string): AppError {
  return ruleError(
    BUSINESS_RULES.PAYROLL_STATE,
    `The settlement is ${row.status}; it must be ${wanted}`,
    { status: row.status },
  );
}

export async function cancel(context: AuthedContext, id: string): Promise<FinalSettlementDto> {
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    if (row.status !== "draft") throw wrongState(row, "draft");
    await repository.updateSettlement(tx, id, { status: "cancelled" });
    await audit.record(tx, context, {
      action: "settlement.cancelled",
      entityType: "final_settlement",
      entityId: id,
      branchId: row.branchId,
      before: { status: "draft" },
      after: { status: "cancelled" },
    });
  });
  return get(context, id);
}

/** Posts the dues and records the separation on the employee. */
export async function approve(context: AuthedContext, id: string): Promise<FinalSettlementDto> {
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    if (row.status !== "draft") throw wrongState(row, "draft");
    await assertNotOwnDocument(tx, context, {
      makers: [row.createdBy],
      rule: BUSINESS_RULES.SELF_APPROVAL,
      message: "Someone else approves the settlement you prepared",
      entityType: "final_settlement",
      entityId: id,
      branchId: row.branchId,
    });
    const employee = await hrRepository.lockEmployee(tx, row.employeeId);
    if (!employee) throw notFound("Employee");
    if (employee.status === "separated") throw blocked(`${employee.name} has already left`);
    const periods = await repository.payrollPeriodsOf(tx, employee.id);
    if (periods.some((period) => period.status === "draft")) {
      throw blocked(`${employee.name} is in a payroll run still in draft; finish or cancel it`);
    }
    const lines = await repository.linesOfSettlements(tx, [id]);
    const advance = sumOf(lines, ["advance"]);
    const shortfall = sumOf(lines, ["notice_shortfall"]);
    const other = sumOf(lines, ["deduction", "adjustment_deduction"]);
    const journalEntryId = await posting.post(tx, context, {
      sourceType: "final_settlement",
      sourceId: id,
      businessDate: row.leftOn,
      branchId: row.branchId,
      memo: `Final settlement ${employee.code} ${employee.name}`,
      lines: [
        { account: "salaries", debitPaisa: row.grossPaisa },
        { account: "staff_advances", creditPaisa: advance },
        { account: "other_income", creditPaisa: shortfall },
        { account: "payroll_deductions", creditPaisa: other },
        { account: "salaries_payable", creditPaisa: row.netPaisa },
      ],
    });
    if (advance > 0) await recoverAdvances(tx, employee.id, advance);
    await hrRepository.updateEmployee(tx, employee.id, {
      status: "separated",
      leftOn: row.leftOn,
      separationType: row.separationType,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await repository.updateSettlement(tx, id, {
      status: "approved",
      journalEntryId,
      approvedAt: new Date(),
      approvedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "settlement.approved",
      entityType: "final_settlement",
      entityId: id,
      branchId: row.branchId,
      before: { status: "draft", employeeStatus: employee.status },
      after: {
        status: "approved",
        employeeStatus: "separated",
        leftOn: row.leftOn,
        separationType: row.separationType,
        netPaisa: row.netPaisa,
      },
    });
  });
  return get(context, id);
}

export async function pay(
  context: AuthedContext,
  id: string,
  body: z.output<typeof settlementPaymentBodySchema>,
): Promise<FinalSettlementDto> {
  const today = businessDateOf(new Date());
  const paidOn = body.paidOn ?? today;
  if (paidOn > today) throw invalid("paidOn", "A payment cannot be dated in the future");
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    if (row.status !== "approved") throw wrongState(row, "approved");
    if (paidOn < row.leftOn) throw invalid("paidOn", "Before the last day of service");
    const account = await usableAccount(tx, body.cashAccountId, row.branchId, {
      allowTill: false,
    });
    if (row.netPaisa > 0) {
      await payOut(tx, {
        account,
        branchId: row.branchId,
        amountPaisa: row.netPaisa,
        actorId: context.actor.id,
        refType: "final_settlement",
        refId: id,
        reason: "Final settlement",
      });
      await posting.post(tx, context, {
        sourceType: "final_settlement_payment",
        sourceId: id,
        businessDate: paidOn,
        branchId: row.branchId,
        memo: "Final settlement paid",
        lines: [
          { account: "salaries_payable", debitPaisa: row.netPaisa },
          {
            account: { id: account.ledgerAccountId },
            creditPaisa: row.netPaisa,
            branchId: account.branchId,
          },
        ],
      });
    }
    await repository.updateSettlement(tx, id, {
      status: "paid",
      paidAt: new Date(),
      paymentRef: body.reference,
    });
    await audit.record(tx, context, {
      action: "settlement.paid",
      entityType: "final_settlement",
      entityId: id,
      branchId: row.branchId,
      before: { status: "approved" },
      after: {
        status: "paid",
        cashAccountId: account.id,
        amountPaisa: row.netPaisa,
        paidOn,
        reference: body.reference,
      },
    });
  });
  return get(context, id);
}
