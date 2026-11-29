import { PERMISSIONS, type Permission } from "@supershop/shared";
import type { DbOrTx } from "./client";
import { permissions } from "./schema";

/**
 * Records every catalogue permission (`@supershop/shared` `permissions.ts`) in the `permissions`
 * table; returns the ones this database had not seen before (D-032).
 */
export async function syncPermissions(database: DbOrTx): Promise<Permission[]> {
  const inserted = await database
    .insert(permissions)
    .values(PERMISSIONS.map((key) => ({ key })))
    .onConflictDoNothing()
    .returning({ key: permissions.key });
  return inserted.map((row) => row.key as Permission);
}
