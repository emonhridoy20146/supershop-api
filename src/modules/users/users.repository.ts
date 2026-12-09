import { OWNER_ROLE } from "@supershop/shared";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  ilike,
  inArray,
  ne,
  notExists,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { branches, roles, userBranches, userRoles, users } from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";

export type UserRow = typeof users.$inferSelect;

export async function findStaffUser(database: DbOrTx, id: string): Promise<UserRow | undefined> {
  const [row] = await database
    .select()
    .from(users)
    .where(and(eq(users.id, id), eq(users.type, "staff")));
  return row;
}

export async function findAnyUser(database: DbOrTx, id: string): Promise<UserRow | undefined> {
  const [row] = await database.select().from(users).where(eq(users.id, id));
  return row;
}

/** The first staff identifier already taken by someone else, if any. */
export async function findTakenIdentifier(
  database: DbOrTx,
  values: { phone?: string | null; username?: string | null; email?: string | null },
  excludeId?: string,
): Promise<"phone" | "username" | "email" | undefined> {
  const checks: ["phone" | "username" | "email", SQL][] = [];
  if (values.phone) checks.push(["phone", eq(users.phone, values.phone)]);
  if (values.username) checks.push(["username", eq(users.username, values.username)]);
  if (values.email) checks.push(["email", eq(users.email, values.email)]);
  for (const [field, condition] of checks) {
    const scope = field === "username" ? condition : and(condition, eq(users.type, "staff"));
    const [row] = await database
      .select({ id: users.id })
      .from(users)
      .where(excludeId ? and(scope, ne(users.id, excludeId)) : scope)
      .limit(1);
    if (row) return field;
  }
  return undefined;
}

export async function insertUser(tx: Tx, row: typeof users.$inferInsert): Promise<UserRow> {
  const [user] = await tx.insert(users).values(row).returning();
  if (!user) throw new Error("user insert returned nothing");
  return user;
}

/** AUTH-17: whose supervisor card this is (by its keyed blind index). */
export async function findByCardIndex(database: DbOrTx, cardIndex: string) {
  const [row] = await database
    .select({ id: users.id })
    .from(users)
    .where(eq(users.cardIndex, cardIndex));
  return row ?? null;
}

export async function updateUser(
  tx: Tx,
  id: string,
  values: Partial<typeof users.$inferInsert>,
): Promise<UserRow> {
  const [user] = await tx.update(users).set(values).where(eq(users.id, id)).returning();
  if (!user) throw new Error("user update returned nothing");
  return user;
}

export function rolesOfUsers(database: DbOrTx, userIds: readonly string[]) {
  if (userIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      userId: userRoles.userId,
      id: roles.id,
      key: roles.key,
      name: roles.name,
      isActive: roles.isActive,
    })
    .from(userRoles)
    .innerJoin(roles, eq(roles.id, userRoles.roleId))
    .where(inArray(userRoles.userId, [...userIds]))
    .orderBy(asc(roles.name));
}

export function branchesOfUsers(database: DbOrTx, userIds: readonly string[]) {
  if (userIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      userId: userBranches.userId,
      id: branches.id,
      code: branches.code,
      name: branches.name,
      isActive: branches.isActive,
    })
    .from(userBranches)
    .innerJoin(branches, eq(branches.id, userBranches.branchId))
    .where(inArray(userBranches.userId, [...userIds]))
    .orderBy(asc(branches.code));
}

export async function replaceRoles(tx: Tx, userId: string, roleIds: readonly string[], by: string) {
  await tx.delete(userRoles).where(eq(userRoles.userId, userId));
  if (roleIds.length > 0) {
    await tx.insert(userRoles).values(roleIds.map((roleId) => ({ userId, roleId, createdBy: by })));
  }
}

export async function replaceBranches(
  tx: Tx,
  userId: string,
  branchIds: readonly string[],
  by: string,
) {
  await tx.delete(userBranches).where(eq(userBranches.userId, userId));
  if (branchIds.length > 0) {
    await tx
      .insert(userBranches)
      .values(branchIds.map((branchId) => ({ userId, branchId, createdBy: by })));
  }
}

/** `(select 1 …)` subquery: the user holds the owner role. Parenthesised for (not) exists. */
const ownerRoleMembership = (userId: SQL | typeof users.id) =>
  sql`(select 1 from ${userRoles} join ${roles} on ${roles.id} = ${userRoles.roleId}
      where ${userRoles.userId} = ${userId} and ${roles.key} = ${OWNER_ROLE})`;

/** Active owners other than `excludeUserId` (the last owner can never be removed). */
/** Serialises removals of owners (deactivation, losing the owner role) until the transaction ends. */
export async function lockOwnerChanges(tx: Tx): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('users:owner-removal'))`);
}

export async function countOtherActiveOwners(
  database: DbOrTx,
  excludeUserId: string,
): Promise<number> {
  return database.$count(
    users,
    and(
      eq(users.isActive, true),
      ne(users.id, excludeUserId),
      exists(ownerRoleMembership(users.id)),
    ),
  );
}

export interface UserListFilters {
  readonly q?: string | undefined;
  readonly status: "active" | "inactive" | "all";
  readonly roleId?: string | undefined;
  readonly branchId?: string | undefined;
  /** Branch-scoped viewers see users who share one of these branches, never owners. */
  readonly scope: ReadonlySet<string> | "all";
}

export async function listUsers(
  database: DbOrTx,
  filters: UserListFilters,
  page: {
    page: number;
    pageSize: number;
    sort: { field: "name" | "createdAt" | "lastLoginAt"; direction: "asc" | "desc" };
  },
) {
  if (filters.scope !== "all" && filters.scope.size === 0) return { rows: [], total: 0 };
  const conditions: (SQL | undefined)[] = [eq(users.type, "staff")];
  if (filters.status !== "all") conditions.push(eq(users.isActive, filters.status === "active"));
  if (filters.q) {
    const pattern = likePattern(filters.q);
    const digits = filters.q.replace(/\D/g, "");
    conditions.push(
      or(
        ilike(users.name, pattern),
        ilike(users.username, pattern),
        ilike(users.email, pattern),
        digits.length >= 3 ? ilike(users.phone, likePattern(digits)) : undefined,
      ),
    );
  }
  if (filters.roleId) {
    conditions.push(
      exists(
        database
          .select({ one: sql`1` })
          .from(userRoles)
          .where(and(eq(userRoles.userId, users.id), eq(userRoles.roleId, filters.roleId))),
      ),
    );
  }
  if (filters.branchId) {
    conditions.push(
      exists(
        database
          .select({ one: sql`1` })
          .from(userBranches)
          .where(
            and(eq(userBranches.userId, users.id), eq(userBranches.branchId, filters.branchId)),
          ),
      ),
    );
  }
  if (filters.scope !== "all") {
    conditions.push(
      exists(
        database
          .select({ one: sql`1` })
          .from(userBranches)
          .where(
            and(
              eq(userBranches.userId, users.id),
              inArray(userBranches.branchId, [...filters.scope]),
            ),
          ),
      ),
      notExists(ownerRoleMembership(users.id)),
    );
  }
  const where = and(...conditions);
  const column = { name: users.name, createdAt: users.createdAt, lastLoginAt: users.lastLoginAt }[
    page.sort.field
  ];
  const primary =
    page.sort.direction === "asc" ? sql`${column} asc nulls last` : sql`${column} desc nulls last`;
  const { limit, offset } = pageWindow(page);
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(users)
      .where(where)
      .orderBy(primary, page.sort.direction === "asc" ? asc(users.id) : desc(users.id))
      .limit(limit)
      .offset(offset),
    database.$count(users, where),
  ]);
  return { rows, total };
}
