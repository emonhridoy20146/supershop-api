/**
 * Statutory pay (task 6.E8, D-154).
 *
 * - HRM-15 maternity: a woman's leave of `labour.maternityLeaveDays` (120) from a start up to
 *   eight weeks before the expected birth. The benefit's daily rate is fixed when the leave is
 *   recorded (Labour Act s. 48): the gross of her approved payslips of the three months before the
 *   notice ÷ the days she worked in them; without payslips, her salary in force × 3 ÷ the calendar
 *   days of those months. No benefit below `labour.maternityMinServiceMonths` of service or with
 *   `labour.maternityMaxLivingChildren` or more living children (the leave stays, unpaid). Payroll
 *   pays the benefit for each month's leave days in place of the salary for them.
 * - HRM-17 salary tax: per employee `slab` (worked out by payroll from the statutory rates),
 *   `fixed` (a monthly amount from the employee's own return) or `none`; withheld in each run
 *   (Dr salaries / Cr income tax withheld 2520) and deposited per month by challan by the 15th of
 *   the next month (Dr 2520 / Cr the bank). Certificates per employee and tax year.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  addBusinessDays,
  addPaisa,
  businessDateOf,
  completedServiceMonths,
  daysInclusive,
  formatBDT,
  lineAmount,
  maternityDailyRate,
  maternityEndsOn,
  milliQty,
  paisa,
  periodBounds,
  salaryTax,
  salaryTotals,
  structureOn,
  withholdingDepositDue,
  type MaternityLeaveDto,
  type MaternityStatus,
  type SalaryTaxCertificateDto,
  type SalaryTaxMonthDto,
  type SalaryTaxProfileDto,
  type createMaternityLeaveBodySchema,
  type depositSalaryTaxBodySchema,
  type maternityListQuerySchema,
  type salaryTaxProfileBodySchema,
} from "@supershop/shared";
import { eq } from "drizzle-orm";
import type { z } from "zod";
import { db } from "../../db/client";
import { employees } from "../../db/schema";
import { AppError, conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import { PdfLayout } from "../../lib/pdf-layout";
import type { AuthedContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { isBranchVisible } from "../inventory/scope";
import { sellerIdentity } from "../org/seller-identity";
import * as cashRepository from "../payments/cash-accounts.repository";
import { payOut, usableAccount } from "../payments/cash-out";
import { userRefs } from "../purchasing/common";
import { statutoryValue } from "../statutory/statutory.service";
import * as hrRepository from "./hr.repository";
import type { EmployeeRow } from "./hr.repository";
import { salaryTaxParams } from "./pay-calc";
import * as repository from "./statutory-pay.repository";
import type { MaternityRow } from "./statutory-pay.repository";

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

async function visibleEmployee(context: AuthedContext, id: string): Promise<EmployeeRow> {
  const row = await hrRepository.findEmployee(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Employee");
  return row;
}

function monthBefore(period: string, back: number): string {
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7)) - 1 - back;
  return new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 7);
}

async function structureGrossOn(employeeId: string, date: string): Promise<number> {
  const structure = structureOn(await hrRepository.structuresOf(db, [employeeId]), date);
  return structure ? salaryTotals(structure.components).grossPaisa : 0;
}

// HRM-15 ----------------------------------------------------------------------------------------

function maternityStatus(row: MaternityRow, today: string): MaternityStatus {
  if (row.cancelled) return "cancelled";
  if (today < row.startsOn) return "planned";
  return today > row.endsOn ? "completed" : "on_leave";
}

async function maternityDtos(rows: readonly MaternityRow[]): Promise<MaternityLeaveDto[]> {
  const today = businessDateOf(new Date());
  const people = new Map<string, EmployeeRow>();
  for (const row of rows) {
    if (!people.has(row.employeeId)) {
      const person = await hrRepository.findEmployee(db, row.employeeId);
      if (person) people.set(row.employeeId, person);
    }
  }
  const users = await userRefs(
    db,
    rows.map((row) => row.createdBy),
  );
  return rows.map((row) => {
    const person = people.get(row.employeeId);
    if (!person) throw notFound("Employee");
    return {
      id: row.id,
      employee: { id: person.id, code: person.code, name: person.name },
      noticeOn: row.noticeOn,
      expectedDeliveryOn: row.expectedDeliveryOn,
      deliveredOn: row.deliveredOn,
      startsOn: row.startsOn,
      endsOn: row.endsOn,
      days: row.days,
      livingChildren: row.livingChildren,
      benefitEligible: row.benefitEligible,
      ineligibleReason: row.ineligibleReason as MaternityLeaveDto["ineligibleReason"],
      basis: {
        wagesPaisa: row.basisWagesPaisa,
        daysWorked: row.basisDaysWorked,
        months: row.basisMonths,
      },
      dailyRatePaisa: row.dailyRatePaisa,
      benefitPaisa: row.benefitPaisa,
      status: maternityStatus(row, today),
      note: row.note,
      createdAt: row.createdAt.toISOString(),
      createdBy: users(row.createdBy),
    };
  });
}

export async function getMaternity(context: AuthedContext, id: string): Promise<MaternityLeaveDto> {
  const row = await repository.findMaternity(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Maternity leave");
  const [dto] = await maternityDtos([row]);
  if (!dto) throw notFound("Maternity leave");
  return dto;
}

export async function listMaternity(
  context: AuthedContext,
  query: z.output<typeof maternityListQuerySchema>,
): Promise<{ rows: MaternityLeaveDto[]; total: number }> {
  const scope = context.actor.branchIds;
  const { rows, total } = await repository.listMaternity(
    db,
    {
      branchIds: scope === "all" ? "all" : [...scope],
      branchId: query.branchId,
      employeeId: query.employeeId,
    },
    query.sort.direction,
    pageWindow(query),
  );
  const dtos = await maternityDtos(rows);
  return {
    rows: query.status ? dtos.filter((row) => row.status === query.status) : dtos,
    total,
  };
}

export async function recordMaternity(
  context: AuthedContext,
  body: z.output<typeof createMaternityLeaveBodySchema>,
): Promise<{ leave: MaternityLeaveDto; created: boolean }> {
  const existing = await repository.findMaternity(db, body.id);
  if (existing) {
    if (existing.employeeId !== body.employeeId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different leave has this id");
    }
    return { leave: await getMaternity(context, existing.id), created: false };
  }
  const employee = await visibleEmployee(context, body.employeeId);
  if (employee.gender !== "female") {
    throw ruleError(BUSINESS_RULES.MATERNITY_LEAVE, "Maternity leave is for women employees", {
      employeeId: employee.id,
    });
  }
  if (
    body.startsOn > body.expectedDeliveryOn ||
    body.startsOn < addBusinessDays(body.expectedDeliveryOn, -56)
  ) {
    throw invalid("startsOn", "Start within the eight weeks before the expected birth");
  }
  if (body.noticeOn > body.startsOn) throw invalid("noticeOn", "Notice comes before the leave");
  const [days, minService, maxChildren] = await Promise.all([
    statutoryValue("labour.maternityLeaveDays", body.startsOn),
    statutoryValue("labour.maternityMinServiceMonths", body.startsOn),
    statutoryValue("labour.maternityMaxLivingChildren", body.startsOn),
  ]);
  const endsOn = maternityEndsOn(body.startsOn, days);
  const overlapping = (await repository.maternityOf(db, employee.id)).find(
    (row) => row.startsOn <= endsOn && row.endsOn >= body.startsOn,
  );
  if (overlapping) {
    throw ruleError(BUSINESS_RULES.MATERNITY_LEAVE, "This overlaps another maternity leave", {
      maternityLeaveId: overlapping.id,
    });
  }
  const ineligibleReason =
    completedServiceMonths(employee.joinedOn, body.noticeOn) < minService
      ? "service_too_short"
      : body.livingChildren >= maxChildren
        ? "living_children"
        : null;
  // The three calendar months before the notice.
  const noticeMonth = body.noticeOn.slice(0, 7);
  const months = [3, 2, 1].map((back) => monthBefore(noticeMonth, back));
  const basis = await repository.payslipBasis(db, employee.id, months);
  let wages = basis.grossPaisa;
  let worked = basis.workedDays;
  if (basis.periods.length === 0 || worked === 0) {
    const first = months[0] ?? noticeMonth;
    const last = months[2] ?? noticeMonth;
    wages = lineAmount(paisa(await structureGrossOn(employee.id, body.noticeOn)), milliQty(3000));
    worked = daysInclusive(periodBounds(first).from, periodBounds(last).to);
  }
  const daily = maternityDailyRate(wages, worked);
  const benefit = ineligibleReason === null ? lineAmount(daily, milliQty(days * 1000)) : paisa(0);
  await db.transaction(async (tx) => {
    await repository.insertMaternity(tx, {
      id: body.id,
      employeeId: employee.id,
      branchId: employee.branchId,
      noticeOn: body.noticeOn,
      expectedDeliveryOn: body.expectedDeliveryOn,
      startsOn: body.startsOn,
      endsOn,
      days,
      livingChildren: body.livingChildren,
      benefitEligible: ineligibleReason === null,
      ineligibleReason,
      basisWagesPaisa: wages,
      basisDaysWorked: worked,
      basisMonths: basis.periods.length > 0 ? basis.periods : months,
      dailyRatePaisa: daily,
      benefitPaisa: benefit,
      note: body.note,
      createdBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "maternity.recorded",
      entityType: "maternity_leave",
      entityId: body.id,
      branchId: employee.branchId,
      after: { employeeId: employee.id, startsOn: body.startsOn, endsOn, dailyRatePaisa: daily },
    });
  });
  return { leave: await getMaternity(context, body.id), created: true };
}

/** Records the birth, or cancels a leave that has not started. */
export async function updateMaternity(
  context: AuthedContext,
  id: string,
  change: { deliveredOn: string } | { cancel: string },
): Promise<MaternityLeaveDto> {
  const today = businessDateOf(new Date());
  await db.transaction(async (tx) => {
    const row = await repository.lockMaternity(tx, id);
    if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Maternity leave");
    if (row.cancelled) {
      throw ruleError(BUSINESS_RULES.MATERNITY_LEAVE, "This leave was cancelled", {});
    }
    if ("cancel" in change) {
      if (row.startsOn <= today) {
        throw ruleError(
          BUSINESS_RULES.MATERNITY_LEAVE,
          "A leave that has begun is not cancelled",
          {},
        );
      }
      await repository.updateMaternity(tx, id, { cancelled: true, note: change.cancel });
    } else {
      if (change.deliveredOn < row.startsOn || change.deliveredOn > today) {
        throw invalid("deliveredOn", "The birth falls within the leave and not in the future");
      }
      await repository.updateMaternity(tx, id, { deliveredOn: change.deliveredOn });
    }
    await audit.record(tx, context, {
      action: "maternity.updated",
      entityType: "maternity_leave",
      entityId: id,
      branchId: row.branchId,
      after: change,
    });
  });
  return getMaternity(context, id);
}

// HRM-17 ----------------------------------------------------------------------------------------

export async function taxProfile(
  context: AuthedContext,
  employeeId: string,
): Promise<SalaryTaxProfileDto> {
  const employee = await visibleEmployee(context, employeeId);
  const today = businessDateOf(new Date());
  let estimate: SalaryTaxProfileDto["estimate"] = null;
  if (employee.taxMode === "slab") {
    const structure = structureOn(await hrRepository.structuresOf(db, [employee.id]), today);
    if (structure) {
      const totals = salaryTotals(structure.components);
      const basic = structure.components.find((row) => row.component === "basic")?.amountPaisa ?? 0;
      const bonuses = await statutoryValue("labour.festivalBonusesPerYear", today);
      estimate = salaryTax({
        annualIncomePaisa: addPaisa(
          lineAmount(totals.grossPaisa, milliQty(12_000)),
          lineAmount(paisa(basic), milliQty(bonuses * 1000)),
        ),
        female: employee.gender === "female",
        investmentPaisa: employee.taxInvestmentPaisa,
        params: await salaryTaxParams(db, today),
      });
    }
  }
  return {
    employeeId: employee.id,
    mode: employee.taxMode as SalaryTaxProfileDto["mode"],
    fixedMonthlyPaisa: employee.taxFixedMonthlyPaisa,
    investmentPaisa: employee.taxInvestmentPaisa,
    estimate,
  };
}

export async function setTaxProfile(
  context: AuthedContext,
  employeeId: string,
  body: z.output<typeof salaryTaxProfileBodySchema>,
): Promise<SalaryTaxProfileDto> {
  const employee = await visibleEmployee(context, employeeId);
  await db.transaction(async (tx) => {
    await tx
      .update(employees)
      .set({
        taxMode: body.mode,
        taxFixedMonthlyPaisa: body.mode === "fixed" ? body.fixedMonthlyPaisa : null,
        taxInvestmentPaisa: body.investmentPaisa,
        updatedAt: new Date(),
        updatedBy: context.actor.id,
      })
      .where(eq(employees.id, employeeId));
    await audit.record(tx, context, {
      action: "salary_tax.profile_set",
      entityType: "employee",
      entityId: employeeId,
      branchId: employee.branchId,
      before: {
        mode: employee.taxMode,
        fixedMonthlyPaisa: employee.taxFixedMonthlyPaisa,
        investmentPaisa: employee.taxInvestmentPaisa,
      },
      after: body,
    });
  });
  return taxProfile(context, employeeId);
}

function assertBusinessWide(context: AuthedContext): void {
  if (context.actor.branchIds !== "all") {
    throw forbidden("Salary tax is kept business-wide: you need access to every branch");
  }
}

function fiscalRange(fiscalYearStart: number) {
  return { from: `${fiscalYearStart}-07`, to: `${fiscalYearStart + 1}-06` };
}

/** HRM-17: each month's withholding, its deposit and whether it is late. */
export async function taxMonths(
  context: AuthedContext,
  fiscalYearStart: number,
): Promise<SalaryTaxMonthDto[]> {
  assertBusinessWide(context);
  const { from, to } = fiscalRange(fiscalYearStart);
  const [withheld, deposits] = await Promise.all([
    repository.taxByPeriod(db, from, to),
    repository.depositsBetween(db, from, to),
  ]);
  const today = businessDateOf(new Date());
  return withheld.map((month) => {
    const deposit = deposits.find((row) => row.period === month.period);
    const dueOn = withholdingDepositDue(periodBounds(month.period).to);
    return {
      period: month.period,
      withheldPaisa: month.withheldPaisa,
      employees: month.employees,
      dueOn,
      deposit: deposit
        ? {
            id: deposit.id,
            challanNo: deposit.challanNo,
            depositedOn: deposit.depositedOn,
            amountPaisa: deposit.amountPaisa,
          }
        : null,
      overdue: deposit ? deposit.depositedOn > dueOn : month.withheldPaisa > 0 && today > dueOn,
    };
  });
}

/** Deposits a month's withholding to the treasury (idempotent on `id`). */
export async function deposit(
  context: AuthedContext,
  body: z.output<typeof depositSalaryTaxBodySchema>,
): Promise<SalaryTaxMonthDto[]> {
  assertBusinessWide(context);
  const fiscalYearStart =
    Number(body.period.slice(5, 7)) >= 7
      ? Number(body.period.slice(0, 4))
      : Number(body.period.slice(0, 4)) - 1;
  if (await repository.findDeposit(db, body.id)) return taxMonths(context, fiscalYearStart);
  if (body.depositedOn > businessDateOf(new Date())) {
    throw invalid("depositedOn", "A deposit cannot be dated in the future");
  }
  const [month] = await repository.taxByPeriod(db, body.period, body.period);
  if (!month || month.withheldPaisa <= 0) {
    throw ruleError(
      BUSINESS_RULES.SALARY_TAX_DEPOSIT,
      `No salary tax was withheld for ${body.period}`,
      {
        period: body.period,
      },
    );
  }
  await db.transaction(async (tx) => {
    if (await repository.depositOfPeriod(tx, body.period)) {
      throw ruleError(BUSINESS_RULES.SALARY_TAX_DEPOSIT, `${body.period} was deposited already`, {
        period: body.period,
      });
    }
    // Business-wide: any bank account the caller may use, checked against its own branch.
    const [found] = await cashRepository.lockAccounts(tx, [body.cashAccountId]);
    if (!found) throw notFound("Cash account");
    const account = await usableAccount(tx, body.cashAccountId, found.branchId ?? "", {
      allowTill: false,
    });
    if (account.type !== "bank") {
      throw ruleError(BUSINESS_RULES.PAYMENT_ACCOUNT_INVALID, "Deposit tax from a bank account", {
        field: "cashAccountId",
      });
    }
    await payOut(tx, {
      account,
      branchId: account.branchId ?? context.branchId ?? "",
      amountPaisa: month.withheldPaisa,
      actorId: context.actor.id,
      refType: "salary_tax_deposit",
      refId: body.id,
      reason: `Salary tax ${body.period}, challan ${body.challanNo}`,
    });
    const journalEntryId = await posting.post(tx, context, {
      sourceType: "salary_tax_deposit",
      sourceId: body.id,
      businessDate: body.depositedOn,
      branchId: account.branchId,
      memo: `Salary tax ${body.period} (challan ${body.challanNo})`,
      lines: [
        { account: "salary_tax_payable", debitPaisa: month.withheldPaisa },
        { account: { id: account.ledgerAccountId }, creditPaisa: month.withheldPaisa },
      ],
    });
    await repository.insertDeposit(tx, {
      id: body.id,
      period: body.period,
      amountPaisa: month.withheldPaisa,
      challanNo: body.challanNo,
      cashAccountId: account.id,
      depositedOn: body.depositedOn,
      journalEntryId,
      createdBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "salary_tax.deposited",
      entityType: "salary_tax_deposit",
      entityId: body.id,
      branchId: account.branchId,
      after: { ...body, amountPaisa: month.withheldPaisa },
    });
  });
  return taxMonths(context, fiscalYearStart);
}

/** An employee's tax deducted in a tax year, month by month, with the challans. */
export async function certificate(
  context: AuthedContext,
  employeeId: string,
  fiscalYearStart: number,
): Promise<SalaryTaxCertificateDto> {
  const employee = await visibleEmployee(context, employeeId);
  const { from, to } = fiscalRange(fiscalYearStart);
  const [months, deposits] = await Promise.all([
    repository.employeeTaxMonths(db, employee.id, from, to),
    repository.depositsBetween(db, from, to),
  ]);
  const rows = months.map((month) => {
    const paid = deposits.find((row) => row.period === month.period);
    return {
      ...month,
      challanNo: paid?.challanNo ?? null,
      depositedOn: paid?.depositedOn ?? null,
    };
  });
  return {
    employee: { id: employee.id, code: employee.code, name: employee.name, tin: employee.tin },
    fiscalYearStart,
    months: rows,
    totalGrossPaisa: addPaisa(paisa(0), ...rows.map((row) => paisa(row.grossPaisa))),
    totalTaxPaisa: addPaisa(paisa(0), ...rows.map((row) => paisa(row.taxPaisa))),
  };
}

export async function certificatePdf(
  context: AuthedContext,
  employeeId: string,
  fiscalYearStart: number,
): Promise<{ bytes: Buffer; fileName: string }> {
  const data = await certificate(context, employeeId, fiscalYearStart);
  const employee = await visibleEmployee(context, employeeId);
  const identity = await sellerIdentity(db, employee.branchId);
  const name = identity.legalName ?? identity.name;
  const title = "Certificate of tax deducted from salary";
  const layout = new PdfLayout(title, name);
  layout.header({
    businessName: name,
    businessLines: [identity.address, identity.tin ? `TIN ${identity.tin}` : null],
    title: title.toUpperCase(),
    subtitleLines: [`Income year ${fiscalYearStart}–${String(fiscalYearStart + 1).slice(2)}`],
  });
  layout.blocks([
    {
      label: "Employee",
      lines: [
        `${data.employee.name} (${data.employee.code})`,
        data.employee.tin ? `TIN ${data.employee.tin}` : null,
      ],
    },
  ]);
  layout.table(
    "Month by month",
    [
      { label: "Month", share: 0.2, align: "left" },
      { label: "Gross salary", share: 0.22, align: "right" },
      { label: "Tax deducted", share: 0.2, align: "right" },
      { label: "Challan", share: 0.22, align: "left" },
      { label: "Deposited", share: 0.16, align: "left" },
    ],
    data.months.map((row) => [
      row.period,
      formatBDT(paisa(row.grossPaisa)),
      formatBDT(paisa(row.taxPaisa)),
      row.challanNo ?? "",
      row.depositedOn ?? "",
    ]),
    "No salary in this income year.",
  );
  layout.pairs([
    ["Total salary", formatBDT(paisa(data.totalGrossPaisa))],
    ["Total tax deducted", formatBDT(paisa(data.totalTaxPaisa))],
  ]);
  layout.signatures(["Authorised signature"]);
  const bytes = await layout.finish(`${name} · ${title} · ${data.employee.code}`);
  return { bytes, fileName: `salary-tax-${data.employee.code}-${fiscalYearStart}.pdf` };
}
