/** Queries of the workflow engine (task 7.3, D-164). */
import type { WorkflowDocType } from "@supershop/shared";
import { and, asc, eq, gte, inArray, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  approvalRequests,
  approvalRules,
  approvalSteps,
  auditLog,
  branches,
  delegations,
  roles,
  userRoles,
  users,
} from "../../db/schema";
import { loadAccess } from "../users/access.service";

export type ApprovalRuleRow = typeof approvalRules.$inferSelect;
export type ApprovalRequestRow = typeof approvalRequests.$inferSelect;
export type ApprovalStepRow = typeof approvalSteps.$inferSelect;
export type DelegationRow = typeof delegations.$inferSelect;

export async function findRule(database: DbOrTx, id: string): Promise<ApprovalRuleRow | undefined> {
  const [row] = await database.select().from(approvalRules).where(eq(approvalRules.id, id));
  return row;
}

export async function lockRule(tx: Tx, id: string): Promise<ApprovalRuleRow | undefined> {
  const [row] = await tx.select().from(approvalRules).where(eq(approvalRules.id, id)).for("update");
  return row;
}

export async function activeRules(
  database: DbOrTx,
  docType: WorkflowDocType,
): Promise<ApprovalRuleRow[]> {
  return database
    .select()
    .from(approvalRules)
    .where(and(eq(approvalRules.docType, docType), eq(approvalRules.isActive, true)));
}

export async function listRules(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: { limit: number; offset: number },
): Promise<{ rows: ApprovalRuleRow[]; total: number }> {
  const [rows, [count]] = await Promise.all([
    database
      .select()
      .from(approvalRules)
      .where(where)
      .orderBy(...orderBy)
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(approvalRules)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

export async function insertRule(tx: Tx, values: typeof approvalRules.$inferInsert): Promise<void> {
  await tx.insert(approvalRules).values(values);
}

export async function updateRule(
  tx: Tx,
  id: string,
  values: Partial<typeof approvalRules.$inferInsert>,
): Promise<void> {
  await tx
    .update(approvalRules)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(approvalRules.id, id));
}

export async function lockPendingRequest(
  tx: Tx,
  docType: WorkflowDocType,
  refId: string,
): Promise<ApprovalRequestRow | undefined> {
  const [row] = await tx
    .select()
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.docType, docType),
        eq(approvalRequests.refId, refId),
        eq(approvalRequests.status, "pending"),
      ),
    )
    .for("update");
  return row;
}

export async function latestRequest(
  database: DbOrTx,
  docType: WorkflowDocType,
  refId: string,
): Promise<ApprovalRequestRow | undefined> {
  const [row] = await database
    .select()
    .from(approvalRequests)
    .where(and(eq(approvalRequests.docType, docType), eq(approvalRequests.refId, refId)))
    .orderBy(sql`${approvalRequests.requestedAt} desc`, sql`${approvalRequests.id} desc`)
    .limit(1);
  return row;
}

export async function findRequest(
  database: DbOrTx,
  id: string,
): Promise<ApprovalRequestRow | undefined> {
  const [row] = await database.select().from(approvalRequests).where(eq(approvalRequests.id, id));
  return row;
}

export async function listRequests(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: { limit: number; offset: number } | null,
): Promise<{ rows: ApprovalRequestRow[]; total: number }> {
  const query = database
    .select()
    .from(approvalRequests)
    .where(where)
    .orderBy(...orderBy);
  const [rows, [count]] = await Promise.all([
    window ? query.limit(window.limit).offset(window.offset) : query,
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(approvalRequests)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

export async function insertRequest(
  tx: Tx,
  values: typeof approvalRequests.$inferInsert,
): Promise<ApprovalRequestRow> {
  const [row] = await tx.insert(approvalRequests).values(values).returning();
  if (!row) throw new Error("insert approval request failed");
  return row;
}

export async function updateRequest(
  tx: Tx,
  id: string,
  values: Partial<typeof approvalRequests.$inferInsert>,
): Promise<ApprovalRequestRow> {
  const [row] = await tx
    .update(approvalRequests)
    .set(values)
    .where(eq(approvalRequests.id, id))
    .returning();
  if (!row) throw new Error("update approval request failed");
  return row;
}

export async function stepsOf(
  database: DbOrTx,
  requestIds: readonly string[],
): Promise<ApprovalStepRow[]> {
  if (requestIds.length === 0) return [];
  return database
    .select()
    .from(approvalSteps)
    .where(inArray(approvalSteps.requestId, [...requestIds]))
    .orderBy(asc(approvalSteps.decidedAt), asc(approvalSteps.id));
}

export async function insertStep(tx: Tx, values: typeof approvalSteps.$inferInsert): Promise<void> {
  await tx.insert(approvalSteps).values(values);
}

/** Pending requests whose current level has waited past its escalation hours. */
export async function dueForEscalation(tx: Tx, now: Date): Promise<ApprovalRequestRow[]> {
  return tx
    .select()
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.status, "pending"),
        eq(approvalRequests.escalated, false),
        sql`(${approvalRequests.levels} -> (${approvalRequests.currentLevel} - 1) ->> 'escalateAfterHours') is not null`,
        sql`${approvalRequests.levelStartedAt} + make_interval(hours => (${approvalRequests.levels} -> (${approvalRequests.currentLevel} - 1) ->> 'escalateAfterHours')::int) <= ${now}`,
      ),
    )
    .orderBy(asc(approvalRequests.levelStartedAt))
    .for("update", { skipLocked: true });
}

// People -----------------------------------------------------------------------------------------

export interface PersonAccess {
  readonly userId: string;
  readonly isActive: boolean;
  readonly roleIds: readonly string[];
  readonly roleKeys: readonly string[];
  readonly permissions: ReadonlySet<string>;
  /** Branches the person works at (AUTH-11 scopes included); owners: all. */
  readonly branchIds: ReadonlySet<string> | "all";
}

/** Each person's access exactly as a request of theirs would get it (`loadAccess`). */
export async function accessOf(
  database: DbOrTx,
  userIds: readonly string[],
): Promise<Map<string, PersonAccess>> {
  const ids = [...new Set(userIds)];
  const result = new Map<string, PersonAccess>();
  if (ids.length === 0) return result;
  const people = await database
    .select({
      id: users.id,
      type: users.type,
      isActive: users.isActive,
      syncVersion: users.syncVersion,
    })
    .from(users)
    .where(inArray(users.id, ids));
  for (const person of people) {
    const access = await loadAccess(person, database);
    result.set(person.id, {
      userId: person.id,
      isActive: person.isActive && person.type === "staff",
      roleIds: access.roles.map((role) => role.id),
      roleKeys: access.roles.map((role) => role.key),
      permissions: access.permissions,
      branchIds: access.branchIds,
    });
  }
  return result;
}

export async function roleKeysOf(
  database: DbOrTx,
  roleIds: readonly string[],
): Promise<{ id: string; key: string; audience: string; isActive: boolean }[]> {
  if (roleIds.length === 0) return [];
  return database
    .select({ id: roles.id, key: roles.key, audience: roles.audience, isActive: roles.isActive })
    .from(roles)
    .where(inArray(roles.id, [...new Set(roleIds)]));
}

export async function staffUsers(
  database: DbOrTx,
  userIds: readonly string[],
): Promise<{ id: string; type: string; isActive: boolean }[]> {
  if (userIds.length === 0) return [];
  return database
    .select({ id: users.id, type: users.type, isActive: users.isActive })
    .from(users)
    .where(inArray(users.id, [...new Set(userIds)]));
}

// Delegations ------------------------------------------------------------------------------------

/** Delegations in force on `day` given to `toUserId`. */
export async function delegationsTo(
  database: DbOrTx,
  toUserId: string,
  day: string,
): Promise<DelegationRow[]> {
  return database
    .select()
    .from(delegations)
    .where(
      and(
        eq(delegations.toUser, toUserId),
        isNull(delegations.cancelledAt),
        lte(delegations.fromDate, day),
        gte(delegations.toDate, day),
      ),
    );
}

/** Live delegations from `fromUserId` overlapping the period. */
export async function overlapping(
  tx: Tx,
  fromUserId: string,
  fromDate: string,
  toDate: string,
): Promise<DelegationRow[]> {
  return tx
    .select()
    .from(delegations)
    .where(
      and(
        eq(delegations.fromUser, fromUserId),
        isNull(delegations.cancelledAt),
        lte(delegations.fromDate, toDate),
        gte(delegations.toDate, fromDate),
      ),
    )
    .for("update");
}

export async function findDelegation(
  database: DbOrTx,
  id: string,
): Promise<DelegationRow | undefined> {
  const [row] = await database.select().from(delegations).where(eq(delegations.id, id));
  return row;
}

export async function insertDelegation(
  tx: Tx,
  values: typeof delegations.$inferInsert,
): Promise<void> {
  await tx.insert(delegations).values(values);
}

export async function cancelDelegation(tx: Tx, id: string, by: string): Promise<void> {
  await tx
    .update(delegations)
    .set({ cancelledAt: new Date(), cancelledBy: by })
    .where(and(eq(delegations.id, id), isNull(delegations.cancelledAt)));
}

export async function listDelegations(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: { limit: number; offset: number },
): Promise<{ rows: DelegationRow[]; total: number }> {
  const [rows, [count]] = await Promise.all([
    database
      .select()
      .from(delegations)
      .where(where)
      .orderBy(...orderBy)
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(delegations)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

export function involving(userId: string): SQL | undefined {
  return or(eq(delegations.fromUser, userId), eq(delegations.toUser, userId));
}

// Segregation of duties --------------------------------------------------------------------------

export async function activeStaffPermissions(
  database: DbOrTx,
): Promise<
  { id: string; name: string; username: string; roleKey: string; permission: string | null }[]
> {
  const rows = await database.execute<{
    id: string;
    name: string;
    username: string;
    role_key: string;
    permission: string | null;
  }>(sql`
    select u.id, u.name, coalesce(u.username, '') as username, r.key as role_key, rp.permission as permission
    from users u
    join user_roles ur on ur.user_id = u.id
    join roles r on r.id = ur.role_id and r.is_active
    left join role_permissions rp on rp.role_id = r.id
    where u.is_active and u.type = 'staff'
    order by u.name, u.id`);
  return rows.rows.map((row) => ({
    id: row.id,
    name: row.name,
    username: row.username,
    roleKey: row.role_key,
    permission: row.permission,
  }));
}

// Self-approvals (D-272) ------------------------------------------------------------------------

export interface SelfApprovalFilter {
  readonly from: Date | null;
  /** Exclusive. */
  readonly before: Date | null;
  readonly page: number;
  readonly pageSize: number;
}

/** `approval.self` audit rows, newest first, with who approved and where. */
export async function selfApprovals(database: DbOrTx, filter: SelfApprovalFilter) {
  const where = and(
    eq(auditLog.action, "approval.self"),
    filter.from ? gte(auditLog.at, filter.from) : undefined,
    filter.before ? sql`${auditLog.at} < ${filter.before}` : undefined,
  );
  const [rows, [count]] = await Promise.all([
    database
      .select({
        id: auditLog.id,
        at: auditLog.at,
        actorId: auditLog.actorId,
        actorName: users.name,
        branchId: auditLog.branchId,
        branchCode: branches.code,
        entityType: auditLog.entityType,
        entityId: auditLog.entityId,
        after: auditLog.after,
      })
      .from(auditLog)
      .leftJoin(users, eq(users.id, auditLog.actorId))
      .leftJoin(branches, eq(branches.id, auditLog.branchId))
      .where(where)
      .orderBy(sql`${auditLog.at} desc`, sql`${auditLog.seq} desc`)
      .limit(filter.pageSize)
      .offset((filter.page - 1) * filter.pageSize),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(auditLog)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

/** D-273: staff who hold any of these roles (candidates for a level), active or not. */
export async function holdersOfRoles(
  database: DbOrTx,
  roleIds: readonly string[],
): Promise<string[]> {
  if (roleIds.length === 0) return [];
  const rows = await database
    .selectDistinct({ userId: userRoles.userId })
    .from(userRoles)
    .where(inArray(userRoles.roleId, [...roleIds]));
  return rows.map((row) => row.userId);
}
