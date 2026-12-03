import { asc, eq, inArray, sql } from "drizzle-orm";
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

/** AUTH-11: whether the user has region or legal-entity grants. */
export async function hasScopeGrants(database: DbOrTx, userId: string): Promise<boolean> {
  const result = await database.execute<{ found: boolean }>(sql`
    select exists (select 1 from user_regions where user_id = ${userId})
        or exists (select 1 from user_legal_entities where user_id = ${userId}) as found`);
  return result.rows[0]?.found ?? false;
}

/** AUTH-11: the branches in the user's regions (and their sub-regions) and legal entities. */
export async function scopedBranchIds(database: DbOrTx, userId: string): Promise<string[]> {
  const result = await database.execute<{ id: string }>(sql`
    with recursive tree as (
      select region_id as id from user_regions where user_id = ${userId}
      union
      select regions.id from regions join tree on regions.parent_id = tree.id
    )
    select id from branches
    where region_id in (select id from tree)
       or legal_entity_id in (select legal_entity_id from user_legal_entities where user_id = ${userId})`);
  return result.rows.map((row) => row.id);
}

export async function findBranchState(database: DbOrTx, branchId: string) {
  const [row] = await database
    .select({ id: branches.id, isActive: branches.isActive })
    .from(branches)
    .where(eq(branches.id, branchId));
  return row;
}
