import {
  BREACH_NOTICE_METHODS,
  BREACH_RISKS,
  BREACH_STATUSES,
  DATA_REQUEST_CHANNELS,
  DATA_REQUEST_STATUSES,
  DATA_REQUEST_TYPES,
  IDENTITY_CHECK_METHODS,
  LAWFUL_BASES,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, restrict, timestamptz, updatedAt } from "./columns";
import { customers } from "./customers";
import { branches } from "./org";
import { users } from "./users";

export const lawfulBasis = pgEnum("lawful_basis", LAWFUL_BASES);
export const breachRisk = pgEnum("breach_risk", BREACH_RISKS);
export const breachStatus = pgEnum("breach_status", BREACH_STATUSES);
export const breachNoticeMethod = pgEnum("breach_notice_method", BREACH_NOTICE_METHODS);

/**
 * CUS-14 (task 8.E1, D-243): the register of processing activities. Each change is a new version
 * row and no row ever changes or goes (append-only trigger), so the register keeps every version
 * for as long as the database exists, well past the five years the requirement asks.
 */
export const processingActivities = pgTable(
  "processing_activities",
  {
    id: id(),
    activityId: uuid().notNull(),
    version: integer().notNull(),
    name: text().notNull(),
    purpose: text().notNull(),
    lawfulBasis: lawfulBasis().notNull(),
    /** `DATA_SUBJECT_KINDS`. */
    subjects: text().array().notNull(),
    /** `PERSONAL_DATA_CLASSES`. */
    dataClasses: text().array().notNull(),
    recipients: text().array().notNull(),
    transfersAbroad: text(),
    retention: text().notNull(),
    securityMeasures: text().notNull(),
    ownerId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    changeNote: text(),
    /** Set on the last version: the activity stopped. */
    retiredReason: text(),
    recordedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    recordedAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("processing_activities_version_uq").on(t.activityId, t.version),
    index("processing_activities_owner_id_idx").on(t.ownerId),
    index("processing_activities_recorded_by_idx").on(t.recordedBy),
    check("processing_activities_version_ck", sql`${t.version} >= 1`),
    check(
      "processing_activities_lists_ck",
      sql`cardinality(${t.subjects}) > 0 and cardinality(${t.dataClasses}) > 0`,
    ),
  ],
);

/**
 * CUS-14: a personal-data breach, from report to close. The timeline is `breach_incident_events`;
 * the row holds the current state.
 */
export const breachIncidents = pgTable(
  "breach_incidents",
  {
    id: id(),
    number: text().notNull().unique("breach_incidents_number_uq"),
    /** The branch it happened in; null for the whole business (systems, head office). */
    branchId: uuid().references(() => branches.id, restrict),
    title: text().notNull(),
    description: text().notNull(),
    status: breachStatus().notNull().default("open"),
    risk: breachRisk(),
    dataClasses: text().array().notNull(),
    subjectsAffected: integer(),
    detectedAt: timestamptz().notNull(),
    reportedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    authorityDueAt: timestamptz().notNull(),
    authorityNotifiedAt: timestamptz(),
    authorityReference: text(),
    subjectsNotifiedAt: timestamptz(),
    subjectsNoticeMethod: breachNoticeMethod(),
    subjectsNotified: integer(),
    closedAt: timestamptz(),
    lessons: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("breach_incidents_status_idx").on(t.status, t.authorityDueAt),
    index("breach_incidents_branch_id_idx").on(t.branchId),
    index("breach_incidents_reported_by_idx").on(t.reportedBy),
    check(
      "breach_incidents_authority_ck",
      sql`num_nulls(${t.authorityNotifiedAt}, ${t.authorityReference}) in (0, 2)`,
    ),
    check(
      "breach_incidents_subjects_ck",
      sql`num_nulls(${t.subjectsNotifiedAt}, ${t.subjectsNoticeMethod}, ${t.subjectsNotified}) in (0, 3)`,
    ),
    check(
      "breach_incidents_closed_ck",
      sql`(${t.status} = 'closed') = (${t.closedAt} is not null and ${t.lessons} is not null)`,
    ),
    check(
      "breach_incidents_counts_ck",
      sql`coalesce(${t.subjectsAffected}, 0) >= 0 and coalesce(${t.subjectsNotified}, 0) >= 0`,
    ),
  ],
);

/** The breach timeline. Append-only. */
export const breachIncidentEvents = pgTable(
  "breach_incident_events",
  {
    id: id(),
    incidentId: uuid()
      .notNull()
      .references(() => breachIncidents.id, restrict),
    /** `BreachEventKind`. */
    kind: text().notNull(),
    note: text(),
    by: uuid()
      .notNull()
      .references(() => users.id, restrict),
    at: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    index("breach_incident_events_incident_idx").on(t.incidentId, t.at),
    index("breach_incident_events_by_idx").on(t.by),
    check(
      "breach_incident_events_kind_ck",
      sql`${t.kind} in ('reported', 'assessed', 'authority_notified', 'subjects_notified', 'contained', 'note', 'closed')`,
    ),
  ],
);

export const dataRequestType = pgEnum("data_request_type", DATA_REQUEST_TYPES);
export const dataRequestChannel = pgEnum("data_request_channel", DATA_REQUEST_CHANNELS);
export const dataRequestStatus = pgEnum("data_request_status", DATA_REQUEST_STATUSES);
export const identityCheckMethod = pgEnum("identity_check_method", IDENTITY_CHECK_METHODS);

/**
 * CUS-09 (task 8.E1, D-243): a customer's request about their data, from intake to answer. Never
 * deleted: the register of requests and answers is the proof the shop met the deadline.
 */
export const dataRequests = pgTable(
  "data_requests",
  {
    id: id(),
    number: text().notNull().unique("data_requests_number_uq"),
    /** The branch whose series numbered it (where it was taken, or the customer's home branch). */
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    customerId: uuid()
      .notNull()
      .references(() => customers.id, restrict),
    type: dataRequestType().notNull(),
    channel: dataRequestChannel().notNull(),
    details: text().notNull(),
    status: dataRequestStatus().notNull().default("received"),
    receivedAt: timestamptz().notNull().defaultNow(),
    dueAt: timestamptz().notNull(),
    /** Null when the customer asked from their own account. */
    receivedBy: uuid().references(() => users.id, restrict),
    verifiedBy: uuid().references(() => users.id, restrict),
    verifiedAt: timestamptz(),
    verifyMethod: identityCheckMethod(),
    verifyNote: text(),
    closedBy: uuid().references(() => users.id, restrict),
    closedAt: timestamptz(),
    response: text(),
    rejectedReason: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("data_requests_customer_idx").on(t.customerId, t.receivedAt),
    index("data_requests_open_idx")
      .on(t.dueAt)
      .where(sql`${t.status} in ('received', 'verified')`),
    index("data_requests_branch_id_idx").on(t.branchId),
    index("data_requests_received_by_idx").on(t.receivedBy),
    index("data_requests_verified_by_idx").on(t.verifiedBy),
    index("data_requests_closed_by_idx").on(t.closedBy),
    check(
      "data_requests_verified_ck",
      sql`num_nulls(${t.verifiedAt}, ${t.verifyMethod}) in (0, 2)`,
    ),
    check(
      "data_requests_closed_ck",
      sql`(${t.status} in ('fulfilled', 'rejected')) = (${t.closedAt} is not null)
        and (${t.status} <> 'fulfilled' or (${t.response} is not null and ${t.verifiedAt} is not null))
        and (${t.status} <> 'rejected' or ${t.rejectedReason} is not null)`,
    ),
  ],
);
