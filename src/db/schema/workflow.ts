import {
  APPROVAL_REQUEST_STATUSES,
  APPROVAL_STEP_ACTIONS,
  DOC_REF_TYPES,
  TASK_PRIORITIES,
  TASK_RECURRENCES,
  TASK_SOURCES,
  TASK_STATUSES,
  WORKFLOW_DOC_TYPES,
  type ApprovalConditions,
  type ApprovalLevel,
  type WorkflowDocType,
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
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, paisaColumn, restrict, timestamptz, updatedAt } from "./columns";
import { branches } from "./org";
import { roles, users } from "./users";

export const workflowDocType = pgEnum("workflow_doc_type", WORKFLOW_DOC_TYPES);
export const approvalRequestStatus = pgEnum("approval_request_status", APPROVAL_REQUEST_STATUSES);
export const approvalStepAction = pgEnum("approval_step_action", APPROVAL_STEP_ACTIONS);

/** WFL-01 (task 7.3, D-164): when a document needs more than the single approval, and by whom. */
export const approvalRules = pgTable(
  "approval_rules",
  {
    id: id(),
    name: text().notNull(),
    docType: workflowDocType().notNull(),
    priority: integer().notNull().default(100),
    conditions: jsonb().$type<ApprovalConditions>().notNull(),
    levels: jsonb().$type<ApprovalLevel[]>().notNull(),
    isActive: boolean().notNull().default(true),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("approval_rules_doc_type_idx").on(t.docType, t.isActive),
    index("approval_rules_created_by_idx").on(t.createdBy),
    check("approval_rules_priority_ck", sql`${t.priority} between 0 and 1000`),
    check(
      "approval_rules_levels_ck",
      sql`jsonb_typeof(${t.levels}) = 'array' and jsonb_array_length(${t.levels}) between 1 and 5`,
    ),
  ],
);

/**
 * WFL-01/03: one document's multi-level approval. The levels are copied from the rule when the
 * request opens, so a later rule change never moves a request already under way. At most one
 * pending request per document.
 */
export const approvalRequests = pgTable(
  "approval_requests",
  {
    id: id(),
    docType: workflowDocType().notNull(),
    refId: uuid().notNull(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    ruleId: uuid()
      .notNull()
      .references(() => approvalRules.id, restrict),
    ruleName: text().notNull(),
    levels: jsonb().$type<ApprovalLevel[]>().notNull(),
    summary: text().notNull(),
    amountPaisa: paisaColumn().notNull(),
    /** The facts the rule was matched on; a change of them restarts the approval. */
    fingerprint: text().notNull(),
    status: approvalRequestStatus().notNull().default("pending"),
    /** 1-based; null once decided. */
    currentLevel: integer(),
    levelStartedAt: timestamptz(),
    /** WFL-02: the current level is also open to its escalation roles. */
    escalated: boolean().notNull().default(false),
    requestedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    /** WFL-04: people who may never approve this document (its creator, submitter). */
    excludedUserIds: jsonb().$type<string[]>().notNull().default([]),
    requestedAt: createdAt(),
    decidedAt: timestamptz(),
  },
  (t) => [
    uniqueIndex("approval_requests_pending_uq")
      .on(t.docType, t.refId)
      .where(sql`${t.status} = 'pending'`),
    index("approval_requests_ref_idx").on(t.docType, t.refId),
    index("approval_requests_branch_status_idx").on(t.branchId, t.status),
    index("approval_requests_rule_id_idx").on(t.ruleId),
    index("approval_requests_requested_by_idx").on(t.requestedBy),
    check(
      "approval_requests_level_ck",
      sql`(${t.status} = 'pending') = (${t.currentLevel} is not null) and (${t.status} = 'pending') = (${t.decidedAt} is null)`,
    ),
  ],
);

/** WFL-03/04: every decision on a request; append-only (trigger). */
export const approvalSteps = pgTable(
  "approval_steps",
  {
    id: id(),
    requestId: uuid()
      .notNull()
      .references(() => approvalRequests.id, restrict),
    level: integer().notNull(),
    action: approvalStepAction().notNull(),
    /** Null for an escalation by the system. */
    approverId: uuid().references(() => users.id, restrict),
    /** WFL-02: the person a delegate decided for. */
    onBehalfOf: uuid().references(() => users.id, restrict),
    comment: text(),
    decidedAt: createdAt(),
  },
  (t) => [
    index("approval_steps_request_id_idx").on(t.requestId),
    index("approval_steps_approver_id_idx").on(t.approverId),
    index("approval_steps_on_behalf_of_idx").on(t.onBehalfOf),
    check("approval_steps_actor_ck", sql`(${t.action} = 'escalate') = (${t.approverId} is null)`),
  ],
);

/** WFL-02: an out-of-office substitute who approves for someone between two dates. */
export const delegations = pgTable(
  "delegations",
  {
    id: id(),
    fromUser: uuid()
      .notNull()
      .references(() => users.id, restrict),
    toUser: uuid()
      .notNull()
      .references(() => users.id, restrict),
    fromDate: date({ mode: "string" }).notNull(),
    toDate: date({ mode: "string" }).notNull(),
    /** Empty: every document type. */
    docTypes: jsonb().$type<WorkflowDocType[]>().notNull().default([]),
    reason: text(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
    cancelledAt: timestamptz(),
    cancelledBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("delegations_from_user_idx").on(t.fromUser, t.fromDate),
    index("delegations_to_user_idx").on(t.toUser, t.fromDate),
    index("delegations_created_by_idx").on(t.createdBy),
    index("delegations_cancelled_by_idx").on(t.cancelledBy),
    check("delegations_self_ck", sql`${t.fromUser} <> ${t.toUser}`),
    check("delegations_dates_ck", sql`${t.toDate} >= ${t.fromDate}`),
    check("delegations_cancel_ck", sql`(${t.cancelledAt} is null) = (${t.cancelledBy} is null)`),
  ],
);

// Tasks, checklists and comments (task 7.4, WFL-05/06, D-165) -----------------------------------

export const docRefType = pgEnum("doc_ref_type", DOC_REF_TYPES);
export const taskStatus = pgEnum("task_status", TASK_STATUSES);
export const taskPriority = pgEnum("task_priority", TASK_PRIORITIES);
export const taskSource = pgEnum("task_source", TASK_SOURCES);
export const taskRecurrence = pgEnum("task_recurrence", TASK_RECURRENCES);

/** One checklist item as stored on a task. */
export interface StoredChecklistItem {
  readonly id: string;
  readonly label: string;
  readonly required: boolean;
  readonly done: boolean;
  readonly doneBy: string | null;
  readonly doneAt: string | null;
  readonly note: string | null;
}

/** WFL-05: a recurring checklist (opening, closing, weekly deep clean …). */
export const taskTemplates = pgTable(
  "task_templates",
  {
    id: id(),
    name: text().notNull(),
    title: text().notNull(),
    description: text(),
    priority: taskPriority().notNull().default("normal"),
    checklist: jsonb().$type<{ label: string; required: boolean }[]>().notNull(),
    recurrence: taskRecurrence().notNull(),
    weekday: integer(),
    monthDay: integer(),
    /** "HH:MM", Asia/Dhaka. */
    dueTime: text().notNull(),
    /** Empty: every active branch. */
    branchIds: jsonb().$type<string[]>().notNull().default([]),
    assignedToRoleId: uuid().references(() => roles.id, restrict),
    isActive: boolean().notNull().default(true),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("task_templates_role_idx").on(t.assignedToRoleId),
    index("task_templates_created_by_idx").on(t.createdBy),
    check(
      "task_templates_recurrence_ck",
      sql`(${t.recurrence} = 'weekly') = (${t.weekday} is not null) and (${t.recurrence} = 'monthly') = (${t.monthDay} is not null) and (${t.weekday} is null or ${t.weekday} between 0 and 6) and (${t.monthDay} is null or ${t.monthDay} between 1 and 28)`,
    ),
    check("task_templates_due_time_ck", sql`${t.dueTime} ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'`),
  ],
);

/** WFL-05: a branch task with its checklist; generated ones carry a source key (one per day). */
export const tasks = pgTable(
  "tasks",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    source: taskSource().notNull().default("manual"),
    /** Generated tasks: template id + date, `price_change:<date>` …; unique per branch. */
    sourceKey: text(),
    templateId: uuid().references(() => taskTemplates.id, restrict),
    title: text().notNull(),
    description: text(),
    priority: taskPriority().notNull().default("normal"),
    status: taskStatus().notNull().default("open"),
    dueAt: timestamptz(),
    assignedToUserId: uuid().references(() => users.id, restrict),
    assignedToRoleId: uuid().references(() => roles.id, restrict),
    refType: docRefType(),
    refId: uuid(),
    checklist: jsonb().$type<StoredChecklistItem[]>().notNull().default([]),
    createdBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    startedAt: timestamptz(),
    completedAt: timestamptz(),
    completedBy: uuid().references(() => users.id, restrict),
    cancelledAt: timestamptz(),
    cancelledBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    uniqueIndex("tasks_source_key_uq")
      .on(t.branchId, t.sourceKey)
      .where(sql`${t.sourceKey} is not null`),
    index("tasks_branch_status_due_idx").on(t.branchId, t.status, t.dueAt),
    index("tasks_assigned_user_idx").on(t.assignedToUserId),
    index("tasks_assigned_role_idx").on(t.assignedToRoleId),
    index("tasks_template_id_idx").on(t.templateId),
    index("tasks_ref_idx").on(t.refType, t.refId),
    index("tasks_created_by_idx").on(t.createdBy),
    index("tasks_completed_by_idx").on(t.completedBy),
    index("tasks_cancelled_by_idx").on(t.cancelledBy),
    check(
      "tasks_assignee_ck",
      sql`not (${t.assignedToUserId} is not null and ${t.assignedToRoleId} is not null)`,
    ),
    check("tasks_ref_ck", sql`(${t.refType} is null) = (${t.refId} is null)`),
    check(
      "tasks_state_ck",
      sql`(${t.status} = 'done') = (${t.completedAt} is not null) and (${t.status} = 'cancelled') = (${t.cancelledAt} is not null)`,
    ),
  ],
);

/** WFL-06: a comment on any document, with mentions and attachments. Removal keeps the row. */
export const comments = pgTable(
  "comments",
  {
    id: id(),
    refType: docRefType().notNull(),
    refId: uuid().notNull(),
    /** The document's branch (null for business-wide documents such as products). */
    branchId: uuid().references(() => branches.id, restrict),
    authorId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    body: text().notNull(),
    mentions: jsonb().$type<string[]>().notNull().default([]),
    fileIds: jsonb().$type<string[]>().notNull().default([]),
    createdAt: createdAt(),
    removedAt: timestamptz(),
    removedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("comments_ref_idx").on(t.refType, t.refId, t.createdAt),
    index("comments_branch_id_idx").on(t.branchId),
    index("comments_author_id_idx").on(t.authorId),
    index("comments_removed_by_idx").on(t.removedBy),
    check("comments_removed_ck", sql`(${t.removedAt} is null) = (${t.removedBy} is null)`),
  ],
);
