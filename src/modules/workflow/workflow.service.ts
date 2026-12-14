/**
 * Workflow engine (task 7.3, WFL-01…04, D-164).
 *
 * - Approval rules say which documents need more than the single approval they always had: the
 *   first active rule (highest priority) whose conditions hold for the document decides, and its
 *   levels (≤ 5) are copied onto an approval request. With no matching rule nothing changes.
 * - Each document's own `approve()` calls `gate()` inside its transaction before the state change:
 *   the caller's decision is recorded at the current level and the document moves only when the
 *   last level approves (`complete`). The creator never approves; one person decides at most one
 *   level of a request (in person or through a delegation).
 * - WFL-02: an out-of-office delegation lets a substitute decide for someone between two dates
 *   (recorded `onBehalfOf`); a level that waits past its hours also opens to its escalation roles.
 * - WFL-04: `sodReport()` flags users who hold conflicting permission pairs.
 * - A request whose document changed (amount, branch or facts) is withdrawn and opened again, so
 *   approvals always cover what is finally approved.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  WORKFLOW_DOC_PERMISSIONS,
  addBusinessDays,
  businessDateStart,
  WORKFLOW_DOC_TYPE_LABELS,
  approvalConditionsSchema,
  approvalLevelSchema,
  businessDateOf,
  can,
  isPermission,
  pickApprovalRule,
  sodConflicts,
  type ApprovalLevel,
  type ApprovalRequestDto,
  type ApprovalRuleDto,
  type DelegationDto,
  type SelfApprovalDto,
  type SelfApprovalListQuery,
  type SodConflictDto,
  type WorkflowDocType,
  type approvalRequestListQuerySchema,
  type approvalRuleListQuerySchema,
  type createApprovalRuleBodySchema,
  type createDelegationBodySchema,
  type delegationListQuerySchema,
  type updateApprovalRuleBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, gte, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { approvalRequests, approvalRules, delegations } from "../../db/schema";
import { AppError, conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import { systemContext, type AuthedContext, type RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, branchRefs, isBranchVisible } from "../inventory/scope";
import { notify } from "../notifications/notify";
import { userRefs } from "../purchasing/common";
import * as repository from "./workflow.repository";
import { mayApproveOwn, recordSelfApproval, selfApprovalBasis } from "./self-approval";
import type { ApprovalRequestRow, ApprovalRuleRow, PersonAccess } from "./workflow.repository";

const HOUR_MS = 3_600_000;

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

function today(): string {
  return businessDateOf(new Date());
}

// Rules ------------------------------------------------------------------------------------------

async function ruleDtos(
  database: DbOrTx,
  rows: readonly ApprovalRuleRow[],
): Promise<ApprovalRuleDto[]> {
  const people = await userRefs(
    database,
    rows.map((row) => row.createdBy),
  );
  return rows.map((row) => {
    const createdBy = people(row.createdBy);
    if (!createdBy) throw notFound("User");
    return {
      id: row.id,
      name: row.name,
      docType: row.docType,
      priority: row.priority,
      conditions: approvalConditionsSchema.parse(row.conditions),
      levels: row.levels.map((level) => approvalLevelSchema.parse(level)),
      isActive: row.isActive,
      createdBy,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  });
}

/** Levels name only active staff roles and active staff users. */
async function checkLevels(database: DbOrTx, levels: readonly ApprovalLevel[]): Promise<void> {
  const roleIds = levels.flatMap((level) => [...level.approverRoleIds, ...level.escalateToRoleIds]);
  const found = new Map(
    (await repository.roleKeysOf(database, roleIds)).map((role) => [role.id, role]),
  );
  const people = new Map(
    (
      await repository.staffUsers(
        database,
        levels.flatMap((level) => level.approverUserIds),
      )
    ).map((user) => [user.id, user]),
  );
  for (const [index, level] of levels.entries()) {
    for (const roleId of [...level.approverRoleIds, ...level.escalateToRoleIds]) {
      const role = found.get(roleId);
      if (!role || !role.isActive || role.audience !== "staff") {
        throw invalid(`levels.${index}.approverRoleIds`, "Choose active staff roles");
      }
    }
    for (const userId of level.approverUserIds) {
      const user = people.get(userId);
      if (!user || !user.isActive || user.type !== "staff") {
        throw invalid(`levels.${index}.approverUserIds`, "Choose active staff users");
      }
    }
  }
}

export async function listRules(
  query: z.output<typeof approvalRuleListQuerySchema>,
): Promise<{ rows: ApprovalRuleDto[]; total: number }> {
  const where = and(
    query.docType ? eq(approvalRules.docType, query.docType) : undefined,
    query.active === "all" ? undefined : eq(approvalRules.isActive, query.active === "active"),
    query.q ? sql`${approvalRules.name} ilike ${`%${query.q}%`}` : undefined,
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const column =
    query.sort.field === "name"
      ? approvalRules.name
      : query.sort.field === "createdAt"
        ? approvalRules.createdAt
        : approvalRules.priority;
  const { rows, total } = await repository.listRules(
    db,
    where,
    [by(column), asc(approvalRules.createdAt), asc(approvalRules.id)],
    pageWindow(query),
  );
  return { rows: await ruleDtos(db, rows), total };
}

export async function getRule(id: string): Promise<ApprovalRuleDto> {
  const row = await repository.findRule(db, id);
  if (!row) throw notFound("Approval rule");
  const [dto] = await ruleDtos(db, [row]);
  if (!dto) throw notFound("Approval rule");
  return dto;
}

export async function createRule(
  context: AuthedContext,
  body: z.output<typeof createApprovalRuleBodySchema>,
): Promise<{ rule: ApprovalRuleDto; created: boolean }> {
  const existing = await repository.findRule(db, body.id);
  if (existing) {
    if (existing.docType !== body.docType || existing.name !== body.name) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different approval rule has this id");
    }
    return { rule: await getRule(existing.id), created: false };
  }
  await checkLevels(db, body.levels);
  await db.transaction(async (tx) => {
    await repository.insertRule(tx, {
      id: body.id,
      name: body.name,
      docType: body.docType,
      priority: body.priority,
      conditions: body.conditions,
      levels: body.levels,
      isActive: body.isActive,
      createdBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "approval_rule.created",
      entityType: "approval_rule",
      entityId: body.id,
      branchId: null,
      after: {
        name: body.name,
        docType: body.docType,
        priority: body.priority,
        conditions: body.conditions,
        levels: body.levels,
        isActive: body.isActive,
      },
    });
  });
  return { rule: await getRule(body.id), created: true };
}

/** Changes a rule; requests already open keep the levels they were opened with. */
export async function updateRule(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateApprovalRuleBodySchema>,
): Promise<ApprovalRuleDto> {
  await checkLevels(db, body.levels);
  await db.transaction(async (tx) => {
    const row = await repository.lockRule(tx, id);
    if (!row) throw notFound("Approval rule");
    const values = {
      name: body.name,
      docType: body.docType,
      priority: body.priority,
      conditions: body.conditions,
      levels: body.levels,
      isActive: body.isActive,
    };
    await repository.updateRule(tx, id, values);
    await audit.record(tx, context, {
      action: "approval_rule.updated",
      entityType: "approval_rule",
      entityId: id,
      branchId: null,
      before: {
        name: row.name,
        docType: row.docType,
        priority: row.priority,
        conditions: row.conditions,
        levels: row.levels,
        isActive: row.isActive,
      },
      after: values,
    });
  });
  return getRule(id);
}

// Eligibility ------------------------------------------------------------------------------------

function levelOf(request: ApprovalRequestRow): ApprovalLevel | null {
  if (request.currentLevel === null) return null;
  const level = request.levels[request.currentLevel - 1];
  return level ? approvalLevelSchema.parse(level) : null;
}

/**
 * D-273: true when nobody but the owner can decide the request's current level in their own
 * right (the approver role has no active holder at the branch), so the owner approves it.
 */
async function ownerApprovesLevel(database: DbOrTx, request: ApprovalRequestRow): Promise<boolean> {
  const level = levelOf(request);
  if (!level || request.status !== "pending") return false;
  const roleIds = request.escalated
    ? [...level.approverRoleIds, ...level.escalateToRoleIds]
    : level.approverRoleIds;
  const candidates = [
    ...(await repository.holdersOfRoles(database, roleIds)),
    ...level.approverUserIds,
  ];
  const access = await repository.accessOf(database, candidates);
  return ![...access.values()].some(
    (person) =>
      !person.roleKeys.includes("owner") &&
      qualifies(person, level, request.escalated, request.branchId),
  );
}

/** May this person approve the level in their own right? */
function qualifies(
  access: PersonAccess | undefined,
  level: ApprovalLevel,
  escalated: boolean,
  branchId: string,
): boolean {
  if (!access || !access.isActive) return false;
  if (access.roleKeys.includes("owner")) return true;
  if (level.approverUserIds.includes(access.userId)) return true;
  const roleIds = escalated
    ? [...level.approverRoleIds, ...level.escalateToRoleIds]
    : level.approverRoleIds;
  const holdsRole = access.roleIds.some((roleId) => roleIds.includes(roleId));
  return holdsRole && (access.branchIds === "all" || access.branchIds.has(branchId));
}

interface Decider {
  /** Null: in their own right. Otherwise the person a delegate decides for. */
  readonly onBehalfOf: string | null;
}

/** Everyone whose authority was already used on the request (in person or through a delegate). */
function usedBy(steps: readonly repository.ApprovalStepRow[]): Set<string> {
  const used = new Set<string>();
  for (const step of steps) {
    if (step.action !== "approve") continue;
    if (step.approverId) used.add(step.approverId);
    if (step.onBehalfOf) used.add(step.onBehalfOf);
  }
  return used;
}

/**
 * How the user may decide the request's current level, or why not. Excluded users (the creator)
 * never decide, not even for someone else; `selfAllowed` (D-272: the owner, when the setting
 * allows) lets the user decide their own document in person, never through a delegation.
 */
async function deciderFor(
  database: DbOrTx,
  userId: string,
  request: ApprovalRequestRow,
  steps: readonly repository.ApprovalStepRow[],
  excluded: readonly string[],
  selfAllowed = false,
): Promise<{ decider: Decider } | { refused: AppError }> {
  const level = levelOf(request);
  if (!level || request.status !== "pending") {
    return {
      refused: ruleError(BUSINESS_RULES.APPROVAL_STATE, "This approval is no longer pending"),
    };
  }
  if (excluded.includes(userId) && !selfAllowed) {
    return {
      refused: ruleError(
        BUSINESS_RULES.SELF_APPROVAL,
        "You created this document; someone else must approve it",
      ),
    };
  }
  const used = usedBy(steps);
  if (used.has(userId)) {
    return {
      refused: ruleError(
        BUSINESS_RULES.APPROVAL_ALREADY_GIVEN,
        "You already approved a level of this document; the next level needs someone else",
        { level: request.currentLevel },
      ),
    };
  }
  const delegated = (await repository.delegationsTo(database, userId, today())).filter(
    (delegation) =>
      delegation.docTypes.length === 0 || delegation.docTypes.includes(request.docType),
  );
  const access = await repository.accessOf(database, [
    userId,
    ...delegated.map((delegation) => delegation.fromUser),
  ]);
  if (qualifies(access.get(userId), level, request.escalated, request.branchId)) {
    return { decider: { onBehalfOf: null } };
  }
  for (const delegation of delegated) {
    const principal = delegation.fromUser;
    if (excluded.includes(principal) || used.has(principal)) continue;
    if (qualifies(access.get(principal), level, request.escalated, request.branchId)) {
      return { decider: { onBehalfOf: principal } };
    }
  }
  return {
    refused: ruleError(
      BUSINESS_RULES.APPROVAL_NOT_ELIGIBLE,
      `Level ${String(request.currentLevel)} (${level.name}) is approved by someone else`,
      { level: request.currentLevel, levelName: level.name },
    ),
  };
}

async function notifyLevel(
  database: DbOrTx,
  request: ApprovalRequestRow,
  escalation: boolean,
): Promise<void> {
  const level = levelOf(request);
  if (!level || request.currentLevel === null) return;
  const roleIds = escalation ? level.escalateToRoleIds : level.approverRoleIds;
  const roles = await repository.roleKeysOf(database, roleIds);
  const title = `${escalation ? "Overdue approval" : "Approval needed"}: ${request.summary}`;
  const body = `${WORKFLOW_DOC_TYPE_LABELS[request.docType]} — level ${String(request.currentLevel)} (${level.name})`;
  const link = `/approvals/requests/${request.id}`;
  const key = `${request.id}:${String(request.currentLevel)}:${escalation ? "e" : "n"}`;
  const data = { requestId: request.id, docType: request.docType, refId: request.refId };
  // D-273: a level whose role nobody holds goes to the owner instead of waiting forever.
  const toOwner =
    !roles.some((role) => role.key === "owner") && (await ownerApprovesLevel(database, request));
  for (const role of toOwner ? [...roles, { key: "owner" }] : roles) {
    await notify(database, {
      audience: { roleKey: role.key },
      branchId: request.branchId,
      type: "workflow.approval",
      title,
      body,
      link,
      data,
      key,
    });
  }
  if (!escalation) {
    for (const userId of level.approverUserIds) {
      await notify(database, {
        audience: { userId },
        branchId: request.branchId,
        type: "workflow.approval",
        title,
        body,
        link,
        data,
        key,
      });
    }
  }
}

// The gate ---------------------------------------------------------------------------------------

/** The fields the inbox routes need of a request. */
export type ApprovalRequestRowLike = Pick<ApprovalRequestRow, "docType" | "refId">;

export interface GateInput {
  readonly docType: WorkflowDocType;
  readonly refId: string;
  readonly branchId: string;
  readonly amountPaisa: number;
  readonly varianceBp?: number | null;
  readonly marginBp?: number | null;
  /** The document number or a short description for the inbox. */
  readonly summary: string;
  /** Who asked for the approval (the document's creator). */
  readonly requestedBy: string;
  /** People who may never approve it (creator, submitter). */
  readonly excludedUserIds: readonly string[];
}

function fingerprintOf(input: GateInput): string {
  return JSON.stringify([
    input.branchId,
    input.amountPaisa,
    input.varianceBp ?? null,
    input.marginBp ?? null,
  ]);
}

async function withdrawRow(
  tx: Tx,
  context: RequestContext,
  request: ApprovalRequestRow,
  reason: string,
): Promise<void> {
  await repository.updateRequest(tx, request.id, {
    status: "cancelled",
    currentLevel: null,
    levelStartedAt: null,
    decidedAt: new Date(),
  });
  await audit.record(tx, context, {
    action: "approval.cancelled",
    entityType: "approval_request",
    entityId: request.id,
    branchId: request.branchId,
    before: { status: "pending", currentLevel: request.currentLevel },
    after: { status: "cancelled", docType: request.docType, refId: request.refId },
    reason,
  });
}

/** The document's last request was rejected and the document has not changed since. */
async function rejectedAsIs(tx: Tx, input: GateInput): Promise<ApprovalRequestRow | null> {
  const latest = await repository.latestRequest(tx, input.docType, input.refId);
  return latest?.status === "rejected" && latest.fingerprint === fingerprintOf(input)
    ? latest
    : null;
}

/**
 * Opens (or refreshes) the document's approval request without deciding anything, so it shows in
 * the inbox from the moment it waits. Returns the pending request, or null when no rule applies.
 */
export async function sync(
  tx: Tx,
  context: RequestContext,
  input: GateInput,
): Promise<ApprovalRequestRow | null> {
  const fingerprint = fingerprintOf(input);
  const rule = pickApprovalRule(
    (await repository.activeRules(tx, input.docType)).map((row) => ({
      ...row,
      conditions: approvalConditionsSchema.parse(row.conditions),
      createdAt: row.createdAt.toISOString(),
    })),
    {
      branchId: input.branchId,
      amountPaisa: input.amountPaisa,
      varianceBp: input.varianceBp ?? null,
      marginBp: input.marginBp ?? null,
    },
  );
  const pending = await repository.lockPendingRequest(tx, input.docType, input.refId);
  if (pending) {
    if (rule && pending.fingerprint === fingerprint) return pending;
    await withdrawRow(tx, context, pending, "The document changed; its approval starts again");
  }
  if (!rule) return null;
  if (!pending && (await rejectedAsIs(tx, input))) return null;
  const now = new Date();
  const request = await repository.insertRequest(tx, {
    id: newId(),
    docType: input.docType,
    refId: input.refId,
    branchId: input.branchId,
    ruleId: rule.id,
    ruleName: rule.name,
    levels: rule.levels,
    summary: input.summary,
    amountPaisa: input.amountPaisa,
    fingerprint,
    status: "pending",
    currentLevel: 1,
    levelStartedAt: now,
    requestedBy: input.requestedBy,
    excludedUserIds: [...new Set(input.excludedUserIds)],
  });
  await audit.record(tx, context, {
    action: "approval.requested",
    entityType: "approval_request",
    entityId: request.id,
    branchId: input.branchId,
    after: {
      docType: input.docType,
      refId: input.refId,
      rule: rule.name,
      levels: rule.levels.length,
      amountPaisa: input.amountPaisa,
    },
  });
  await notifyLevel(tx, request, false);
  return request;
}

/**
 * Records the caller's approval at the current level. `complete` is true when the document may
 * now change state: no rule applies, or this was the last level.
 */
export async function gate(
  tx: Tx,
  context: AuthedContext,
  input: GateInput,
  comment: string | null = null,
): Promise<{ readonly complete: boolean; readonly requestId: string | null }> {
  const rejected = await rejectedAsIs(tx, input);
  if (rejected) {
    throw ruleError(
      BUSINESS_RULES.APPROVAL_STATE,
      "This document was rejected in its approval; change it or cancel it",
      { requestId: rejected.id },
    );
  }
  const request = await sync(tx, context, input);
  if (!request) return { complete: true, requestId: null };
  const steps = await repository.stepsOf(tx, [request.id]);
  const excluded = [...new Set([...request.excludedUserIds, ...input.excludedUserIds])];
  const own = excluded.includes(context.actor.id);
  const selfAllowed = own && (await mayApproveOwn(context.actor, tx));
  const outcome = await deciderFor(tx, context.actor.id, request, steps, excluded, selfAllowed);
  if ("refused" in outcome) throw outcome.refused;
  const basis = own ? await selfApprovalBasis(context.actor, tx) : null;
  if (basis !== null && outcome.decider.onBehalfOf === null) {
    await recordSelfApproval(tx, context, {
      basis,
      rule: BUSINESS_RULES.SELF_APPROVAL,
      entityType: "approval_request",
      entityId: request.id,
      branchId: request.branchId,
      extra: { docType: request.docType, refId: request.refId, level: request.currentLevel },
    });
  }
  const level = request.currentLevel ?? 1;
  const now = new Date();
  await repository.insertStep(tx, {
    id: newId(),
    requestId: request.id,
    level,
    action: "approve",
    approverId: context.actor.id,
    onBehalfOf: outcome.decider.onBehalfOf,
    comment,
  });
  const last = level >= request.levels.length;
  const updated = await repository.updateRequest(
    tx,
    request.id,
    last
      ? { status: "approved", currentLevel: null, levelStartedAt: null, decidedAt: now }
      : { currentLevel: level + 1, levelStartedAt: now, escalated: false },
  );
  await audit.record(tx, context, {
    action: "approval.approved",
    entityType: "approval_request",
    entityId: request.id,
    branchId: request.branchId,
    before: { status: "pending", currentLevel: level },
    after: {
      status: updated.status,
      currentLevel: updated.currentLevel,
      docType: request.docType,
      refId: request.refId,
      onBehalfOf: outcome.decider.onBehalfOf,
    },
    reason: comment,
  });
  if (!last) await notifyLevel(tx, updated, false);
  return { complete: last, requestId: request.id };
}

/**
 * The document was rejected through its own endpoint (or the inbox): the pending request, if
 * any, records the rejection at its current level and closes.
 */
export async function recordRejection(
  tx: Tx,
  context: AuthedContext,
  docType: WorkflowDocType,
  refId: string,
  comment: string,
): Promise<void> {
  const request = await repository.lockPendingRequest(tx, docType, refId);
  if (!request) return;
  await repository.insertStep(tx, {
    id: newId(),
    requestId: request.id,
    level: request.currentLevel ?? 1,
    action: "reject",
    approverId: context.actor.id,
    comment,
  });
  await repository.updateRequest(tx, request.id, {
    status: "rejected",
    currentLevel: null,
    levelStartedAt: null,
    decidedAt: new Date(),
  });
  await audit.record(tx, context, {
    action: "approval.rejected",
    entityType: "approval_request",
    entityId: request.id,
    branchId: request.branchId,
    before: { status: "pending", currentLevel: request.currentLevel },
    after: { status: "rejected", docType, refId },
    reason: comment,
  });
}

/** WFL-03: a rejection from the inbox of a document that has no reject of its own. */
export async function rejectRequest(
  context: AuthedContext,
  request: ApprovalRequestRow,
  comment: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    await recordRejection(tx, context, request.docType, request.refId, comment);
  });
}

/** The document was cancelled, deleted or posted another way: its pending request closes. */
export async function withdraw(
  tx: Tx,
  context: RequestContext,
  docType: WorkflowDocType,
  refId: string,
  reason: string,
): Promise<void> {
  const request = await repository.lockPendingRequest(tx, docType, refId);
  if (request) await withdrawRow(tx, context, request, reason);
}

// Requests and the inbox -------------------------------------------------------------------------

async function requestDtos(
  context: AuthedContext,
  rows: readonly ApprovalRequestRow[],
): Promise<ApprovalRequestDto[]> {
  const steps = await repository.stepsOf(
    db,
    rows.map((row) => row.id),
  );
  const [people, branches] = await Promise.all([
    userRefs(db, [
      ...rows.map((row) => row.requestedBy),
      ...steps.flatMap((step) => [step.approverId, step.onBehalfOf]),
    ]),
    branchRefs(
      db,
      rows.map((row) => row.branchId),
    ),
  ]);
  const selfAllowed = await mayApproveOwn(context.actor);
  const result: ApprovalRequestDto[] = [];
  for (const row of rows) {
    const mine = steps.filter((step) => step.requestId === row.id);
    const branch = branches.get(row.branchId);
    const requestedBy = people(row.requestedBy);
    if (!branch || !requestedBy) throw notFound("Approval request");
    const rejectedAt = mine.find((step) => step.action === "reject")?.level ?? null;
    const approvedLevels = new Set(mine.filter((s) => s.action === "approve").map((s) => s.level));
    const canDecide =
      row.status === "pending" &&
      can(context.actor.permissions, WORKFLOW_DOC_PERMISSIONS[row.docType]) &&
      "decider" in
        (await deciderFor(db, context.actor.id, row, mine, row.excludedUserIds, selfAllowed));
    const ownerOnly = await ownerApprovesLevel(db, row);
    result.push({
      id: row.id,
      docType: row.docType,
      refId: row.refId,
      summary: row.summary,
      branch,
      amountPaisa: row.amountPaisa,
      status: row.status,
      rule: { id: row.ruleId, name: row.ruleName },
      currentLevel: row.currentLevel,
      levels: row.levels.map((raw, index) => {
        const level = approvalLevelSchema.parse(raw);
        const number = index + 1;
        return {
          ...level,
          level: number,
          state:
            rejectedAt === number
              ? ("rejected" as const)
              : approvedLevels.has(number)
                ? ("approved" as const)
                : row.currentLevel === number
                  ? ("current" as const)
                  : ("waiting" as const),
          escalated: mine.some((step) => step.action === "escalate" && step.level === number),
        };
      }),
      steps: mine.map((step) => ({
        level: step.level,
        action: step.action,
        by: people(step.approverId),
        onBehalfOf: people(step.onBehalfOf),
        comment: step.comment,
        at: step.decidedAt.toISOString(),
      })),
      requestedBy,
      requestedAt: row.requestedAt.toISOString(),
      decidedAt: row.decidedAt?.toISOString() ?? null,
      canDecide,
      ownerApprovesLevel: ownerOnly,
    });
  }
  return result;
}

function scopeWhere(context: AuthedContext): SQL | undefined {
  const scope = context.actor.branchIds;
  return scope === "all" ? undefined : inArray(approvalRequests.branchId, [...scope]);
}

/** Document types whose approval permission the caller holds. */
function docTypesFor(context: AuthedContext): WorkflowDocType[] {
  return (Object.keys(WORKFLOW_DOC_PERMISSIONS) as WorkflowDocType[]).filter((docType) =>
    can(context.actor.permissions, WORKFLOW_DOC_PERMISSIONS[docType]),
  );
}

export async function listRequests(
  context: AuthedContext,
  query: z.output<typeof approvalRequestListQuerySchema>,
): Promise<{ rows: ApprovalRequestDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const visibleTypes = docTypesFor(context);
  const where = and(
    scopeWhere(context),
    visibleTypes.length > 0 ? inArray(approvalRequests.docType, visibleTypes) : sql`false`,
    query.status ? eq(approvalRequests.status, query.status) : undefined,
    query.mine ? eq(approvalRequests.status, "pending") : undefined,
    query.docType ? eq(approvalRequests.docType, query.docType) : undefined,
    query.branchId ? eq(approvalRequests.branchId, query.branchId) : undefined,
    query.refId ? eq(approvalRequests.refId, query.refId) : undefined,
    query.q ? sql`${approvalRequests.summary} ilike ${`%${query.q}%`}` : undefined,
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const column =
    query.sort.field === "amountPaisa"
      ? approvalRequests.amountPaisa
      : approvalRequests.requestedAt;
  const order = [by(column), asc(approvalRequests.id)];
  if (!query.mine) {
    const { rows, total } = await repository.listRequests(db, where, order, pageWindow(query));
    return { rows: await requestDtos(context, rows), total };
  }
  // Only what the caller can decide now: worked out per request, then paged.
  const { rows } = await repository.listRequests(db, where, order, null);
  const decidable = (await requestDtos(context, rows)).filter((dto) => dto.canDecide);
  const window = pageWindow(query);
  return {
    rows: decidable.slice(window.offset, window.offset + window.limit),
    total: decidable.length,
  };
}

export async function getRequest(context: AuthedContext, id: string): Promise<ApprovalRequestDto> {
  const row = await repository.findRequest(db, id);
  if (
    !row ||
    !isBranchVisible(context, row.branchId) ||
    !docTypesFor(context).includes(row.docType)
  ) {
    throw notFound("Approval request");
  }
  const [dto] = await requestDtos(context, [row]);
  if (!dto) throw notFound("Approval request");
  return dto;
}

/** The pending request the inbox acts on; the caller holds the document's approval permission. */
export async function requestForDecision(
  context: AuthedContext,
  id: string,
): Promise<ApprovalRequestRow> {
  const row = await repository.findRequest(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Approval request");
  const permission = WORKFLOW_DOC_PERMISSIONS[row.docType];
  if (!can(context.actor.permissions, permission)) {
    throw forbidden("You do not have permission to do this", { permission });
  }
  if (row.status !== "pending") {
    throw ruleError(BUSINESS_RULES.APPROVAL_STATE, "This approval is no longer pending", {
      status: row.status,
    });
  }
  return row;
}

/** WFL-03: a reject from the inbox needs the same eligibility as an approval of the level. */
export async function assertCanReject(
  context: AuthedContext,
  request: ApprovalRequestRow,
): Promise<void> {
  const steps = await repository.stepsOf(db, [request.id]);
  const outcome = await deciderFor(
    db,
    context.actor.id,
    request,
    steps,
    request.excludedUserIds,
    await mayApproveOwn(context.actor),
  );
  if ("refused" in outcome) throw outcome.refused;
}

// Escalation -------------------------------------------------------------------------------------

/** WFL-02 (job `approval-escalation`): levels past their hours open to the escalation roles. */
export async function escalateDue(now = new Date()): Promise<{ escalated: number }> {
  const context = systemContext(`job:approval-escalation:${newId()}`);
  return db.transaction(async (tx) => {
    const due = await repository.dueForEscalation(tx, now);
    for (const request of due) {
      const updated = await repository.updateRequest(tx, request.id, { escalated: true });
      await repository.insertStep(tx, {
        id: newId(),
        requestId: request.id,
        level: request.currentLevel ?? 1,
        action: "escalate",
        approverId: null,
        comment: `No decision within ${String(levelOf(request)?.escalateAfterHours ?? 0)} hours`,
      });
      await audit.record(tx, context, {
        action: "approval.escalated",
        entityType: "approval_request",
        entityId: request.id,
        branchId: request.branchId,
        after: {
          level: request.currentLevel,
          waitedHours: Math.floor(
            (now.getTime() - (request.levelStartedAt ?? now).getTime()) / HOUR_MS,
          ),
        },
      });
      await notifyLevel(tx, updated, true);
    }
    return { escalated: due.length };
  });
}

// Delegations ------------------------------------------------------------------------------------

async function delegationDtos(rows: readonly repository.DelegationRow[]): Promise<DelegationDto[]> {
  const people = await userRefs(
    db,
    rows.flatMap((row) => [row.fromUser, row.toUser, row.createdBy]),
  );
  return rows.map((row) => {
    const from = people(row.fromUser);
    const to = people(row.toUser);
    const createdBy = people(row.createdBy);
    if (!from || !to || !createdBy) throw notFound("User");
    return {
      id: row.id,
      from,
      to,
      fromDate: row.fromDate,
      toDate: row.toDate,
      docTypes: row.docTypes,
      reason: row.reason,
      createdBy,
      createdAt: row.createdAt.toISOString(),
      cancelledAt: row.cancelledAt?.toISOString() ?? null,
    };
  });
}

export async function listDelegations(
  context: AuthedContext,
  query: z.output<typeof delegationListQuerySchema>,
): Promise<{ rows: DelegationDto[]; total: number }> {
  if (query.scope === "all" && !can(context.actor.permissions, "approval_rule.manage")) {
    throw forbidden("You do not have permission to do this", {
      permission: "approval_rule.manage",
    });
  }
  const day = today();
  const where = and(
    query.scope === "mine" ? repository.involving(context.actor.id) : undefined,
    query.active === true
      ? and(isNull(delegations.cancelledAt), gte(delegations.toDate, day))
      : query.active === false
        ? or(sql`${delegations.cancelledAt} is not null`, sql`${delegations.toDate} < ${day}`)
        : undefined,
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const column = query.sort.field === "createdAt" ? delegations.createdAt : delegations.fromDate;
  const { rows, total } = await repository.listDelegations(
    db,
    where,
    [by(column), asc(delegations.id)],
    pageWindow(query),
  );
  return { rows: await delegationDtos(rows), total };
}

export async function createDelegation(
  context: AuthedContext,
  body: z.output<typeof createDelegationBodySchema>,
): Promise<{ delegation: DelegationDto; created: boolean }> {
  const fromUser = body.fromUserId ?? context.actor.id;
  const existing = await repository.findDelegation(db, body.id);
  if (existing) {
    if (existing.fromUser !== fromUser || existing.toUser !== body.toUserId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different delegation has this id");
    }
    const [dto] = await delegationDtos([existing]);
    if (!dto) throw notFound("Delegation");
    return { delegation: dto, created: false };
  }
  if (fromUser !== context.actor.id && !can(context.actor.permissions, "approval_rule.manage")) {
    throw forbidden("Only someone who manages approval rules delegates for another person", {
      permission: "approval_rule.manage",
    });
  }
  if (fromUser === body.toUserId) {
    throw ruleError(BUSINESS_RULES.DELEGATION_INVALID, "Choose someone other than the person away");
  }
  if (body.toDate < today()) {
    throw invalid("toDate", "The delegation would already be over");
  }
  const people = new Map(
    (await repository.staffUsers(db, [fromUser, body.toUserId])).map((user) => [user.id, user]),
  );
  for (const id of [fromUser, body.toUserId]) {
    const user = people.get(id);
    if (!user || !user.isActive || user.type !== "staff") {
      throw ruleError(BUSINESS_RULES.DELEGATION_INVALID, "Both people must be active staff users");
    }
  }
  await db.transaction(async (tx) => {
    const clash = await repository.overlapping(tx, fromUser, body.fromDate, body.toDate);
    if (clash.length > 0) {
      throw ruleError(
        BUSINESS_RULES.DELEGATION_INVALID,
        "These dates overlap another delegation of the same person; end that one first",
        { delegationId: clash[0]?.id },
      );
    }
    await repository.insertDelegation(tx, {
      id: body.id,
      fromUser,
      toUser: body.toUserId,
      fromDate: body.fromDate,
      toDate: body.toDate,
      docTypes: body.docTypes,
      reason: body.reason,
      createdBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "delegation.created",
      entityType: "delegation",
      entityId: body.id,
      branchId: null,
      after: {
        fromUser,
        toUser: body.toUserId,
        fromDate: body.fromDate,
        toDate: body.toDate,
        docTypes: body.docTypes,
      },
      reason: body.reason,
    });
  });
  const row = await repository.findDelegation(db, body.id);
  if (!row) throw notFound("Delegation");
  const [dto] = await delegationDtos([row]);
  if (!dto) throw notFound("Delegation");
  return { delegation: dto, created: true };
}

export async function cancelDelegation(context: AuthedContext, id: string): Promise<DelegationDto> {
  const row = await repository.findDelegation(db, id);
  const manager = can(context.actor.permissions, "approval_rule.manage");
  if (!row || (!manager && row.fromUser !== context.actor.id && row.toUser !== context.actor.id)) {
    throw notFound("Delegation");
  }
  if (!row.cancelledAt) {
    await db.transaction(async (tx) => {
      await repository.cancelDelegation(tx, id, context.actor.id);
      await audit.record(tx, context, {
        action: "delegation.cancelled",
        entityType: "delegation",
        entityId: id,
        branchId: null,
        before: { fromDate: row.fromDate, toDate: row.toDate },
      });
    });
  }
  const fresh = await repository.findDelegation(db, id);
  if (!fresh) throw notFound("Delegation");
  const [dto] = await delegationDtos([fresh]);
  if (!dto) throw notFound("Delegation");
  return dto;
}

// Segregation of duties --------------------------------------------------------------------------

/** D-272: the owner's approvals of documents they created, for review beside the conflicts. */
export async function selfApprovals(
  query: SelfApprovalListQuery,
): Promise<{ rows: SelfApprovalDto[]; total: number }> {
  const { rows, total } = await repository.selfApprovals(db, {
    from: query.from ? businessDateStart(query.from) : null,
    before: query.to ? businessDateStart(addBusinessDays(query.to, 1)) : null,
    page: query.page,
    pageSize: query.pageSize,
  });
  return {
    total,
    rows: rows.map((row) => {
      const after = (row.after ?? {}) as { rule?: unknown };
      return {
        id: row.id,
        at: row.at.toISOString(),
        user: { id: row.actorId ?? "", name: row.actorName ?? "Unknown" },
        branch: row.branchId && row.branchCode ? { id: row.branchId, code: row.branchCode } : null,
        entityType: row.entityType,
        entityId: row.entityId,
        rule: typeof after.rule === "string" ? after.rule : BUSINESS_RULES.SELF_APPROVAL,
      };
    }),
  };
}

/** WFL-04: active staff (owners aside) whose roles together hold a conflicting pair. */
export async function sodReport(): Promise<SodConflictDto[]> {
  const rows = await repository.activeStaffPermissions(db);
  const byUser = new Map<
    string,
    { name: string; username: string; roles: Set<string>; permissions: Set<string> }
  >();
  for (const row of rows) {
    const entry = byUser.get(row.id) ?? {
      name: row.name,
      username: row.username,
      roles: new Set<string>(),
      permissions: new Set<string>(),
    };
    entry.roles.add(row.roleKey);
    if (row.permission && isPermission(row.permission)) entry.permissions.add(row.permission);
    byUser.set(row.id, entry);
  }
  const result: SodConflictDto[] = [];
  for (const [id, entry] of byUser) {
    if (entry.roles.has("owner")) continue;
    const conflicts = sodConflicts(entry.permissions);
    if (conflicts.length === 0) continue;
    result.push({
      user: { id, name: entry.name, username: entry.username },
      roles: [...entry.roles].sort(),
      conflicts,
    });
  }
  return result;
}
