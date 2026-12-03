/**
 * Works out one employee's pay for a month (HRM-06, HRM-07, D-145): the salary structure in force
 * at the end of the period, prorated to the days employed; overtime from approved attendance;
 * absence (rostered shift days with no attendance and no leave) and unpaid leave against basic;
 * fixed deductions; a festival bonus when the run pays one. Advance recovery is the caller's (it
 * needs the net). Shared by payroll runs and final settlements.
 */
import {
  addBusinessDays,
  addPaisa,
  completedServiceMonths,
  daysInclusive,
  overtimePay,
  paisa,
  proratePaisa,
  structureOn,
  lineAmount,
  milliQty,
  salaryTax,
  subtractPaisa,
  type Paisa,
  type SalaryTaxParams,
  type PayLineCode,
  type SalaryComponent,
  type SettingValue,
} from "@supershop/shared";
import type { DbOrTx } from "../../db/client";
import { statutoryValue } from "../statutory/statutory.service";
import * as hrRepository from "./hr.repository";
import type { EmployeeRow } from "./hr.repository";
import * as repository from "./payroll.repository";
import * as timeRepository from "./time.repository";

/** A month counted as 30 days by the ÷ 30 absence methods. */
const ABSENCE_MONTH_DAYS = 30;

export interface PayLine {
  readonly code: PayLineCode;
  readonly label: string;
  readonly amountPaisa: number;
}

export interface PayResult {
  readonly lines: PayLine[];
  /** In half days. */
  readonly workedHalfDays: number;
  readonly absentHalfDays: number;
  readonly overtimeMinutes: number;
  readonly pendingAttendance: number;
  readonly basicPaisa: Paisa;
  /** Gross of the structure in force (not prorated); for leave encashment. */
  readonly structureGrossPaisa: Paisa;
  /** Days employed in the period (for prorating the month's tax). */
  readonly employedDays: number;
}

const COMPONENT_LABELS: Readonly<Record<Exclude<SalaryComponent, "deduction">, string>> = {
  basic: "Basic",
  house_rent: "House rent",
  medical: "Medical",
  conveyance: "Conveyance",
  other: "Other allowance",
};

export interface PayRules {
  readonly weeklyHours: number;
  readonly overtimeRateBp: number;
  readonly bonusesPerYear: number;
  readonly bonusMinServiceMonths: number;
  /** HRM-17: income tax on salaries in force on the period's last day. */
  readonly tax: SalaryTaxParams;
}

export async function payRules(database: DbOrTx, onDate: string): Promise<PayRules> {
  const [weeklyHours, overtimeRateBp, bonusesPerYear, bonusMinServiceMonths] = await Promise.all([
    statutoryValue("labour.weeklyHours", onDate, database),
    statutoryValue("labour.overtimeRateBp", onDate, database),
    statutoryValue("labour.festivalBonusesPerYear", onDate, database),
    statutoryValue("labour.festivalBonusMinServiceMonths", onDate, database),
  ]);
  return {
    weeklyHours,
    overtimeRateBp,
    bonusesPerYear,
    bonusMinServiceMonths,
    tax: await salaryTaxParams(database, onDate),
  };
}

/** HRM-17: the statutory salary-tax figures in force on a day. */
export async function salaryTaxParams(database: DbOrTx, onDate: string): Promise<SalaryTaxParams> {
  const value = (key: Parameters<typeof statutoryValue>[0]) =>
    statutoryValue(key, onDate, database);
  const slabs = await Promise.all(
    ([1, 2, 3, 4, 5] as const).map(async (n) => ({
      widthPaisa: await value(`tax.slab${n}WidthPaisa`),
      rateBp: await value(`tax.slab${n}RateBp`),
    })),
  );
  return {
    exemptShareBp: await value("tax.salaryExemptShareBp"),
    exemptCapPaisa: await value("tax.salaryExemptCapPaisa"),
    thresholdPaisa: await value("tax.thresholdPaisa"),
    thresholdWomenPaisa: await value("tax.thresholdWomenPaisa"),
    slabs,
    topRateBp: await value("tax.topRateBp"),
    rebateRateBp: await value("tax.rebateRateBp"),
    rebateInvestmentRateBp: await value("tax.rebateInvestmentRateBp"),
    rebateCapPaisa: await value("tax.rebateCapPaisa"),
    minimumTaxPaisa: await value("tax.minimumTaxPaisa"),
  };
}

/**
 * HRM-17: the month's income tax for an employee — the year's tax at the salary in force (twelve
 * months plus the year's festival bonuses), spread evenly, prorated to the days employed; a fixed
 * monthly amount instead when the employee's return sets one; never more than is left of the net.
 */
export function incomeTaxLine(input: {
  readonly employee: EmployeeRow;
  readonly pay: PayResult;
  readonly rules: PayRules;
  readonly periodDays: number;
  readonly netLeftPaisa: number;
}): PayLine | null {
  const { employee, pay, rules } = input;
  if (employee.taxMode === "none") return null;
  let monthly: Paisa;
  if (employee.taxMode === "fixed") {
    monthly = paisa(employee.taxFixedMonthlyPaisa ?? 0);
  } else {
    const annual = addPaisa(
      lineAmount(pay.structureGrossPaisa, milliQty(12_000)),
      lineAmount(pay.basicPaisa, milliQty(rules.bonusesPerYear * 1000)),
    );
    monthly = paisa(
      salaryTax({
        annualIncomePaisa: annual,
        female: employee.gender === "female",
        investmentPaisa: employee.taxInvestmentPaisa,
        params: rules.tax,
      }).monthlyPaisa,
    );
  }
  const due =
    pay.employedDays >= input.periodDays
      ? monthly
      : proratePaisa(monthly, pay.employedDays, input.periodDays);
  const amount = Math.min(due, Math.max(0, input.netLeftPaisa));
  return amount > 0
    ? { code: "income_tax", label: "Income tax (TDS)", amountPaisa: -amount }
    : null;
}

export type Structures = Awaited<ReturnType<typeof hrRepository.structuresOf>>;

/** Everything the calculation reads for a set of employees over a period, in four queries. */
export async function payInputs(
  database: DbOrTx,
  employeeIds: readonly string[],
  from: string,
  to: string,
) {
  const [structures, attendance, rosters, leave, holidays, maternity] = await Promise.all([
    hrRepository.structuresOf(database, employeeIds),
    repository.attendanceBetween(database, employeeIds, from, to),
    employeeIds.length === 0
      ? Promise.resolve([])
      : timeRepository.rosterBetween(database, { employeeIds, from, to }),
    repository.approvedLeaveBetween(database, employeeIds, from, to),
    timeRepository.holidaysBetween(database, from, to),
    repository.maternityBetween(database, employeeIds, from, to),
  ]);
  return {
    structures,
    attendance,
    rosters: rosters.map((row) => row.roster),
    leave,
    holidays,
    maternity,
  };
}
export type PayInputs = Awaited<ReturnType<typeof payInputs>>;

function halfDaysText(halfDays: number): string {
  const days = halfDays / 2;
  return `${days} day${days === 1 ? "" : "s"}`;
}

/**
 * One employee's pay for the period `from`…`to` (a calendar month of `periodDays` days), counting
 * service only up to `until` (the last day, for a final settlement). Null when there is no salary
 * structure in force or no day employed.
 */
export function computePay(input: {
  readonly employee: EmployeeRow;
  /** D-159 (Q-HR2): the employee's branch's `hr.absenceDeductionMethod`. */
  readonly absenceMethod: SettingValue<"hr.absenceDeductionMethod">;
  readonly inputs: PayInputs;
  readonly from: string;
  readonly to: string;
  readonly until: string;
  readonly periodDays: number;
  readonly rules: PayRules;
  readonly festivalBonus: boolean;
  readonly bonusesThisYear: number;
}): PayResult | null {
  const { employee, inputs, rules } = input;
  const start = employee.joinedOn > input.from ? employee.joinedOn : input.from;
  const end = input.until < input.to ? input.until : input.to;
  if (end < start) return null;
  const structure = structureOn(
    inputs.structures.filter((row) => row.employeeId === employee.id),
    end,
  );
  if (!structure) return null;
  const employedDays = daysInclusive(start, end);
  const prorate = (amount: number) =>
    employedDays >= input.periodDays
      ? paisa(amount)
      : proratePaisa(paisa(amount), employedDays, input.periodDays);

  const lines: PayLine[] = [];
  let basic = paisa(0);
  let structureGross = paisa(0);
  for (const component of structure.components) {
    if (component.component === "deduction") continue;
    structureGross = addPaisa(structureGross, paisa(component.amountPaisa));
    if (component.component === "basic") basic = paisa(component.amountPaisa);
    lines.push({
      code: component.component,
      label:
        component.component === "other"
          ? (component.label ?? COMPONENT_LABELS.other)
          : COMPONENT_LABELS[component.component],
      amountPaisa: prorate(component.amountPaisa),
    });
  }

  // Days: holidays are never absence; approved leave covers a day (unpaid leave costs basic).
  const holidays = new Set(
    inputs.holidays
      .filter((row) => row.branchId === null || row.branchId === employee.branchId)
      .map((row) => row.date),
  );
  const shifts = new Set(
    inputs.rosters
      .filter((row) => row.employeeId === employee.id && !row.isDayOff)
      .map((row) => row.workDate),
  );
  const attendanceByDay = new Map(
    inputs.attendance
      .filter((row) => row.employeeId === employee.id)
      .map((row) => [row.workDate, row]),
  );
  const leaveByDay = new Map<string, { paid: boolean; half: boolean }>();
  for (const request of inputs.leave.filter((row) => row.employeeId === employee.id)) {
    const half = Number(request.days) === 0.5;
    for (let day = request.fromDate; day <= request.toDate; day = addBusinessDays(day, 1)) {
      leaveByDay.set(day, { paid: request.isPaid, half });
    }
  }
  // HRM-15: maternity leave days are leave (never absence); the benefit replaces their salary.
  const maternityDays: { date: string; dailyRatePaisa: number; eligible: boolean }[] = [];
  for (const leave of inputs.maternity.filter((row) => row.employeeId === employee.id)) {
    for (let day = start; day <= end; day = addBusinessDays(day, 1)) {
      if (day < leave.startsOn || day > leave.endsOn) continue;
      leaveByDay.set(day, { paid: true, half: false });
      maternityDays.push({
        date: day,
        dailyRatePaisa: leave.dailyRatePaisa,
        eligible: leave.benefitEligible,
      });
    }
  }
  let workedHalf = 0;
  let absentHalf = 0;
  let unpaidHalf = 0;
  let overtimeMinutes = 0;
  let pending = 0;
  for (let day = start; day <= end; day = addBusinessDays(day, 1)) {
    const record = attendanceByDay.get(day);
    if (record?.status === "pending") pending += 1;
    if (record && (record.status === "present" || record.status === "late")) {
      overtimeMinutes += record.overtimeMinutes;
    }
    if (holidays.has(day)) continue;
    const leave = leaveByDay.get(day);
    if (leave && !leave.paid) unpaidHalf += leave.half ? 1 : 2;
    if (!shifts.has(day)) continue;
    const present =
      record !== undefined &&
      (record.status === "present" || record.status === "late" || record.status === "pending");
    if (present) workedHalf += 2;
    else if (!leave) absentHalf += 2;
  }
  // Without a roster nothing can be called absence: every employed day counts as worked.
  if (shifts.size === 0) workedHalf = Math.max(0, employedDays * 2 - unpaidHalf);

  const overtime = overtimePay({
    basicPaisa: basic,
    overtimeMinutes,
    rateBp: rules.overtimeRateBp,
    weeklyHours: rules.weeklyHours,
  });
  if (overtime > 0) {
    const hours = Math.floor(overtimeMinutes / 60);
    const minutes = String(overtimeMinutes % 60).padStart(2, "0");
    lines.push({
      code: "overtime",
      label: `Overtime (${hours}:${minutes} h)`,
      amountPaisa: overtime,
    });
  }
  if (
    input.festivalBonus &&
    basic > 0 &&
    input.bonusesThisYear < rules.bonusesPerYear &&
    completedServiceMonths(employee.joinedOn, input.to) >= rules.bonusMinServiceMonths
  ) {
    lines.push({ code: "festival_bonus", label: "Festival bonus", amountPaisa: basic });
  }

  // Absence and unpaid leave reduce gross, never below nothing.
  let earned = addPaisa(paisa(0), ...lines.map((line) => paisa(line.amountPaisa)));
  const cut = (code: "absence" | "unpaid_leave", label: string, halfDays: number) => {
    if (halfDays === 0) return;
    const wanted =
      input.absenceMethod === "basic_days_in_month"
        ? proratePaisa(basic, halfDays, input.periodDays * 2)
        : proratePaisa(
            input.absenceMethod === "gross_30" ? structureGross : basic,
            halfDays,
            ABSENCE_MONTH_DAYS * 2,
          );
    const amount = wanted < earned ? wanted : earned;
    if (amount === 0) return;
    lines.push({ code, label, amountPaisa: -amount });
    earned = subtractPaisa(earned, amount);
  };
  if (maternityDays.length > 0) {
    // The month's salary for the leave days gives way to the benefit for them.
    const wanted = proratePaisa(structureGross, maternityDays.length, input.periodDays);
    const amount = wanted < earned ? wanted : earned;
    if (amount > 0) {
      lines.push({
        code: "maternity_leave",
        label: `Maternity leave (${maternityDays.length} days)`,
        amountPaisa: -amount,
      });
      earned = subtractPaisa(earned, amount);
    }
    const eligible = maternityDays.filter((day) => day.eligible);
    const benefit = addPaisa(paisa(0), ...eligible.map((day) => paisa(day.dailyRatePaisa)));
    if (benefit > 0) {
      lines.push({
        code: "maternity_benefit",
        label: `Maternity benefit (${eligible.length} days)`,
        amountPaisa: benefit,
      });
      earned = addPaisa(earned, benefit);
    }
  }
  cut("absence", `Absence (${halfDaysText(absentHalf)})`, absentHalf);
  cut("unpaid_leave", `Unpaid leave (${halfDaysText(unpaidHalf)})`, unpaidHalf);

  for (const component of structure.components) {
    if (component.component !== "deduction") continue;
    const amount = prorate(component.amountPaisa);
    if (amount > 0) {
      lines.push({
        code: "deduction",
        label: component.label ?? "Deduction",
        amountPaisa: -amount,
      });
    }
  }
  return {
    lines,
    workedHalfDays: workedHalf,
    absentHalfDays: absentHalf,
    overtimeMinutes,
    pendingAttendance: pending,
    basicPaisa: basic,
    structureGrossPaisa: structureGross,
    employedDays,
  };
}
