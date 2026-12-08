import { OWNER_ROLE, permissionInfo, resolvePermissions, type Permission } from "@supershop/shared";
import { db, type DbOrTx } from "../../db/client";
import type { Actor } from "../../lib/request-context";
import * as accessRepository from "./access.repository";

/**
 * Effective access of a user, loaded on every authenticated request (docs/06-security.md §2:
 * role and permission changes apply on the next request).
 *
 * Two small caches avoid re-reading permission and branch lists each time. They are keyed by the
 * row's `sync_version`, which the database bumps whenever a role's permissions or a user's roles
 * or branches change (migrations/0001 triggers). A stale entry can therefore never be used, on
 * this or any other API instance; the caches only save queries.
 */
export interface AccessRole {
  readonly id: string;
  readonly key: string;
  readonly name: string;
}

export interface UserAccess {
  readonly roles: readonly AccessRole[];
  readonly permissions: ReadonlySet<Permission>;
  readonly isOwner: boolean;
  readonly branchIds: ReadonlySet<string> | "all";
}

interface Versioned<T> {
  readonly version: number;
  readonly value: T;
}

const MAX_CACHE_ENTRIES = 10_000;
const rolePermissionCache = new Map<string, Versioned<readonly string[]>>();
const userBranchCache = new Map<
  string,
  Versioned<{ readonly explicit: readonly string[]; readonly scoped: boolean }>
>();

function remember<T>(cache: Map<string, Versioned<T>>, key: string, entry: Versioned<T>): void {
  if (cache.size >= MAX_CACHE_ENTRIES) cache.clear();
  cache.set(key, entry);
}

async function permissionsByRole(
  database: DbOrTx,
  roleRows: readonly { id: string; syncVersion: number }[],
): Promise<Map<string, readonly string[]>> {
  const result = new Map<string, readonly string[]>();
  const missing: { id: string; syncVersion: number }[] = [];
  for (const role of roleRows) {
    const cached = rolePermissionCache.get(role.id);
    if (cached && cached.version === role.syncVersion) result.set(role.id, cached.value);
    else missing.push(role);
  }
  if (missing.length > 0) {
    const rows = await accessRepository.findPermissionsOfRoles(
      database,
      missing.map((role) => role.id),
    );
    for (const role of missing) {
      const granted = rows.filter((row) => row.roleId === role.id).map((row) => row.permission);
      remember(rolePermissionCache, role.id, { version: role.syncVersion, value: granted });
      result.set(role.id, granted);
    }
  }
  return result;
}

async function branchIdsOf(
  database: DbOrTx,
  user: { id: string; syncVersion: number },
): Promise<readonly string[]> {
  let cached = userBranchCache.get(user.id);
  if (!cached || cached.version !== user.syncVersion) {
    const [explicit, scoped] = await Promise.all([
      accessRepository.findBranchIdsOfUser(database, user.id),
      accessRepository.hasScopeGrants(database, user.id),
    ]);
    cached = { version: user.syncVersion, value: { explicit, scoped } };
    remember(userBranchCache, user.id, cached);
  }
  const { explicit, scoped } = cached.value;
  if (!scoped) return explicit;
  // AUTH-11: regions and legal entities cover the branches there now, so read them each time.
  const fromScopes = await accessRepository.scopedBranchIds(database, user.id);
  return [...new Set([...explicit, ...fromScopes])];
}

export async function loadAccess(
  user: {
    readonly id: string;
    readonly type: "staff" | "supplier" | "customer" | "investor";
    readonly syncVersion: number;
  },
  database: DbOrTx = db,
): Promise<UserAccess> {
  // Archived roles grant nothing; a role for another kind of principal is never honoured.
  const roleRows = (await accessRepository.findRolesOfUser(database, user.id)).filter(
    (role) => role.isActive && role.audience === user.type,
  );
  const granted = await permissionsByRole(database, roleRows);
  const permissions = resolvePermissions(
    roleRows.map((role) => ({ key: role.key, permissions: granted.get(role.id) ?? [] })),
  );
  for (const permission of permissions) {
    if (permissionInfo(permission).audience !== user.type) permissions.delete(permission);
  }
  const isOwner = user.type === "staff" && roleRows.some((role) => role.key === OWNER_ROLE);
  return {
    roles: roleRows.map(({ id, key, name }) => ({ id, key, name })),
    permissions,
    isOwner,
    branchIds: isOwner ? "all" : new Set(await branchIdsOf(database, user)),
  };
}

export type BranchAccess = "allowed" | "forbidden" | "inactive";

/** Whether the actor may act in this branch now (docs/06-security.md §3, check 2). */
export async function checkBranchAccess(
  actor: Actor,
  branchId: string,
  database: DbOrTx = db,
): Promise<BranchAccess> {
  if (actor.branchIds !== "all" && !actor.branchIds.has(branchId)) return "forbidden";
  const branch = await accessRepository.findBranchState(database, branchId);
  if (!branch) return "forbidden";
  return branch.isActive ? "allowed" : "inactive";
}
