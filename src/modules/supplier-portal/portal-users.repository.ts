import { and, asc, eq, inArray } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { roles, userRoles, users } from "../../db/schema";

/** The supplier's portal users with their (supplier-audience) role key. */
export async function usersOfSupplier(database: DbOrTx, supplierId: string) {
  const rows = await database
    .select()
    .from(users)
    .where(and(eq(users.type, "supplier"), eq(users.supplierId, supplierId)))
    .orderBy(asc(users.name));
  return withRoles(database, rows);
}

export async function userOfSupplier(database: DbOrTx, supplierId: string, id: string) {
  const [row] = await database
    .select()
    .from(users)
    .where(and(eq(users.id, id), eq(users.type, "supplier"), eq(users.supplierId, supplierId)));
  if (!row) return undefined;
  const [withRole] = await withRoles(database, [row]);
  return withRole;
}

async function withRoles<T extends { id: string }>(database: DbOrTx, rows: readonly T[]) {
  if (rows.length === 0) return [];
  const links = await database
    .select({ userId: userRoles.userId, key: roles.key })
    .from(userRoles)
    .innerJoin(roles, eq(roles.id, userRoles.roleId))
    .where(
      and(
        inArray(
          userRoles.userId,
          rows.map((row) => row.id),
        ),
        eq(roles.audience, "supplier"),
      ),
    );
  return rows.map((row) => ({
    ...row,
    roleKey: links.find((link) => link.userId === row.id)?.key ?? null,
  }));
}

export async function supplierRoleId(database: DbOrTx, key: string) {
  const [row] = await database
    .select({ id: roles.id })
    .from(roles)
    .where(and(eq(roles.key, key), eq(roles.audience, "supplier"), eq(roles.isActive, true)));
  return row?.id;
}

export async function phoneTaken(database: DbOrTx, phone: string): Promise<boolean> {
  const [row] = await database
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.type, "supplier"), eq(users.phone, phone)));
  return row !== undefined;
}

export async function emailTaken(database: DbOrTx, email: string): Promise<boolean> {
  const [row] = await database
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.type, "supplier"), eq(users.email, email)));
  return row !== undefined;
}

export async function setRole(tx: Tx, userId: string, roleId: string, by: string) {
  await tx.delete(userRoles).where(eq(userRoles.userId, userId));
  await tx.insert(userRoles).values({ userId, roleId, createdBy: by });
}
