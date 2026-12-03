import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  DEFAULT_ROLE_DISCOUNT_LIMITS,
  DEFAULT_ROLE_PERMISSIONS,
  isSystemRole,
  OWNER_ROLE,
  permissionInfo,
  STAFF_PERMISSIONS,
  withRequiredPermissions,
  type Permission,
  type RoleDiscountLimitsDto,
  type RoleDto,
  type RoleListItemDto,
} from "@supershop/shared";
import { db } from "../../db/client";
import { conflictError, duplicateError, notFound, ruleError } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertCanGrantPermissions } from "./guards";
import * as rolesRepository from "./roles.repository";
import type { RoleRow } from "./roles.repository";

function isLocked(role: RoleRow): boolean {
  return role.key === OWNER_ROLE;
}

/** What a role effectively grants: the owner always holds every staff permission. */
function effectivePermissions(role: RoleRow, stored: readonly string[]): string[] {
  return isLocked(role) ? [...STAFF_PERMISSIONS].sort() : [...stored].sort();
}

function toListItem(role: RoleRow, permissionCount: number, userCount: number): RoleListItemDto {
  return {
    id: role.id,
    key: role.key,
    name: role.name,
    description: role.description,
    audience: role.audience,
    isSystem: role.isSystem,
    locked: isLocked(role),
    isActive: role.isActive,
    permissionCount,
    userCount,
    updatedAt: role.updatedAt.toISOString(),
  };
}

function limitsOf(role: RoleRow): RoleDiscountLimitsDto {
  return {
    maxLineDiscountBp: role.maxLineDiscountBp,
    maxBillDiscountBp: role.maxBillDiscountBp,
    maxLineDiscountPaisa: role.maxLineDiscountPaisa,
    maxBillDiscountPaisa: role.maxBillDiscountPaisa,
  };
}

/** D-159: the seeded limits of a system staff role (0 for one not listed). */
function defaultLimitsOf(role: RoleRow): RoleDiscountLimitsDto | null {
  if (!role.isSystem || role.audience !== "staff" || !isSystemRole(role.key)) return null;
  const seeded = DEFAULT_ROLE_DISCOUNT_LIMITS[role.key];
  return {
    maxLineDiscountBp: seeded?.lineBp ?? 0,
    maxBillDiscountBp: seeded?.billBp ?? 0,
    maxLineDiscountPaisa: null,
    maxBillDiscountPaisa: null,
  };
}

async function toDto(role: RoleRow): Promise<RoleDto> {
  const [stored, counts] = await Promise.all([
    rolesRepository.permissionsOf(db, [role.id]),
    rolesRepository.activeUserCounts(db, [role.id]),
  ]);
  const permissions = effectivePermissions(role, stored.get(role.id) ?? []);
  const defaults =
    role.isSystem && isSystemRole(role.key) ? [...DEFAULT_ROLE_PERMISSIONS[role.key]].sort() : null;
  return {
    ...toListItem(role, permissions.length, counts.get(role.id) ?? 0),
    permissions,
    defaultPermissions: defaults,
    discountLimits: limitsOf(role),
    defaultDiscountLimits: defaultLimitsOf(role),
  };
}

async function loadRole(id: string): Promise<RoleRow> {
  const role = await rolesRepository.findRole(db, id);
  if (!role) throw notFound("Role");
  return role;
}

function assertEditable(role: RoleRow): void {
  if (isLocked(role)) {
    throw ruleError(
      BUSINESS_RULES.ROLE_LOCKED,
      "The owner role always has every permission and cannot be changed",
    );
  }
}

function assertFresh(role: RoleRow, ifUnmodifiedSince: string | undefined): void {
  if (ifUnmodifiedSince && role.updatedAt.getTime() > Date.parse(ifUnmodifiedSince)) {
    throw conflictError(
      CONFLICT_REASONS.STALE,
      "Someone else changed this role. Reload and try again.",
    );
  }
}

/** Adds required permissions and rejects permissions meant for another kind of user. */
function normalise(permissions: readonly string[], audience: RoleRow["audience"]): Permission[] {
  const closed = [...withRequiredPermissions(permissions as Permission[])].sort();
  const wrong = closed.filter((permission) => permissionInfo(permission).audience !== audience);
  if (wrong.length > 0) {
    throw ruleError(
      BUSINESS_RULES.PRIVILEGE_ESCALATION,
      "These permissions are not for this kind of role",
      {
        permissions: wrong,
      },
    );
  }
  return closed;
}

function slug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 30);
}

/** Custom role keys start with `custom_` so they never collide with roles seeded later. */
async function uniqueKey(name: string): Promise<string> {
  const base = `custom_${slug(name) || "role"}`;
  for (let attempt = 1; attempt < 1000; attempt += 1) {
    const key = attempt === 1 ? base : `${base}_${attempt}`;
    if (!(await rolesRepository.isKeyTaken(db, key))) return key;
  }
  throw new Error("could not find a free role key");
}

export async function list(
  query: Parameters<typeof rolesRepository.listRoles>[1] &
    Parameters<typeof rolesRepository.listRoles>[2],
): Promise<{ rows: RoleListItemDto[]; total: number }> {
  const { status, q, page, pageSize, sort } = query;
  const result = await rolesRepository.listRoles(db, { status, q }, { page, pageSize, sort });
  const ids = result.rows.map((role) => role.id);
  const [stored, counts] = await Promise.all([
    rolesRepository.permissionsOf(db, ids),
    rolesRepository.activeUserCounts(db, ids),
  ]);
  return {
    rows: result.rows.map((role) =>
      toListItem(
        role,
        effectivePermissions(role, stored.get(role.id) ?? []).length,
        counts.get(role.id) ?? 0,
      ),
    ),
    total: result.total,
  };
}

export async function get(id: string): Promise<RoleDto> {
  return toDto(await loadRole(id));
}

/** Creates a custom staff role (AUTH-07). Repeating the same `id` returns the existing role. */
export async function create(
  context: AuthedContext,
  body: { id: string; name: string; description: string | null; permissions: readonly string[] },
): Promise<{ role: RoleDto; created: boolean }> {
  const permissions = normalise(body.permissions, "staff");
  const existing = await rolesRepository.findRole(db, body.id);
  if (existing) {
    const stored = (await rolesRepository.permissionsOf(db, [existing.id])).get(existing.id) ?? [];
    const same =
      existing.name === body.name &&
      existing.description === body.description &&
      stored.join() === permissions.join();
    if (!same)
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different role already has this id");
    return { role: await toDto(existing), created: false };
  }
  if (await rolesRepository.isNameTaken(db, body.name)) {
    throw duplicateError("name", "A role with this name already exists");
  }
  assertCanGrantPermissions(context.actor, permissions);
  const key = await uniqueKey(body.name);

  const role = await db.transaction(async (tx) => {
    const now = new Date();
    const created = await rolesRepository.insertRole(tx, {
      id: body.id,
      key,
      name: body.name,
      description: body.description,
      audience: "staff",
      isSystem: false,
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
      createdAt: now,
      updatedAt: now,
    });
    await rolesRepository.replacePermissions(tx, created.id, permissions);
    await audit.record(tx, context, {
      action: "role.created",
      entityType: "role",
      entityId: created.id,
      after: { key, name: body.name, description: body.description, permissions },
    });
    return created;
  });
  return { role: await toDto(role), created: true };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: {
    name?: string | undefined;
    description?: string | null | undefined;
    ifUnmodifiedSince?: string | undefined;
  },
): Promise<RoleDto> {
  const role = await loadRole(id);
  assertEditable(role);
  assertFresh(role, body.ifUnmodifiedSince);
  if (body.name !== undefined && (await rolesRepository.isNameTaken(db, body.name, role.id))) {
    throw duplicateError("name", "A role with this name already exists");
  }
  const changes = {
    ...(body.name !== undefined ? { name: body.name } : {}),
    ...(body.description !== undefined ? { description: body.description } : {}),
  };
  const updated = await db.transaction(async (tx) => {
    const row = await rolesRepository.updateRole(tx, role.id, {
      ...changes,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "role.updated",
      entityType: "role",
      entityId: role.id,
      before: { name: role.name, description: role.description },
      after: { name: row.name, description: row.description },
    });
    return row;
  });
  return toDto(updated);
}

async function writePermissions(
  context: AuthedContext,
  role: RoleRow,
  next: readonly Permission[],
  action: "role.permissions_changed" | "role.reset",
): Promise<RoleDto> {
  const current = (await rolesRepository.permissionsOf(db, [role.id])).get(role.id) ?? [];
  const added = next.filter((permission) => !current.includes(permission));
  const removed = current.filter((permission) => !(next as readonly string[]).includes(permission));
  assertCanGrantPermissions(context.actor, [...added, ...removed]);

  const updated = await db.transaction(async (tx) => {
    await rolesRepository.replacePermissions(tx, role.id, next);
    const row = await rolesRepository.updateRole(tx, role.id, {
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action,
      entityType: "role",
      entityId: role.id,
      before: { permissions: current },
      after: { permissions: next, added, removed },
    });
    return row;
  });
  return toDto(updated);
}

/**
 * Replaces a role's permissions (the permission matrix, AUTH-07). Changes apply to every holder
 * on their next request (docs/06-security.md §2); sessions are not ended.
 */
export async function setPermissions(
  context: AuthedContext,
  id: string,
  body: { permissions: readonly string[]; ifUnmodifiedSince?: string | undefined },
): Promise<RoleDto> {
  const role = await loadRole(id);
  assertEditable(role);
  assertFresh(role, body.ifUnmodifiedSince);
  return writePermissions(
    context,
    role,
    normalise(body.permissions, role.audience),
    "role.permissions_changed",
  );
}

/** Puts a system role back to its seeded defaults. */
export async function resetToDefault(context: AuthedContext, id: string): Promise<RoleDto> {
  const role = await loadRole(id);
  assertEditable(role);
  if (!role.isSystem || !isSystemRole(role.key)) {
    throw ruleError(BUSINESS_RULES.ROLE_LOCKED, "Only system roles have defaults to reset to");
  }
  return writePermissions(
    context,
    role,
    [...DEFAULT_ROLE_PERMISSIONS[role.key]].sort(),
    "role.reset",
  );
}

/** Archives a custom role that nobody holds. Archived roles grant nothing and cannot be assigned. */
export async function archive(context: AuthedContext, id: string): Promise<RoleDto> {
  const role = await loadRole(id);
  if (role.isSystem) throw ruleError(BUSINESS_RULES.ROLE_LOCKED, "System roles cannot be archived");
  if (!role.isActive) return toDto(role);
  const holders = await rolesRepository.assignmentCount(db, role.id);
  if (holders > 0) {
    throw ruleError(
      BUSINESS_RULES.ROLE_IN_USE,
      "Remove this role from its users before archiving it",
      {
        users: holders,
      },
    );
  }
  return setActive(context, role, false);
}

export async function restore(context: AuthedContext, id: string): Promise<RoleDto> {
  const role = await loadRole(id);
  if (role.isActive) return toDto(role);
  return setActive(context, role, true);
}

async function setActive(
  context: AuthedContext,
  role: RoleRow,
  isActive: boolean,
): Promise<RoleDto> {
  const updated = await db.transaction(async (tx) => {
    const row = await rolesRepository.updateRole(tx, role.id, {
      isActive,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: isActive ? "role.restored" : "role.archived",
      entityType: "role",
      entityId: role.id,
      before: { isActive: role.isActive },
      after: { isActive },
    });
    return row;
  });
  return toDto(updated);
}

/**
 * D-159 (Q-PR4, Q-P3a): sets a staff role's manual-discount limits (PRC-06). They decide how much
 * discount its holders give without a manager's PIN, so only an owner changes them (§12a: nobody
 * widens access beyond their own); the owner role stays unlimited.
 */
export async function setDiscountLimits(
  context: AuthedContext,
  id: string,
  body: RoleDiscountLimitsDto & { ifUnmodifiedSince?: string | undefined },
): Promise<RoleDto> {
  const role = await loadRole(id);
  assertEditable(role);
  assertFresh(role, body.ifUnmodifiedSince);
  if (!context.actor.isOwner) {
    throw ruleError(
      BUSINESS_RULES.PRIVILEGE_ESCALATION,
      "Only an owner can change discount limits",
    );
  }
  if (role.audience !== "staff") {
    throw ruleError(BUSINESS_RULES.ROLE_LOCKED, "Only staff roles give discounts");
  }
  const limits: RoleDiscountLimitsDto = {
    maxLineDiscountBp: body.maxLineDiscountBp,
    maxBillDiscountBp: body.maxBillDiscountBp,
    maxLineDiscountPaisa: body.maxLineDiscountPaisa,
    maxBillDiscountPaisa: body.maxBillDiscountPaisa,
  };
  const updated = await db.transaction(async (tx) => {
    const row = await rolesRepository.updateRole(tx, role.id, {
      ...limits,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "role.discount_limits_changed",
      entityType: "role",
      entityId: role.id,
      before: { ...limitsOf(role) },
      after: { ...limits },
    });
    return row;
  });
  return toDto(updated);
}
