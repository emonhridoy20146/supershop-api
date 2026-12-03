import {
  COMPLIANCE_TASK_STATUSES,
  INSPECTION_AUTHORITIES,
  INSPECTION_OUTCOMES,
  LICENCE_KINDS,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { cashAccounts, journalEntries } from "./accounting";
import {
  createdAt,
  id,
  milliColumn,
  paisaColumn,
  restrict,
  timestamptz,
  updatedAt,
} from "./columns";
import { branches, legalEntities } from "./org";
import { users } from "./users";

export const licenceKind = pgEnum("licence_kind", LICENCE_KINDS);
export const complianceTaskStatus = pgEnum("compliance_task_status", COMPLIANCE_TASK_STATUSES);
export const inspectionAuthority = pgEnum("inspection_authority", INSPECTION_AUTHORITIES);
export const inspectionOutcome = pgEnum("inspection_outcome", INSPECTION_OUTCOMES);

/** CMP-01 (D-155): licences and permits of the company (legal entity) or a site (branch). */
export const licences = pgTable(
  "licences",
  {
    id: id(),
    kind: licenceKind().notNull(),
    title: text().notNull(),
    number: text().notNull(),
    authority: text(),
    legalEntityId: uuid().references(() => legalEntities.id, restrict),
    branchId: uuid().references(() => branches.id, restrict),
    issuedOn: date({ mode: "string" }),
    expiresOn: date({ mode: "string" }),
    renewalLeadDays: integer().notNull().default(60),
    fileIds: jsonb().$type<string[]>().notNull().default([]),
    note: text(),
    isActive: boolean().notNull().default(true),
    renewsLicenceId: uuid(),
    renewedById: uuid(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("licences_branch_id_idx").on(t.branchId),
    index("licences_legal_entity_id_idx").on(t.legalEntityId),
    index("licences_expires_idx").on(t.isActive, t.expiresOn),
    index("licences_created_by_idx").on(t.createdBy),
    check("licences_scope_ck", sql`(${t.legalEntityId} is null) <> (${t.branchId} is null)`),
  ],
);

/** CMP-03 (D-155): weighing scales and their current verification. */
export const weighingScales = pgTable(
  "weighing_scales",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    serialNo: text().notNull(),
    make: text(),
    model: text(),
    capacityMilli: milliColumn(),
    location: text(),
    verificationNo: text().notNull(),
    verifiedOn: date({ mode: "string" }).notNull(),
    expiresOn: date({ mode: "string" }).notNull(),
    isActive: boolean().notNull().default(true),
    note: text(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("weighing_scales_serial_uq").on(t.serialNo),
    index("weighing_scales_branch_id_idx").on(t.branchId),
    index("weighing_scales_created_by_idx").on(t.createdBy),
  ],
);

/** Every verification of a scale, append-only. */
export const scaleVerifications = pgTable(
  "scale_verifications",
  {
    id: id(),
    scaleId: uuid()
      .notNull()
      .references(() => weighingScales.id, restrict),
    verificationNo: text().notNull(),
    verifiedOn: date({ mode: "string" }).notNull(),
    expiresOn: date({ mode: "string" }).notNull(),
    fileIds: jsonb().$type<string[]>().notNull().default([]),
    recordedAt: timestamptz().notNull().defaultNow(),
    recordedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("scale_verifications_scale_idx").on(t.scaleId, t.verifiedOn),
    index("scale_verifications_recorded_by_idx").on(t.recordedBy),
  ],
);

/** CMP-02 (D-155): renewal tasks, opened by the daily job when a licence or scale nears expiry. */
export const complianceTasks = pgTable(
  "compliance_tasks",
  {
    id: id(),
    subjectType: text().notNull(),
    subjectId: uuid().notNull(),
    title: text().notNull(),
    branchId: uuid().references(() => branches.id, restrict),
    dueOn: date({ mode: "string" }).notNull(),
    status: complianceTaskStatus().notNull().default("open"),
    assigneeUserId: uuid().references(() => users.id, restrict),
    note: text(),
    createdAt: createdAt(),
    closedAt: timestamptz(),
    closedBy: uuid().references(() => users.id, restrict),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("compliance_tasks_open_uq")
      .on(t.subjectType, t.subjectId)
      .where(sql`${t.status} = 'open'`),
    index("compliance_tasks_status_due_idx").on(t.status, t.dueOn),
    index("compliance_tasks_branch_id_idx").on(t.branchId),
    index("compliance_tasks_assignee_user_id_idx").on(t.assigneeUserId),
    index("compliance_tasks_closed_by_idx").on(t.closedBy),
    check("compliance_tasks_subject_ck", sql`${t.subjectType} in ('licence', 'scale')`),
  ],
);

/** CMP-04 (D-155): inspections and visits, with any fine and its payment. */
export const inspections = pgTable(
  "inspections",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    visitedOn: date({ mode: "string" }).notNull(),
    authority: inspectionAuthority().notNull(),
    officerName: text(),
    caseNo: text(),
    findings: text().notNull(),
    outcome: inspectionOutcome().notNull(),
    finePaisa: paisaColumn().notNull().default(0),
    finePaymentId: uuid(),
    finePaidOn: date({ mode: "string" }),
    fineReference: text(),
    fineCashAccountId: uuid().references(() => cashAccounts.id, restrict),
    fineJournalEntryId: uuid().references(() => journalEntries.id, restrict),
    correctiveActions: text(),
    followUpOn: date({ mode: "string" }),
    followUpClosedOn: date({ mode: "string" }),
    followUpNote: text(),
    fileIds: jsonb().$type<string[]>().notNull().default([]),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("inspections_branch_visited_idx").on(t.branchId, t.visitedOn),
    index("inspections_fine_cash_account_id_idx").on(t.fineCashAccountId),
    index("inspections_fine_journal_entry_id_idx").on(t.fineJournalEntryId),
    index("inspections_created_by_idx").on(t.createdBy),
    unique("inspections_fine_payment_uq").on(t.finePaymentId),
    check(
      "inspections_fine_ck",
      sql`${t.finePaisa} >= 0 and (${t.outcome} = 'fine') = (${t.finePaisa} > 0) and (${t.finePaidOn} is null or ${t.finePaisa} > 0)`,
    ),
  ],
);

/** CMP-05 (D-155): returns marked as filed (deposits are known from the books). */
export const complianceFilings = pgTable(
  "compliance_filings",
  {
    id: id(),
    kind: text().notNull(),
    period: text().notNull(),
    legalEntityId: uuid().references(() => legalEntities.id, restrict),
    filedOn: date({ mode: "string" }).notNull(),
    reference: text().notNull(),
    note: text(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    uniqueIndex("compliance_filings_uq").on(
      t.kind,
      t.period,
      sql`coalesce(${t.legalEntityId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
    ),
    index("compliance_filings_legal_entity_id_idx").on(t.legalEntityId),
    index("compliance_filings_created_by_idx").on(t.createdBy),
    check("compliance_filings_kind_ck", sql`${t.kind} in ('vat_return', 'tds_quarterly_return')`),
  ],
);
