/**
 * People and payroll (HRM-01…19, phase 6; task 6.2): employees and their structure, rosters,
 * attendance, leave, holidays, payroll runs and payslips, advances, commissions, statutory
 * consents and the harassment complaint register.
 */
import {
  ATTENDANCE_SOURCES,
  COMMISSION_BASES,
  type CommissionRule,
  ATTENDANCE_STATUSES,
  EMPLOYEE_GENDERS,
  EMPLOYEE_STATUSES,
  FINAL_SETTLEMENT_STATUSES,
  HR_CASE_STATUSES,
  LEAVE_REQUEST_STATUSES,
  PAYROLL_RUN_STATUSES,
  SALARY_COMPONENTS,
  SALARY_PAYMENT_METHODS,
  SEPARATION_TYPES,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  time,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { cashAccounts, journalEntries } from "./accounting";
import { createdAt, id, paisaColumn, restrict, timestamptz, updatedAt } from "./columns";
import { files } from "./files";
import { branches } from "./org";
import { users } from "./users";

export const commissionBasis = pgEnum("commission_basis", COMMISSION_BASES);

export const employeeStatus = pgEnum("employee_status", EMPLOYEE_STATUSES);
export const employeeGender = pgEnum("employee_gender", EMPLOYEE_GENDERS);
export const salaryComponent = pgEnum("salary_component", SALARY_COMPONENTS);
export const attendanceSource = pgEnum("attendance_source", ATTENDANCE_SOURCES);
export const attendanceStatus = pgEnum("attendance_status", ATTENDANCE_STATUSES);
export const leaveRequestStatus = pgEnum("leave_request_status", LEAVE_REQUEST_STATUSES);
export const payrollRunStatus = pgEnum("payroll_run_status", PAYROLL_RUN_STATUSES);
export const salaryPaymentMethod = pgEnum("salary_payment_method", SALARY_PAYMENT_METHODS);
export const separationType = pgEnum("separation_type", SEPARATION_TYPES);
export const hrCaseStatus = pgEnum("hr_case_status", HR_CASE_STATUSES);

export const departments = pgTable(
  "departments",
  {
    id: id(),
    name: text().notNull(),
    isActive: boolean().notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("departments_name_uq").on(sql`lower(${t.name})`)],
);

export const designations = pgTable(
  "designations",
  {
    id: id(),
    name: text().notNull(),
    grade: text(),
    isActive: boolean().notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("designations_name_uq").on(sql`lower(${t.name})`)],
);

/** HRM-01. Personal data is sensitive: only `employee.view` reads it, salaries need more. */
export const employees = pgTable(
  "employees",
  {
    id: id(),
    code: text().notNull().unique("employees_code_uq"),
    /** The staff account (for POS clock-in and self-service); null for staff without one. */
    userId: uuid().references(() => users.id, restrict),
    name: text().notNull(),
    gender: employeeGender(),
    dateOfBirth: date({ mode: "string" }),
    phone: text(),
    email: text(),
    nidNo: text(),
    address: text(),
    emergencyContact: jsonb().$type<{ name: string; phone: string; relation: string } | null>(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    departmentId: uuid().references(() => departments.id, restrict),
    designationId: uuid().references(() => designations.id, restrict),
    joinedOn: date({ mode: "string" }).notNull(),
    leftOn: date({ mode: "string" }),
    separationType: separationType(),
    status: employeeStatus().notNull().default("active"),
    /** HRM-08 */
    paymentMethod: salaryPaymentMethod().notNull().default("cash"),
    bankName: text(),
    /** 06 §12a (D-232): sealed with AES-256-GCM (`lib/secret-box`, purpose `hr.bank-account`). */
    bankAccountNoEnc: text(),
    mfsProvider: text(),
    /** Sealed like the bank account (purpose `hr.mfs-number`). */
    mfsNumberEnc: text(),
    /** Plain values from before D-232; the migrator seals and empties them, a later release drops them. */
    legacyBankAccountNo: text("bank_account_no"),
    legacyMfsNumber: text("mfs_number"),
    tin: text(),
    /** HRM-17 (D-154): how salary tax is withheld (`slab`, `fixed`, `none`). */
    taxMode: text().notNull().default("slab"),
    taxFixedMonthlyPaisa: paisaColumn(),
    /** The year's eligible investment declared, for the rebate. */
    taxInvestmentPaisa: paisaColumn().notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    check("employees_tax_mode_ck", sql`${t.taxMode} in ('slab', 'fixed', 'none')`),
    check(
      "employees_sealed_ck",
      sql`(${t.legacyBankAccountNo} is null or ${t.bankAccountNoEnc} is null) and (${t.legacyMfsNumber} is null or ${t.mfsNumberEnc} is null)`,
    ),
    uniqueIndex("employees_user_uq")
      .on(t.userId)
      .where(sql`${t.userId} is not null`),
    index("employees_branch_status_idx").on(t.branchId, t.status),
    index("employees_department_id_idx").on(t.departmentId),
    index("employees_designation_id_idx").on(t.designationId),
    index("employees_created_by_idx").on(t.createdBy),
    index("employees_updated_by_idx").on(t.updatedBy),
    check(
      "employees_separation_ck",
      sql`(${t.status} = 'separated') = (${t.leftOn} is not null and ${t.separationType} is not null)`,
    ),
    check("employees_left_ck", sql`${t.leftOn} is null or ${t.leftOn} >= ${t.joinedOn}`),
  ],
);

/** HRM-01: an employee's documents (appointment letter, NID copy, certificates). */
export const employeeDocuments = pgTable(
  "employee_documents",
  {
    id: id(),
    employeeId: uuid()
      .notNull()
      .references(() => employees.id, restrict),
    title: text().notNull(),
    fileId: uuid()
      .notNull()
      .references(() => files.id, restrict),
    expiresOn: date({ mode: "string" }),
    uploadedAt: timestamptz().notNull().defaultNow(),
    uploadedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("employee_documents_employee_idx").on(t.employeeId),
    index("employee_documents_file_id_idx").on(t.fileId),
    index("employee_documents_uploaded_by_idx").on(t.uploadedBy),
  ],
);

/** HRM-02: the salary from a date; its components below. */
export const salaryStructures = pgTable(
  "salary_structures",
  {
    id: id(),
    employeeId: uuid()
      .notNull()
      .references(() => employees.id, restrict),
    effectiveFrom: date({ mode: "string" }).notNull(),
    note: text(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("salary_structures_uq").on(t.employeeId, t.effectiveFrom),
    index("salary_structures_created_by_idx").on(t.createdBy),
  ],
);

export const salaryComponents = pgTable(
  "salary_components",
  {
    id: id(),
    structureId: uuid()
      .notNull()
      .references(() => salaryStructures.id, restrict),
    component: salaryComponent().notNull(),
    label: text(),
    /** 06 §12a (D-232): the amount in paisa as text, sealed (purpose `hr.salary-amount`). */
    amountEnc: text(),
    /** The plain amount from before D-232; the migrator seals and empties it. */
    legacyAmountPaisa: bigint("amount_paisa", { mode: "number" }),
  },
  (t) => [
    index("salary_components_structure_idx").on(t.structureId),
    check("salary_components_amount_ck", sql`${t.legacyAmountPaisa} >= 0`),
    check(
      "salary_components_sealed_ck",
      sql`num_nonnulls(${t.legacyAmountPaisa}, ${t.amountEnc}) = 1`,
    ),
  ],
);

/** HRM-03/13/14: one planned shift of an employee. */
export const rosters = pgTable(
  "rosters",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    employeeId: uuid()
      .notNull()
      .references(() => employees.id, restrict),
    workDate: date({ mode: "string" }).notNull(),
    shiftStart: time().notNull(),
    shiftEnd: time().notNull(),
    /** A shift past midnight ends on the next day. */
    endsNextDay: boolean().notNull().default(false),
    isDayOff: boolean().notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("rosters_employee_day_uq").on(t.employeeId, t.workDate),
    index("rosters_branch_day_idx").on(t.branchId, t.workDate),
    index("rosters_created_by_idx").on(t.createdBy),
    check("rosters_times_ck", sql`${t.endsNextDay} or ${t.shiftEnd} > ${t.shiftStart}`),
  ],
);

/** HRM-04: a day's clock-in and clock-out. */
export const attendance = pgTable(
  "attendance",
  {
    id: id(),
    employeeId: uuid()
      .notNull()
      .references(() => employees.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    workDate: date({ mode: "string" }).notNull(),
    clockIn: timestamptz(),
    clockOut: timestamptz(),
    source: attendanceSource().notNull(),
    /** 06 §12a (D-232): `lat,lng` of a phone clock, sealed (purpose `hr.attendance-location`). */
    locationEnc: text(),
    /** Plain position from before D-232; the migrator seals and empties it. */
    legacyLat: numeric("lat", { precision: 9, scale: 6 }),
    legacyLng: numeric("lng", { precision: 9, scale: 6 }),
    status: attendanceStatus().notNull().default("present"),
    /** Minutes worked beyond the roster, for overtime (HRM-06). */
    overtimeMinutes: integer().notNull().default(0),
    note: text(),
    approvedAt: timestamptz(),
    approvedBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("attendance_employee_day_uq").on(t.employeeId, t.workDate),
    index("attendance_branch_day_idx").on(t.branchId, t.workDate),
    index("attendance_approved_by_idx").on(t.approvedBy),
    check(
      "attendance_times_ck",
      sql`${t.clockOut} is null or ${t.clockIn} is null or ${t.clockOut} > ${t.clockIn}`,
    ),
    check("attendance_overtime_ck", sql`${t.overtimeMinutes} >= 0`),
    check("attendance_sealed_ck", sql`${t.legacyLat} is null or ${t.locationEnc} is null`),
  ],
);

/** HRM-05 */
export const leaveTypes = pgTable(
  "leave_types",
  {
    id: id(),
    code: text().notNull().unique("leave_types_code_uq"),
    name: text().notNull(),
    daysPerYear: integer().notNull(),
    isPaid: boolean().notNull().default(true),
    /** Maternity leave (HRM-15) and others the law fixes. */
    isStatutory: boolean().notNull().default(false),
    carryForward: boolean().notNull().default(false),
    isActive: boolean().notNull().default(true),
  },
  (t) => [check("leave_types_days_ck", sql`${t.daysPerYear} between 0 and 366`)],
);

export const leaveBalances = pgTable(
  "leave_balances",
  {
    id: id(),
    employeeId: uuid()
      .notNull()
      .references(() => employees.id, restrict),
    leaveTypeId: uuid()
      .notNull()
      .references(() => leaveTypes.id, restrict),
    year: integer().notNull(),
    entitledDays: numeric({ precision: 5, scale: 1 }).notNull(),
    takenDays: numeric({ precision: 5, scale: 1 }).notNull().default("0"),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("leave_balances_uq").on(t.employeeId, t.leaveTypeId, t.year),
    index("leave_balances_leave_type_id_idx").on(t.leaveTypeId),
  ],
);

export const leaveRequests = pgTable(
  "leave_requests",
  {
    id: id(),
    employeeId: uuid()
      .notNull()
      .references(() => employees.id, restrict),
    leaveTypeId: uuid()
      .notNull()
      .references(() => leaveTypes.id, restrict),
    fromDate: date({ mode: "string" }).notNull(),
    toDate: date({ mode: "string" }).notNull(),
    days: numeric({ precision: 5, scale: 1 }).notNull(),
    reason: text(),
    status: leaveRequestStatus().notNull().default("requested"),
    requestedAt: timestamptz().notNull().defaultNow(),
    requestedBy: uuid().references(() => users.id, restrict),
    decidedAt: timestamptz(),
    decidedBy: uuid().references(() => users.id, restrict),
    decisionNote: text(),
  },
  (t) => [
    index("leave_requests_employee_idx").on(t.employeeId, t.fromDate),
    index("leave_requests_status_idx").on(t.status),
    index("leave_requests_leave_type_id_idx").on(t.leaveTypeId),
    index("leave_requests_requested_by_idx").on(t.requestedBy),
    index("leave_requests_decided_by_idx").on(t.decidedBy),
    check("leave_requests_dates_ck", sql`${t.toDate} >= ${t.fromDate}`),
  ],
);

/** HRM-05: public and shop holidays; branch null = every branch. */
export const holidays = pgTable(
  "holidays",
  {
    id: id(),
    date: date({ mode: "string" }).notNull(),
    name: text().notNull(),
    branchId: uuid().references(() => branches.id, restrict),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("holidays_uq").on(
      t.date,
      sql`coalesce(${t.branchId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
    ),
    index("holidays_branch_id_idx").on(t.branchId),
  ],
);

/** HRM-07: a month's payroll. */
export const payrollRuns = pgTable(
  "payroll_runs",
  {
    id: id(),
    /** `YYYY-MM` */
    period: text().notNull(),
    branchId: uuid().references(() => branches.id, restrict),
    status: payrollRunStatus().notNull().default("draft"),
    /** The run pays a festival bonus to those with the service for it (D-145). */
    festivalBonus: boolean().notNull().default(false),
    grossPaisa: paisaColumn().notNull().default(0),
    deductionsPaisa: paisaColumn().notNull().default(0),
    netPaisa: paisaColumn().notNull().default(0),
    /** HRM-16: wages are due within 7 working days of the period end. */
    payByOn: date({ mode: "string" }).notNull(),
    journalEntryId: uuid().references(() => journalEntries.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
    approvedAt: timestamptz(),
    approvedBy: uuid().references(() => users.id, restrict),
    paidAt: timestamptz(),
  },
  (t) => [
    uniqueIndex("payroll_runs_period_uq")
      .on(t.period, sql`coalesce(${t.branchId}, '00000000-0000-0000-0000-000000000000'::uuid)`)
      .where(sql`${t.status} <> 'cancelled'`),
    index("payroll_runs_branch_id_idx").on(t.branchId),
    index("payroll_runs_journal_entry_id_idx").on(t.journalEntryId),
    index("payroll_runs_created_by_idx").on(t.createdBy),
    index("payroll_runs_approved_by_idx").on(t.approvedBy),
    check("payroll_runs_period_ck", sql`${t.period} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
    check(
      "payroll_runs_amounts_ck",
      sql`${t.grossPaisa} >= 0 and ${t.deductionsPaisa} >= 0 and ${t.netPaisa} = ${t.grossPaisa} - ${t.deductionsPaisa}`,
    ),
  ],
);

export const payslips = pgTable(
  "payslips",
  {
    id: id(),
    runId: uuid()
      .notNull()
      .references(() => payrollRuns.id, restrict),
    employeeId: uuid()
      .notNull()
      .references(() => employees.id, restrict),
    workedDays: numeric({ precision: 5, scale: 1 }).notNull(),
    absentDays: numeric({ precision: 5, scale: 1 }).notNull().default("0"),
    overtimeMinutes: integer().notNull().default(0),
    grossPaisa: paisaColumn().notNull(),
    deductionsPaisa: paisaColumn().notNull(),
    netPaisa: paisaColumn().notNull(),
    paymentMethod: salaryPaymentMethod().notNull(),
    paidAt: timestamptz(),
    paymentRef: text(),
  },
  (t) => [
    unique("payslips_uq").on(t.runId, t.employeeId),
    index("payslips_employee_idx").on(t.employeeId),
    check(
      "payslips_amounts_ck",
      sql`${t.grossPaisa} >= 0 and ${t.deductionsPaisa} >= 0 and ${t.netPaisa} = ${t.grossPaisa} - ${t.deductionsPaisa}`,
    ),
  ],
);

/** Earnings (positive) and deductions (negative) of a payslip. */
export const payslipLines = pgTable(
  "payslip_lines",
  {
    id: id(),
    payslipId: uuid()
      .notNull()
      .references(() => payslips.id, restrict),
    code: text().notNull(),
    label: text().notNull(),
    amountPaisa: paisaColumn().notNull(),
  },
  (t) => [index("payslip_lines_payslip_idx").on(t.payslipId)],
);

/** HRM-07: salary advances and loans to employees, recovered from payroll. */
export const employeeAdvances = pgTable(
  "employee_advances",
  {
    id: id(),
    employeeId: uuid()
      .notNull()
      .references(() => employees.id, restrict),
    givenOn: date({ mode: "string" }).notNull(),
    amountPaisa: paisaColumn().notNull(),
    recoveredPaisa: paisaColumn().notNull().default(0),
    monthlyRecoveryPaisa: paisaColumn().notNull(),
    note: text(),
    journalEntryId: uuid().references(() => journalEntries.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("employee_advances_employee_idx").on(t.employeeId),
    index("employee_advances_journal_entry_id_idx").on(t.journalEntryId),
    index("employee_advances_created_by_idx").on(t.createdBy),
    check(
      "employee_advances_ck",
      sql`${t.amountPaisa} > 0 and ${t.recoveredPaisa} between 0 and ${t.amountPaisa} and ${t.monthlyRecoveryPaisa} > 0`,
    ),
  ],
);

/** HRM-09 (D-178): a commission or incentive scheme; `rule` is `CommissionRule`. */
export const commissionSchemes = pgTable(
  "commission_schemes",
  {
    id: id(),
    name: text().notNull(),
    rule: jsonb().$type<CommissionRule>().notNull(),
    validFrom: date({ mode: "string" }).notNull(),
    validTo: date({ mode: "string" }),
    isActive: boolean().notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    check(
      "commission_schemes_dates_ck",
      sql`${t.validTo} is null or ${t.validTo} >= ${t.validFrom}`,
    ),
    index("commission_schemes_created_by_idx").on(t.createdBy),
    index("commission_schemes_updated_by_idx").on(t.updatedBy),
  ],
);

/**
 * What a scheme earned an employee in a month (`YYYY-MM`). Recalculated freely until the payroll
 * run that pays it is approved, which sets `payslip_id` and freezes the row.
 */
export const commissionEarnings = pgTable(
  "commission_earnings",
  {
    id: id(),
    schemeId: uuid()
      .notNull()
      .references(() => commissionSchemes.id, restrict),
    employeeId: uuid()
      .notNull()
      .references(() => employees.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    period: text().notNull(),
    basis: commissionBasis().notNull(),
    /** Paisa, or milli-units for the quantity basis. */
    basisAmount: bigint({ mode: "number" }).notNull(),
    amountPaisa: paisaColumn().notNull(),
    payslipId: uuid().references(() => payslips.id, restrict),
    calculatedAt: timestamptz().notNull().defaultNow(),
    calculatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("commission_earnings_uq").on(t.schemeId, t.employeeId, t.period),
    index("commission_earnings_employee_idx").on(t.employeeId),
    index("commission_earnings_payslip_id_idx").on(t.payslipId),
    index("commission_earnings_period_idx").on(t.period, t.branchId),
    index("commission_earnings_branch_id_idx").on(t.branchId),
    index("commission_earnings_calculated_by_idx").on(t.calculatedBy),
    check("commission_earnings_amount_ck", sql`${t.amountPaisa} >= 0`),
  ],
);

export const finalSettlementStatus = pgEnum("final_settlement_status", FINAL_SETTLEMENT_STATUSES);

/** HRM-10: the dues on separation — salary not yet paid, leave, service benefit, notice. */
export const finalSettlements = pgTable(
  "final_settlements",
  {
    id: id(),
    employeeId: uuid()
      .notNull()
      .references(() => employees.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    separationType: separationType().notNull(),
    leftOn: date({ mode: "string" }).notNull(),
    serviceYears: integer().notNull(),
    grossPaisa: paisaColumn().notNull(),
    deductionsPaisa: paisaColumn().notNull(),
    netPaisa: paisaColumn().notNull(),
    status: finalSettlementStatus().notNull().default("draft"),
    /** HRM-16: final dues within 30 working days of the last day. */
    payByOn: date({ mode: "string" }).notNull(),
    note: text(),
    journalEntryId: uuid().references(() => journalEntries.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
    approvedAt: timestamptz(),
    approvedBy: uuid().references(() => users.id, restrict),
    paidAt: timestamptz(),
    paymentRef: text(),
  },
  (t) => [
    uniqueIndex("final_settlements_live_uq")
      .on(t.employeeId)
      .where(sql`${t.status} <> 'cancelled'`),
    index("final_settlements_employee_id_idx").on(t.employeeId),
    index("final_settlements_branch_status_idx").on(t.branchId, t.status),
    index("final_settlements_journal_entry_id_idx").on(t.journalEntryId),
    index("final_settlements_created_by_idx").on(t.createdBy),
    index("final_settlements_approved_by_idx").on(t.approvedBy),
    check(
      "final_settlements_amounts_ck",
      sql`${t.grossPaisa} >= 0 and ${t.deductionsPaisa} >= 0 and ${t.netPaisa} = ${t.grossPaisa} - ${t.deductionsPaisa}`,
    ),
    check("final_settlements_years_ck", sql`${t.serviceYears} >= 0`),
  ],
);

/** Earnings (positive) and deductions (negative) of a final settlement. */
export const finalSettlementLines = pgTable(
  "final_settlement_lines",
  {
    id: id(),
    settlementId: uuid()
      .notNull()
      .references(() => finalSettlements.id, restrict),
    code: text().notNull(),
    label: text().notNull(),
    amountPaisa: paisaColumn().notNull(),
  },
  (t) => [index("final_settlement_lines_settlement_idx").on(t.settlementId)],
);

/** HRM-14/18: written consents the law asks for (night work for women, digital wages). */
export const employeeConsents = pgTable(
  "employee_consents",
  {
    id: id(),
    employeeId: uuid()
      .notNull()
      .references(() => employees.id, restrict),
    kind: text().notNull(),
    grantedOn: date({ mode: "string" }).notNull(),
    revokedOn: date({ mode: "string" }),
    fileId: uuid().references(() => files.id, restrict),
    recordedBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
  },
  (t) => [
    index("employee_consents_employee_idx").on(t.employeeId, t.kind),
    index("employee_consents_file_id_idx").on(t.fileId),
    index("employee_consents_recorded_by_idx").on(t.recordedBy),
    check("employee_consents_kind_ck", sql`${t.kind} in ('night_work', 'digital_wage')`),
    check(
      "employee_consents_dates_ck",
      sql`${t.revokedOn} is null or ${t.revokedOn} >= ${t.grantedOn}`,
    ),
  ],
);

/** HRM-19: the harassment complaint committee's register. Restricted (`hr.case.manage`). */
export const hrCases = pgTable(
  "hr_cases",
  {
    id: id(),
    number: text().notNull().unique("hr_cases_number_uq"),
    receivedOn: date({ mode: "string" }).notNull(),
    complainantEmployeeId: uuid().references(() => employees.id, restrict),
    /** D-153: a complainant or respondent who is not an employee. */
    complainantName: text(),
    respondentEmployeeId: uuid().references(() => employees.id, restrict),
    respondentName: text(),
    summary: text().notNull(),
    status: hrCaseStatus().notNull().default("received"),
    outcome: text(),
    closedOn: date({ mode: "string" }),
    /** The last day of the inquiry: 30 working days, 60 once extended. */
    dueOn: date({ mode: "string" }),
    extended: boolean().notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("hr_cases_status_idx").on(t.status),
    index("hr_cases_complainant_idx").on(t.complainantEmployeeId),
    index("hr_cases_respondent_idx").on(t.respondentEmployeeId),
    index("hr_cases_created_by_idx").on(t.createdBy),
  ],
);

/** The case log: every step, append-only. */
export const hrCaseEvents = pgTable(
  "hr_case_events",
  {
    id: id(),
    caseId: uuid()
      .notNull()
      .references(() => hrCases.id, restrict),
    note: text().notNull(),
    at: timestamptz().notNull().defaultNow(),
    by: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("hr_case_events_case_idx").on(t.caseId, t.at),
    index("hr_case_events_by_idx").on(t.by),
  ],
);

/**
 * HRM-19 (D-153): the complaint committee's members over time. Its make-up is checked against
 * the High Court guideline (shared `committeeProblems`) and shown, not enforced row by row.
 */
export const hrCommitteeMembers = pgTable(
  "hr_committee_members",
  {
    id: id(),
    employeeId: uuid().references(() => employees.id, restrict),
    name: text().notNull(),
    gender: employeeGender().notNull(),
    role: text().notNull(),
    organisation: text(),
    phone: text(),
    fromDate: date({ mode: "string" }).notNull(),
    toDate: date({ mode: "string" }),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("hr_committee_members_employee_id_idx").on(t.employeeId),
    index("hr_committee_members_created_by_idx").on(t.createdBy),
    check("hr_committee_members_role_ck", sql`${t.role} in ('chair', 'member', 'external_member')`),
    check(
      "hr_committee_members_dates_ck",
      sql`${t.toDate} is null or ${t.toDate} >= ${t.fromDate}`,
    ),
  ],
);

/**
 * HRM-15 (D-154): maternity leave with the statutory benefit. The rate is fixed when the leave is
 * recorded (wages ÷ days worked in the three months before the notice); payroll pays the benefit
 * for the leave days of each month in place of the salary for them.
 */
export const maternityLeaves = pgTable(
  "maternity_leaves",
  {
    id: id(),
    employeeId: uuid()
      .notNull()
      .references(() => employees.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    noticeOn: date({ mode: "string" }).notNull(),
    expectedDeliveryOn: date({ mode: "string" }).notNull(),
    deliveredOn: date({ mode: "string" }),
    startsOn: date({ mode: "string" }).notNull(),
    endsOn: date({ mode: "string" }).notNull(),
    days: integer().notNull(),
    livingChildren: integer().notNull(),
    benefitEligible: boolean().notNull(),
    ineligibleReason: text(),
    basisWagesPaisa: paisaColumn().notNull(),
    basisDaysWorked: integer().notNull(),
    basisMonths: jsonb().$type<string[]>().notNull().default([]),
    dailyRatePaisa: paisaColumn().notNull(),
    benefitPaisa: paisaColumn().notNull(),
    cancelled: boolean().notNull().default(false),
    note: text(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("maternity_leaves_employee_idx").on(t.employeeId, t.startsOn),
    index("maternity_leaves_branch_id_idx").on(t.branchId),
    index("maternity_leaves_created_by_idx").on(t.createdBy),
    check("maternity_leaves_dates_ck", sql`${t.endsOn} >= ${t.startsOn} and ${t.days} > 0`),
  ],
);

/** HRM-17 (D-154): income tax withheld from a month's salaries, deposited by challan. */
export const salaryTaxDeposits = pgTable(
  "salary_tax_deposits",
  {
    id: id(),
    period: text().notNull().unique("salary_tax_deposits_period_uq"),
    amountPaisa: paisaColumn().notNull(),
    challanNo: text().notNull(),
    cashAccountId: uuid()
      .notNull()
      .references(() => cashAccounts.id, restrict),
    depositedOn: date({ mode: "string" }).notNull(),
    journalEntryId: uuid()
      .notNull()
      .references(() => journalEntries.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("salary_tax_deposits_journal_entry_id_idx").on(t.journalEntryId),
    index("salary_tax_deposits_cash_account_id_idx").on(t.cashAccountId),
    index("salary_tax_deposits_created_by_idx").on(t.createdBy),
    check("salary_tax_deposits_amount_ck", sql`${t.amountPaisa} > 0`),
  ],
);
