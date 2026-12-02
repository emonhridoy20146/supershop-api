import { and, asc, count, desc, eq, ilike, inArray, ne, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { rolePermissions, roles, userRoles, users } from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";
import { syncPermissions } from "../../db/permission-catalogue";

export type RoleRow = typeof roles.$inferSelect;

export async function findRole(database: DbOrTx, id: string): Promise<RoleRow | undefined> {
  const [row] = await database.select().from(roles).where(eq(roles.id, id));
  return row;
}

export function findRoles(database: DbOrTx, ids: readonly string[]): Promise<RoleRow[]> {
  if (ids.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(roles)
    .where(inArray(roles.id, [...ids]));
}

export async function isNameTaken(
  database: DbOrTx,
  name: string,
  excludeId?: string,
): Promise<boolean> {
  const same = sql`lower(${roles.name}) = lower(${name})`;
  const [row] = await database
    .select({ id: roles.id })
    .from(roles)
    .where(excludeId ? and(same, ne(roles.id, excludeId)) : same)
    .limit(1);
  return row !== undefined;
}

export async function isKeyTaken(database: DbOrTx, key: string): Promise<boolean> {
  const [row] = await database
    .select({ id: roles.id })
    .from(roles)
    .where(eq(roles.key, key))
    .limit(1);
  return row !== undefined;
}

export async function permissionsOf(
  database: DbOrTx,
  roleIds: readonly string[],
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>(roleIds.map((id) => [id, []]));
  if (roleIds.length === 0) return result;
  const rows = await database
    .select({ roleId: rolePermissions.roleId, permission: rolePermissions.permission })
    .from(rolePermissions)
    .where(inArray(rolePermissions.roleId, [...roleIds]))
    .orderBy(asc(rolePermissions.permission));
  for (const row of rows) result.get(row.roleId)?.push(row.permission);
  return result;
}

export async function insertRole(tx: Tx, row: typeof roles.$inferInsert): Promise<RoleRow> {
  const [role] = await tx.insert(roles).values(row).returning();
  if (!role) throw new Error("role insert returned nothing");
  return role;
}

export async function updateRole(
  tx: Tx,
  id: string,
  values: Partial<typeof roles.$inferInsert>,
): Promise<RoleRow> {
  const [role] = await tx.update(roles).set(values).where(eq(roles.id, id)).returning();
  if (!role) throw new Error("role update returned nothing");
  return role;
}

export async function replacePermissions(
  tx: Tx,
  roleId: string,
  permissions: readonly string[],
): Promise<void> {
  await tx.delete(rolePermissions).where(eq(rolePermissions.roleId, roleId));
  if (permissions.length > 0) {
    // A database migrated before this release's permission keys learns them here (D-032).
    await syncPermissions(tx);
    await tx
      .insert(rolePermissions)
      .values(permissions.map((permission) => ({ roleId, permission })));
  }
}

/** Active users holding each role. */
export async function activeUserCounts(
  database: DbOrTx,
  roleIds: readonly string[],
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (roleIds.length === 0) return result;
  const rows = await database
    .select({ roleId: userRoles.roleId, users: count() })
    .from(userRoles)
    .innerJoin(users, eq(users.id, userRoles.userId))
    .where(and(inArray(userRoles.roleId, [...roleIds]), eq(users.isActive, true)))
    .groupBy(userRoles.roleId);
  for (const row of rows) result.set(row.roleId, row.users);
  return result;
}

/** Users of any status holding the role. */
export function assignmentCount(database: DbOrTx, roleId: string): Promise<number> {
  return database.$count(userRoles, eq(userRoles.roleId, roleId));
}

export async function listRoles(
  database: DbOrTx,
  filters: { status: "active" | "inactive" | "all"; q?: string | undefined },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "name" | "createdAt"; direction: "asc" | "desc" };
  },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.status !== "all") conditions.push(eq(roles.isActive, filters.status === "active"));
  if (filters.q) {
    conditions.push(
      or(ilike(roles.name, likePattern(filters.q)), ilike(roles.key, likePattern(filters.q))),
    );
  }
  const where = and(...conditions);
  const column = page.sort.field === "name" ? roles.name : roles.createdAt;
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(roles)
      .where(where)
      .orderBy(desc(roles.isSystem), direction(column), direction(roles.id))
      .limit(limit)
      .offset(offset),
    database.$count(roles, where),
  ]);
  return { rows, total };
}
