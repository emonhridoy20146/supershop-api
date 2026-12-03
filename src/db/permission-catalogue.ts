import {
  DEFAULT_ROLE_DISCOUNT_LIMITS,
  DEFAULT_ROLE_PERMISSIONS,
  OWNER_ROLE,
  PERMISSIONS,
  STAFF_PERMISSIONS,
  SYSTEM_ROLE_DEFINITIONS,
  type Permission,
  type Role,
} from "@supershop/shared";
import { eq } from "drizzle-orm";
import { newId } from "../lib/ids";
import type { DbOrTx } from "./client";
import { permissions, roleDefaultGrants, rolePermissions, roles } from "./schema";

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

async function grant(tx: DbOrTx, roleId: string, granted: readonly Permission[]): Promise<void> {
  if (granted.length === 0) return;
  await tx
    .insert(rolePermissions)
    .values(granted.map((permission) => ({ roleId, permission })))
    .onConflictDoNothing();
  await tx
    .insert(roleDefaultGrants)
    .values(granted.map((permission) => ({ roleId, permission })))
    .onConflictDoNothing();
}

/** Defaults of a role the seed has not given it yet (D-090): new in this release, or newly a default. */
async function defaultsNotYetGiven(
  tx: DbOrTx,
  roleId: string,
  defaults: readonly Permission[],
): Promise<Permission[]> {
  const given = new Set(
    (
      await tx
        .select({ permission: roleDefaultGrants.permission })
        .from(roleDefaultGrants)
        .where(eq(roleDefaultGrants.roleId, roleId))
    ).map((row) => row.permission),
  );
  return defaults.filter((permission) => !given.has(permission));
}

/**
 * Creates missing system roles with their default permissions. Existing roles keep the owner's
 * edits; they only receive permissions that are new in this release and in their defaults. The
 * owner role always holds every staff permission.
 */
export async function syncSystemRoles(tx: DbOrTx): Promise<{ created: string[]; granted: number }> {
  const created: string[] = [];
  let granted = 0;
  for (const definition of SYSTEM_ROLE_DEFINITIONS) {
    const defaults: readonly Permission[] = DEFAULT_ROLE_PERMISSIONS[definition.key as Role];
    const [existing] = await tx.select().from(roles).where(eq(roles.key, definition.key));
    if (!existing) {
      const id = newId();
      const limits = DEFAULT_ROLE_DISCOUNT_LIMITS[definition.key as Role];
      await tx.insert(roles).values({
        id,
        key: definition.key,
        name: definition.name,
        description: definition.description,
        audience: definition.audience,
        isSystem: true,
        maxLineDiscountBp: limits?.lineBp ?? 0,
        maxBillDiscountBp: limits?.billBp ?? 0,
      });
      await grant(tx, id, defaults);
      created.push(definition.key);
      continue;
    }
    if (!existing.isSystem) {
      await tx
        .update(roles)
        .set({ isSystem: true, updatedAt: new Date() })
        .where(eq(roles.id, existing.id));
    }
    if (definition.key === OWNER_ROLE) await grant(tx, existing.id, STAFF_PERMISSIONS);
    else {
      const missing = await defaultsNotYetGiven(tx, existing.id, defaults);
      granted += missing.length;
      await grant(tx, existing.id, missing);
    }
  }
  return { created, granted };
}

/**
 * The permission catalogue and the system roles, brought up to this release (D-032, D-090). Runs
 * at every `db:migrate` and seed, so a database never lags behind the code's permission keys.
 */
export async function syncCatalogue(tx: DbOrTx) {
  const newPermissions = await syncPermissions(tx);
  const roles = await syncSystemRoles(tx);
  return { newPermissions, ...roles };
}
