/**
 * SVC-07 (task 7.E18, D-219): consumer-rights cases against the business — a DNCRP (or court)
 * notice, with its reply, hearings, decision and payment. `consumer_case_events` is the
 * append-only history (trigger); the case row holds the current state for lists and reminders.
 */
import {
  CONSUMER_CASE_AUTHORITIES,
  CONSUMER_CASE_EVENT_KINDS,
  CONSUMER_CASE_STATUSES,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  check,
  date,
  index,
  jsonb,
  pgEnum,
  pgTable,
  text,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { expenses } from "./accounting";
import { createdAt, id, paisaColumn, restrict, updatedAt } from "./columns";
import { customers } from "./customers";
import { branches } from "./org";
import { tickets } from "./service";
import { users } from "./users";

export const consumerCaseAuthority = pgEnum("consumer_case_authority", CONSUMER_CASE_AUTHORITIES);
export const consumerCaseStatus = pgEnum("consumer_case_status", CONSUMER_CASE_STATUSES);
export const consumerCaseEventKind = pgEnum("consumer_case_event_kind", CONSUMER_CASE_EVENT_KINDS);

export const consumerCases = pgTable(
  "consumer_cases",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    authority: consumerCaseAuthority().notNull(),
    referenceNo: text().notNull(),
    receivedOn: date({ mode: "string" }).notNull(),
    respondBy: date({ mode: "string" }),
    complainantName: text().notNull(),
    complainantPhone: text(),
    customerId: uuid().references(() => customers.id, restrict),
    ticketId: uuid().references(() => tickets.id, restrict),
    /** Sales are partitioned: no foreign key. */
    saleId: uuid(),
    allegation: text().notNull(),
    sections: jsonb().$type<string[]>().notNull().default([]),
    status: consumerCaseStatus().notNull().default("received"),
    nextHearingOn: date({ mode: "string" }),
    assignedTo: uuid().references(() => users.id, restrict),
    decidedOn: date({ mode: "string" }),
    decisionNote: text(),
    finePaisa: paisaColumn(),
    complainantSharePaisa: paisaColumn(),
    compensationPaisa: paisaColumn(),
    paidOn: date({ mode: "string" }),
    paymentReference: text(),
    expenseId: uuid().references(() => expenses.id, restrict),
    fileIds: jsonb().$type<string[]>().notNull().default([]),
    /** Reminder bookkeeping for the `service-deadlines` job: the date last reminded about. */
    replyRemindedOn: date({ mode: "string" }),
    hearingRemindedOn: date({ mode: "string" }),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("consumer_cases_reference_uq").on(t.authority, t.referenceNo),
    index("consumer_cases_branch_status_idx").on(t.branchId, t.status),
    index("consumer_cases_customer_idx").on(t.customerId),
    index("consumer_cases_ticket_idx").on(t.ticketId),
    index("consumer_cases_sale_idx").on(t.saleId),
    index("consumer_cases_assigned_idx").on(t.assignedTo),
    index("consumer_cases_expense_idx").on(t.expenseId),
    index("consumer_cases_created_by_idx").on(t.createdBy),
    check(
      "consumer_cases_respond_by_ck",
      sql`${t.respondBy} is null or ${t.respondBy} >= ${t.receivedOn}`,
    ),
    check(
      "consumer_cases_decided_ck",
      sql`(${t.status} in ('settled', 'penalised', 'dismissed', 'withdrawn')) = (${t.decidedOn} is not null)`,
    ),
    check(
      "consumer_cases_fine_ck",
      sql`(${t.status} = 'penalised') = (${t.finePaisa} is not null and ${t.finePaisa} > 0)`,
    ),
    check(
      "consumer_cases_share_ck",
      sql`${t.complainantSharePaisa} is null or (${t.complainantSharePaisa} >= 0 and ${t.complainantSharePaisa} <= ${t.finePaisa})`,
    ),
    check(
      "consumer_cases_compensation_ck",
      sql`${t.compensationPaisa} is null or ${t.compensationPaisa} >= 0`,
    ),
    check(
      "consumer_cases_paid_ck",
      sql`(${t.paidOn} is null) = (${t.paymentReference} is null) and (${t.paidOn} is null or ${t.decidedOn} is not null)`,
    ),
  ],
);

export const consumerCaseEvents = pgTable(
  "consumer_case_events",
  {
    id: id(),
    caseId: uuid()
      .notNull()
      .references(() => consumerCases.id, restrict),
    kind: consumerCaseEventKind().notNull(),
    occurredOn: date({ mode: "string" }).notNull(),
    note: text(),
    hearingOn: date({ mode: "string" }),
    fileIds: jsonb().$type<string[]>().notNull().default([]),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
  },
  (t) => [
    index("consumer_case_events_case_idx").on(t.caseId, t.createdAt),
    index("consumer_case_events_created_by_idx").on(t.createdBy),
    check(
      "consumer_case_events_hearing_ck",
      sql`(${t.kind} = 'hearing_scheduled') = (${t.hearingOn} is not null)`,
    ),
  ],
);
