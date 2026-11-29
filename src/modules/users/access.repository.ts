import { asc, eq, inArray } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { branches, rolePermissions, roles, userBranches, userRoles } from "../../db/schema";

export function findRolesOfUser(database: DbOrTx, userId: string) {
  return database
    .select({
      id: roles.id,
      key: roles.key,
      name: roles.name,
      audience: roles.audience,
      isActive: roles.isActive,
      syncVersion: roles.syncVersion,
    })
    .from(userRoles)
    .innerJoin(roles, eq(roles.id, userRoles.roleId))
    .where(eq(userRoles.userId, userId))
    .orderBy(asc(roles.key));
}

export function findPermissionsOfRoles(database: DbOrTx, roleIds: readonly string[]) {
  return database
    .select({ roleId: rolePermissions.roleId, permission: rolePermissions.permission })
    .from(rolePermissions)
    .where(inArray(rolePermissions.roleId, [...roleIds]));
}

export async function findBranchIdsOfUser(database: DbOrTx, userId: string): Promise<string[]> {
  const rows = await database
    .select({ branchId: userBranches.branchId })
    .from(userBranches)
    .where(eq(userBranches.userId, userId));
  return rows.map((row) => row.branchId);
}

export async function findBranchState(database: DbOrTx, branchId: string) {
  const [row] = await database
    .select({ id: branches.id, isActive: branches.isActive })
    .from(branches)
    .where(eq(branches.id, branchId));
  return row;
}
