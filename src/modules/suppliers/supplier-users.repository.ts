import { and, asc, eq } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { roles, users } from "../../db/schema";

export type SupplierUserRow = typeof users.$inferSelect;

export function listSupplierUsers(
  database: DbOrTx,
  supplierId: string,
): Promise<SupplierUserRow[]> {
  return database
    .select()
    .from(users)
    .where(and(eq(users.type, "supplier"), eq(users.supplierId, supplierId)))
    .orderBy(asc(users.name), asc(users.id));
}

/** A portal user of this supplier (another supplier's user is "not found"). */
export async function findSupplierUser(
  database: DbOrTx,
  supplierId: string,
  userId: string,
): Promise<SupplierUserRow | undefined> {
  const [row] = await database
    .select()
    .from(users)
    .where(and(eq(users.id, userId), eq(users.type, "supplier"), eq(users.supplierId, supplierId)));
  return row;
}

export async function supplierRoleId(database: DbOrTx): Promise<string | undefined> {
  const [row] = await database
    .select({ id: roles.id })
    .from(roles)
    .where(and(eq(roles.key, "supplier"), eq(roles.audience, "supplier")));
  return row?.id;
}
