/**
 * Tasks and checklists (task 7.4, WFL-05, D-165).
 *
 * - Tasks belong to a branch, are given to one person or to a role at the branch, may link to a
 *   document, and carry a checklist; a task is done only when every required item is ticked.
 * - Recurring checklists (opening, closing, weekly, monthly) become tasks each day they are due,
 *   for each of their branches; price changes applied yesterday become a "change the shelf
 *   labels" task and stock about to expire an "expiry pull" task, per branch (job
 *   `task-generation`, once per branch and day by source key).
 * - The assignee (or a holder of the role at the branch) ticks items, starts and completes;
 *   `task.manage` creates, edits, reassigns, reopens and cancels.
 */
import {
  CONFLICT_REASONS,
  addBusinessDays,
  businessDateEnd,
  businessDateOf,
  businessDateStart,
  can,
  divRoundHalfUp,
  formatBDT,
  formatQty,
  milliQty,
  paisa,
  templateDueOn,
  type TaskCompletionRowDto,
  type TaskDto,
  type TaskTemplateDto,
  type createTaskBodySchema,
  type createTaskTemplateBodySchema,
  type taskActionBodySchema,
  type taskCompletionQuerySchema,
  type taskListQuerySchema,
  type taskTemplateBodySchema,
  type taskTemplateListQuerySchema,
  type updateTaskBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, gte, inArray, lt, or, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { roles, taskTemplates, tasks, type StoredChecklistItem } from "../../db/schema";
import { AppError, conflictError, forbidden, notFound } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import { systemContext, type AuthedContext, type RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, branchRefs, isBranchVisible } from "../inventory/scope";
import { notify } from "../notifications/notify";
import { getSetting } from "../org/settings.service";
import { userRefs } from "../purchasing/common";
import { readableDocument } from "./documents";
import * as repository from "./tasks.repository";
import type { TaskRow, TaskTemplateRow } from "./tasks.repository";
import { accessOf, roleKeysOf } from "./workflow.repository";

const PRIORITY_ORDER = sql`case ${tasks.priority} when 'urgent' then 0 when 'high' then 1 when 'normal' then 2 else 3 end`;

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

function invalidState(message: string, status: string): AppError {
  return conflictError(CONFLICT_REASONS.INVALID_STATE, message, { status });
}

export function checklistFrom(
  items: readonly { label: string; required: boolean }[],
): StoredChecklistItem[] {
  return items.map((item) => ({
    id: newId(),
    label: item.label,
    required: item.required,
    done: false,
    doneBy: null,
    doneAt: null,
    note: null,
  }));
}

// DTOs -------------------------------------------------------------------------------------------

async function roleRefs(
  database: DbOrTx,
  ids: readonly (string | null)[],
): Promise<Map<string, { id: string; key: string; name: string }>> {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0) return new Map();
  const rows = await database
    .select({ id: roles.id, key: roles.key, name: roles.name })
    .from(roles)
    .where(inArray(roles.id, wanted));
  return new Map(rows.map((row) => [row.id, row]));
}

async function taskDtos(database: DbOrTx, rows: readonly TaskRow[]): Promise<TaskDto[]> {
  const templateIds = [...new Set(rows.flatMap((row) => (row.templateId ? [row.templateId] : [])))];
  const [people, branches, roleMap, templates] = await Promise.all([
    userRefs(database, [
      ...rows.flatMap((row) => [row.assignedToUserId, row.createdBy, row.completedBy]),
      ...rows.flatMap((row) => row.checklist.map((item) => item.doneBy)),
    ]),
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    roleRefs(
      database,
      rows.map((row) => row.assignedToRoleId),
    ),
    templateIds.length === 0
      ? []
      : database
          .select({ id: taskTemplates.id, name: taskTemplates.name })
          .from(taskTemplates)
          .where(inArray(taskTemplates.id, templateIds)),
  ]);
  const now = Date.now();
  return rows.map((row) => {
    const branch = branches.get(row.branchId);
    if (!branch) throw notFound("Task");
    const open = row.status === "open" || row.status === "in_progress";
    return {
      id: row.id,
      branch,
      title: row.title,
      description: row.description,
      priority: row.priority,
      status: row.status,
      source: row.source,
      template: templates.find((template) => template.id === row.templateId) ?? null,
      dueAt: row.dueAt?.toISOString() ?? null,
      overdue: open && row.dueAt !== null && row.dueAt.getTime() < now,
      assignedTo: people(row.assignedToUserId),
      assignedRole: row.assignedToRoleId ? (roleMap.get(row.assignedToRoleId) ?? null) : null,
      ref: row.refType && row.refId ? { type: row.refType, id: row.refId } : null,
      checklist: row.checklist.map((item) => ({
        id: item.id,
        label: item.label,
        required: item.required,
        done: item.done,
        doneBy: people(item.doneBy),
        doneAt: item.doneAt,
        note: item.note,
      })),
      progress: {
        done: row.checklist.filter((item) => item.done).length,
        total: row.checklist.length,
      },
      createdBy: people(row.createdBy),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      startedAt: row.startedAt?.toISOString() ?? null,
      completedAt: row.completedAt?.toISOString() ?? null,
      completedBy: people(row.completedBy),
      late:
        row.completedAt !== null &&
        row.dueAt !== null &&
        row.completedAt.getTime() > row.dueAt.getTime(),
    };
  });
}

function snapshot(row: TaskRow) {
  return {
    title: row.title,
    status: row.status,
    priority: row.priority,
    dueAt: row.dueAt?.toISOString() ?? null,
    assignedToUserId: row.assignedToUserId,
    assignedToRoleId: row.assignedToRoleId,
    done: row.checklist.filter((item) => item.done).length,
    items: row.checklist.length,
  };
}

// Reading ----------------------------------------------------------------------------------------

async function visibleTask(context: AuthedContext, id: string): Promise<TaskRow> {
  const row = await repository.findTask(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Task");
  return row;
}

export async function get(context: AuthedContext, id: string): Promise<TaskDto> {
  const [dto] = await taskDtos(db, [await visibleTask(context, id)]);
  if (!dto) throw notFound("Task");
  return dto;
}

function mineWhere(context: AuthedContext, roleIds: readonly string[]): SQL | undefined {
  return or(
    eq(tasks.assignedToUserId, context.actor.id),
    roleIds.length > 0 ? inArray(tasks.assignedToRoleId, [...roleIds]) : undefined,
  );
}

async function actorRoleIds(context: AuthedContext): Promise<string[]> {
  const access = (await accessOf(db, [context.actor.id])).get(context.actor.id);
  return [...(access?.roleIds ?? [])];
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof taskListQuerySchema>,
): Promise<{ rows: TaskDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const scope = context.actor.branchIds;
  const now = new Date();
  const where = and(
    scope === "all" ? undefined : inArray(tasks.branchId, [...scope]),
    query.branchId ? eq(tasks.branchId, query.branchId) : undefined,
    query.status ? eq(tasks.status, query.status) : undefined,
    query.source ? eq(tasks.source, query.source) : undefined,
    query.mine ? mineWhere(context, await actorRoleIds(context)) : undefined,
    query.overdue
      ? and(inArray(tasks.status, ["open", "in_progress"]), lt(tasks.dueAt, now))
      : undefined,
    query.refType ? eq(tasks.refType, query.refType) : undefined,
    query.refId ? eq(tasks.refId, query.refId) : undefined,
    query.from ? gte(tasks.dueAt, businessDateStart(query.from)) : undefined,
    query.to ? lt(tasks.dueAt, businessDateEnd(query.to)) : undefined,
    query.q ? sql`${tasks.title} ilike ${`%${query.q}%`}` : undefined,
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const order =
    query.sort.field === "priority"
      ? [by(PRIORITY_ORDER), asc(tasks.dueAt), asc(tasks.id)]
      : query.sort.field === "createdAt"
        ? [by(tasks.createdAt), asc(tasks.id)]
        : [
            sql`${tasks.dueAt} ${query.sort.direction === "asc" ? sql`asc` : sql`desc`} nulls last`,
            asc(tasks.id),
          ];
  const { rows, total } = await repository.listTasks(db, where, order, pageWindow(query));
  return { rows: await taskDtos(db, rows), total };
}

// Assignment checks -------------------------------------------------------------------------------

async function checkAssignee(
  database: DbOrTx,
  branchId: string,
  userId: string | null,
  roleId: string | null,
): Promise<void> {
  if (userId) {
    const person = (await accessOf(database, [userId])).get(userId);
    const works =
      person &&
      person.isActive &&
      (person.branchIds === "all" || person.branchIds.has(branchId)) &&
      (person.roleKeys.includes("owner") || person.permissions.has("task.view"));
    if (!works) {
      throw invalid("assignedToUserId", "Choose an active user of this branch who can see tasks");
    }
  }
  if (roleId) {
    const [role] = await roleKeysOf(database, [roleId]);
    if (!role || !role.isActive || role.audience !== "staff") {
      throw invalid("assignedToRoleId", "Choose an active staff role");
    }
  }
}

/** The caller is the assignee, holds the assigned role at the branch, or manages tasks. */
async function assertCanWork(context: AuthedContext, row: TaskRow): Promise<void> {
  if (can(context.actor.permissions, "task.manage")) return;
  if (row.assignedToUserId === context.actor.id) return;
  if (row.assignedToRoleId && (await actorRoleIds(context)).includes(row.assignedToRoleId)) return;
  if (!row.assignedToUserId && !row.assignedToRoleId) return;
  throw forbidden("This task is given to someone else");
}

async function notifyAssignee(database: DbOrTx, row: TaskRow): Promise<void> {
  const base = {
    branchId: row.branchId,
    type: "workflow.task",
    title: `Task: ${row.title}`,
    body: row.dueAt ? `Due ${businessDateOf(row.dueAt)}` : null,
    link: `/tasks/${row.id}`,
    data: { taskId: row.id },
    key: `task:${row.id}:${row.assignedToUserId ?? row.assignedToRoleId ?? "branch"}`,
  };
  if (row.assignedToUserId) {
    await notify(database, { ...base, audience: { userId: row.assignedToUserId } });
  } else if (row.assignedToRoleId) {
    const [role] = await roleKeysOf(database, [row.assignedToRoleId]);
    if (role) await notify(database, { ...base, audience: { roleKey: role.key } });
  }
}

// Writing ----------------------------------------------------------------------------------------

export async function create(
  context: AuthedContext,
  body: z.output<typeof createTaskBodySchema>,
): Promise<{ task: TaskDto; created: boolean }> {
  const existing = await repository.findTask(db, body.id);
  if (existing) {
    if (existing.branchId !== body.branchId || existing.title !== body.title) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different task has this id");
    }
    return { task: await get(context, existing.id), created: false };
  }
  assertBranchInScope(context, body.branchId);
  if (body.refType && body.refId) {
    const located = await readableDocument(db, context, body.refType, body.refId);
    if (!located.businessWide && !located.branchIds.includes(body.branchId)) {
      throw invalid("refId", "The document belongs to another branch");
    }
  }
  await checkAssignee(db, body.branchId, body.assignedToUserId, body.assignedToRoleId);
  await db.transaction(async (tx) => {
    await repository.insertTask(tx, {
      id: body.id,
      branchId: body.branchId,
      source: "manual",
      title: body.title,
      description: body.description,
      priority: body.priority,
      dueAt: body.dueAt ? new Date(body.dueAt) : null,
      assignedToUserId: body.assignedToUserId,
      assignedToRoleId: body.assignedToRoleId,
      refType: body.refType,
      refId: body.refId,
      checklist: checklistFrom(body.checklist),
      createdBy: context.actor.id,
    });
    const row = await repository.findTask(tx, body.id);
    if (!row) throw notFound("Task");
    await audit.record(tx, context, {
      action: "task.created",
      entityType: "task",
      entityId: body.id,
      branchId: body.branchId,
      after: snapshot(row),
    });
    await notifyAssignee(tx, row);
  });
  return { task: await get(context, body.id), created: true };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateTaskBodySchema>,
): Promise<TaskDto> {
  const current = await visibleTask(context, id);
  const userId =
    body.assignedToUserId !== undefined
      ? body.assignedToUserId
      : body.assignedToRoleId
        ? null
        : current.assignedToUserId;
  const roleId =
    body.assignedToRoleId !== undefined
      ? body.assignedToRoleId
      : body.assignedToUserId
        ? null
        : current.assignedToRoleId;
  await checkAssignee(
    db,
    current.branchId,
    userId !== current.assignedToUserId ? userId : null,
    roleId !== current.assignedToRoleId ? roleId : null,
  );
  await db.transaction(async (tx) => {
    const row = await repository.lockTask(tx, id);
    if (!row) throw notFound("Task");
    if (row.status === "done" || row.status === "cancelled") {
      throw invalidState("A finished task cannot be changed; reopen it first", row.status);
    }
    if (body.ifUnmodifiedSince && row.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)) {
      throw conflictError(
        CONFLICT_REASONS.STALE,
        "Someone else changed this task. Reload and try again.",
      );
    }
    const updated = await repository.updateTask(tx, id, {
      ...(body.title !== undefined ? { title: body.title } : {}),
      ...(body.description !== undefined ? { description: body.description } : {}),
      ...(body.priority !== undefined ? { priority: body.priority } : {}),
      ...(body.dueAt !== undefined ? { dueAt: body.dueAt ? new Date(body.dueAt) : null } : {}),
      assignedToUserId: userId,
      assignedToRoleId: roleId,
    });
    await audit.record(tx, context, {
      action: "task.updated",
      entityType: "task",
      entityId: id,
      branchId: row.branchId,
      before: snapshot(row),
      after: snapshot(updated),
    });
    if (userId !== row.assignedToUserId || roleId !== row.assignedToRoleId) {
      await notifyAssignee(tx, updated);
    }
  });
  return get(context, id);
}

export async function checkItem(
  context: AuthedContext,
  id: string,
  itemId: string,
  body: { done: boolean; note: string | null },
): Promise<TaskDto> {
  const visible = await visibleTask(context, id);
  await assertCanWork(context, visible);
  await db.transaction(async (tx) => {
    const row = await repository.lockTask(tx, id);
    if (!row) throw notFound("Task");
    if (row.status === "done" || row.status === "cancelled") {
      throw invalidState("The task is finished", row.status);
    }
    const item = row.checklist.find((candidate) => candidate.id === itemId);
    if (!item) throw notFound("Checklist item");
    const now = new Date();
    const checklist = row.checklist.map((candidate) =>
      candidate.id === itemId
        ? {
            ...candidate,
            done: body.done,
            doneBy: body.done ? context.actor.id : null,
            doneAt: body.done ? now.toISOString() : null,
            note: body.note,
          }
        : candidate,
    );
    await repository.updateTask(tx, id, {
      checklist,
      ...(row.status === "open" ? { status: "in_progress" as const, startedAt: now } : {}),
    });
    await audit.record(tx, context, {
      action: "task.item_checked",
      entityType: "task",
      entityId: id,
      branchId: row.branchId,
      before: { item: item.label, done: item.done },
      after: { item: item.label, done: body.done },
      reason: body.note,
    });
  });
  return get(context, id);
}

export async function act(
  context: AuthedContext,
  id: string,
  body: z.output<typeof taskActionBodySchema>,
): Promise<TaskDto> {
  const visible = await visibleTask(context, id);
  const managing = body.action === "reopen" || body.action === "cancel";
  if (managing && !can(context.actor.permissions, "task.manage")) {
    throw forbidden("You do not have permission to do this", { permission: "task.manage" });
  }
  if (!managing) await assertCanWork(context, visible);
  await db.transaction(async (tx) => {
    const row = await repository.lockTask(tx, id);
    if (!row) throw notFound("Task");
    const now = new Date();
    let values: Partial<typeof tasks.$inferInsert>;
    let action: "task.started" | "task.completed" | "task.reopened" | "task.cancelled";
    switch (body.action) {
      case "start":
        if (row.status !== "open")
          throw invalidState("Only an open task can be started", row.status);
        values = { status: "in_progress", startedAt: now };
        action = "task.started";
        break;
      case "complete": {
        if (row.status !== "open" && row.status !== "in_progress") {
          throw invalidState("Only an open task can be completed", row.status);
        }
        const missing = row.checklist.filter((item) => item.required && !item.done);
        if (missing.length > 0) {
          throw invalid(
            "checklist",
            `Tick every required item first (${String(missing.length)} left)`,
          );
        }
        values = {
          status: "done",
          startedAt: row.startedAt ?? now,
          completedAt: now,
          completedBy: context.actor.id,
        };
        action = "task.completed";
        break;
      }
      case "reopen":
        if (row.status !== "done" && row.status !== "cancelled") {
          throw invalidState("Only a finished task can be reopened", row.status);
        }
        values = {
          status: "open",
          completedAt: null,
          completedBy: null,
          cancelledAt: null,
          cancelledBy: null,
        };
        action = "task.reopened";
        break;
      case "cancel":
        if (row.status === "done" || row.status === "cancelled") {
          throw invalidState("The task is already finished", row.status);
        }
        values = { status: "cancelled", cancelledAt: now, cancelledBy: context.actor.id };
        action = "task.cancelled";
        break;
    }
    const updated = await repository.updateTask(tx, id, values);
    await audit.record(tx, context, {
      action,
      entityType: "task",
      entityId: id,
      branchId: row.branchId,
      before: snapshot(row),
      after: snapshot(updated),
      reason: body.note,
    });
  });
  return get(context, id);
}

// Recurring checklists ---------------------------------------------------------------------------

async function templateDtos(
  database: DbOrTx,
  rows: readonly TaskTemplateRow[],
): Promise<TaskTemplateDto[]> {
  const [branches, roleMap] = await Promise.all([
    branchRefs(
      database,
      rows.flatMap((row) => row.branchIds),
    ),
    roleRefs(
      database,
      rows.map((row) => row.assignedToRoleId),
    ),
  ]);
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    title: row.title,
    description: row.description,
    priority: row.priority,
    checklist: row.checklist,
    recurrence: row.recurrence,
    weekday: row.weekday,
    monthDay: row.monthDay,
    dueTime: row.dueTime,
    branches: row.branchIds.flatMap((branchId) => {
      const branch = branches.get(branchId);
      return branch ? [branch] : [];
    }),
    assignedRole: row.assignedToRoleId ? (roleMap.get(row.assignedToRoleId) ?? null) : null,
    isActive: row.isActive,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
}

export async function listTemplates(
  query: z.output<typeof taskTemplateListQuerySchema>,
): Promise<{ rows: TaskTemplateDto[]; total: number }> {
  const where = and(
    query.active === "all" ? undefined : eq(taskTemplates.isActive, query.active === "active"),
    query.q ? sql`${taskTemplates.name} ilike ${`%${query.q}%`}` : undefined,
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const column = query.sort.field === "createdAt" ? taskTemplates.createdAt : taskTemplates.name;
  const { rows, total } = await repository.listTemplates(
    db,
    where,
    [by(column), asc(taskTemplates.id)],
    pageWindow(query),
  );
  return { rows: await templateDtos(db, rows), total };
}

export async function getTemplate(id: string): Promise<TaskTemplateDto> {
  const row = await repository.findTemplate(db, id);
  if (!row) throw notFound("Recurring checklist");
  const [dto] = await templateDtos(db, [row]);
  if (!dto) throw notFound("Recurring checklist");
  return dto;
}

async function checkTemplate(
  context: AuthedContext,
  body: z.output<typeof taskTemplateBodySchema>,
): Promise<void> {
  for (const branchId of body.branchIds) assertBranchInScope(context, branchId);
  if (body.branchIds.length === 0 && context.actor.branchIds !== "all") {
    throw invalid("branchIds", "Choose the branches (you do not work at every branch)");
  }
  await checkAssignee(db, body.branchIds[0] ?? "", null, body.assignedToRoleId);
}

function templateValues(body: z.output<typeof taskTemplateBodySchema>) {
  return {
    name: body.name,
    title: body.title,
    description: body.description,
    priority: body.priority,
    checklist: body.checklist,
    recurrence: body.recurrence,
    weekday: body.weekday,
    monthDay: body.monthDay,
    dueTime: body.dueTime,
    branchIds: body.branchIds,
    assignedToRoleId: body.assignedToRoleId,
    isActive: body.isActive,
  };
}

export async function createTemplate(
  context: AuthedContext,
  body: z.output<typeof createTaskTemplateBodySchema>,
): Promise<{ template: TaskTemplateDto; created: boolean }> {
  const existing = await repository.findTemplate(db, body.id);
  if (existing) {
    if (existing.name !== body.name) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different checklist has this id");
    }
    return { template: await getTemplate(existing.id), created: false };
  }
  await checkTemplate(context, body);
  await db.transaction(async (tx) => {
    await tx
      .insert(taskTemplates)
      .values({ id: body.id, ...templateValues(body), createdBy: context.actor.id });
    await audit.record(tx, context, {
      action: "task_template.created",
      entityType: "task_template",
      entityId: body.id,
      branchId: null,
      after: templateValues(body),
    });
  });
  return { template: await getTemplate(body.id), created: true };
}

export async function updateTemplate(
  context: AuthedContext,
  id: string,
  body: z.output<typeof taskTemplateBodySchema>,
): Promise<TaskTemplateDto> {
  const row = await repository.findTemplate(db, id);
  if (!row) throw notFound("Recurring checklist");
  await checkTemplate(context, body);
  await db.transaction(async (tx) => {
    await tx
      .update(taskTemplates)
      .set({ ...templateValues(body), updatedAt: new Date() })
      .where(eq(taskTemplates.id, id));
    await audit.record(tx, context, {
      action: "task_template.updated",
      entityType: "task_template",
      entityId: id,
      branchId: null,
      before: { name: row.name, isActive: row.isActive, recurrence: row.recurrence },
      after: templateValues(body),
    });
  });
  return getTemplate(id);
}

// Generation (job `task-generation`) -------------------------------------------------------------

/** Opens a system task unless its `sourceKey` is taken at the branch; true when it opened one. */
export async function generated(
  tx: Tx,
  context: RequestContext,
  values: typeof tasks.$inferInsert & { branchId: string },
): Promise<boolean> {
  const inserted = await repository.insertTask(tx, values);
  if (!inserted) return false;
  const row = await repository.findTask(tx, values.id);
  if (!row) return false;
  await audit.record(tx, context, {
    action: "task.created",
    entityType: "task",
    entityId: row.id,
    branchId: row.branchId,
    after: { ...snapshot(row), source: row.source },
  });
  await notifyAssignee(tx, row);
  return true;
}

/**
 * WFL-05: the day's tasks for every active branch — due recurring checklists, yesterday's price
 * changes to put on the shelf, and stock to pull before it expires. Safe to run again.
 */
export async function generateFor(day: string): Promise<{ created: number }> {
  const context = systemContext(`job:task-generation:${newId()}`);
  const branchIds = await repository.activeBranchIds(db);
  const templates = (await repository.activeTemplates(db)).filter((template) =>
    templateDueOn(template, day),
  );
  const inventoryRole = await repository.roleByKey(db, "inventory");
  const yesterday = addBusinessDays(day, -1);
  let created = 0;
  for (const branchId of branchIds) {
    await db.transaction(async (tx) => {
      for (const template of templates) {
        if (template.branchIds.length > 0 && !template.branchIds.includes(branchId)) continue;
        const ok = await generated(tx, context, {
          id: newId(),
          branchId,
          source: "template",
          sourceKey: `template:${template.id}:${day}`,
          templateId: template.id,
          title: template.title,
          description: template.description,
          priority: template.priority,
          dueAt: new Date(`${day}T${template.dueTime}:00+06:00`),
          assignedToRoleId: template.assignedToRoleId,
          checklist: checklistFrom(template.checklist),
        });
        if (ok) created += 1;
      }
      const prices = await repository.pricesChangedOn(
        tx,
        branchId,
        businessDateStart(yesterday),
        businessDateEnd(yesterday),
      );
      if (prices.length > 0) {
        const ok = await generated(tx, context, {
          id: newId(),
          branchId,
          source: "price_change",
          sourceKey: `price_change:${day}`,
          title: `Change shelf labels: ${String(prices.length)} new price${prices.length === 1 ? "" : "s"}`,
          description: `Prices changed on ${yesterday}. Print the new labels and put them on the shelf.`,
          priority: "high",
          dueAt: new Date(`${day}T12:00:00+06:00`),
          assignedToRoleId: inventoryRole?.id ?? null,
          checklist: checklistFrom(
            prices.map((price) => ({
              label: `${price.sku} ${price.name} — ${formatBDT(paisa(price.newPricePaisa))}`.slice(
                0,
                200,
              ),
              required: true,
            })),
          ),
        });
        if (ok) created += 1;
      }
      const ahead = await getSetting("inventory.expiryPullDaysAhead", branchId, tx);
      const expiring = await repository.expiringBatches(tx, branchId, addBusinessDays(day, ahead));
      if (expiring.length > 0) {
        const ok = await generated(tx, context, {
          id: newId(),
          branchId,
          source: "expiry_pull",
          sourceKey: `expiry_pull:${day}`,
          title: `Expiry pull: ${String(expiring.length)} batch${expiring.length === 1 ? "" : "es"}`,
          description: `Take off the shelf what expires on or before ${addBusinessDays(day, ahead)}, then record a write-off.`,
          priority: "urgent",
          dueAt: new Date(`${day}T10:00:00+06:00`),
          assignedToRoleId: inventoryRole?.id ?? null,
          checklist: checklistFrom(
            expiring.map((batch) => ({
              label:
                `${batch.sku} ${batch.name} — batch ${batch.batchNo ?? "-"}, expires ${batch.expiryDate}, ${formatQty(milliQty(batch.qtyMilli))}`.slice(
                  0,
                  200,
                ),
              required: true,
            })),
          ),
        });
        if (ok) created += 1;
      }
    });
  }
  return { created };
}

// Completion tracking ----------------------------------------------------------------------------

export async function completion(
  context: AuthedContext,
  query: z.output<typeof taskCompletionQuerySchema>,
): Promise<TaskCompletionRowDto[]> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const scope = query.branchId
    ? [query.branchId]
    : context.actor.branchIds === "all"
      ? "all"
      : [...context.actor.branchIds];
  const rows = await repository.completion(
    db,
    businessDateStart(query.from),
    businessDateEnd(query.to),
    scope,
    new Date(),
  );
  const branches = await branchRefs(
    db,
    rows.map((row) => row.branchId),
  );
  return rows
    .flatMap((row) => {
      const branch = branches.get(row.branchId);
      if (!branch) return [];
      const counted = row.total - row.cancelled;
      return [
        {
          branch,
          total: row.total,
          done: row.done,
          onTime: row.onTime,
          late: row.done - row.onTime,
          open: row.open,
          overdue: row.overdue,
          cancelled: row.cancelled,
          completionBp:
            counted <= 0 ? 0 : Number(divRoundHalfUp(BigInt(row.done) * 10_000n, BigInt(counted))),
        },
      ];
    })
    .sort((a, b) => a.branch.code.localeCompare(b.branch.code));
}
