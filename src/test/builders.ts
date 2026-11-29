/**
 * Test data builders (docs/09-testing-and-quality.md §2). Each builder inserts one valid row with
 * unique values and accepts overrides; there are no shared mutable fixtures. Builders take a
 * `Db | Tx`, so they work inside `withRollback` and in HTTP tests alike.
 */
import {
  DEFAULT_ROLE_PERMISSIONS,
  isSystemRole,
  systemRoleDefinition,
  type Permission,
  type Role,
} from "@supershop/shared";
import { eq } from "drizzle-orm";
import type { DbOrTx } from "../db/client";
import {
  branches,
  business,
  rolePermissions,
  roles,
  sessions,
  suppliers,
  terminals,
  userBranches,
  userRoles,
  users,
} from "../db/schema";
import { newId } from "../lib/ids";
import { hashSecret } from "../lib/password";
import { createDefaultLocations } from "../modules/inventory/default-locations";
import { hashSessionToken, newSessionToken } from "../modules/auth/session-tokens";

export const TEST_PASSWORD = "correct horse battery staple";
export const TEST_PIN = "2580";

let sequence = 0;
function next(): number {
  sequence += 1;
  return sequence;
}

/** A valid, unique Bangladeshi mobile number (unique within a test file). */
export function uniquePhone(): string {
  return `017${String(10_000_000 + next()).slice(-8)}`;
}

/** A unique branch code: two letters and two base-36 digits. */
export function uniqueBranchCode(): string {
  return `B${next().toString(36).toUpperCase().padStart(3, "0")}`;
}

export function uniqueUsername(): string {
  return `user${next()}`;
}

type BranchRow = typeof branches.$inferSelect;
type TerminalRow = typeof terminals.$inferSelect;
type RoleRow = typeof roles.$inferSelect;
type UserRow = typeof users.$inferSelect;

export async function buildBusiness(
  database: DbOrTx,
  overrides: Partial<typeof business.$inferInsert> = {},
) {
  const [existing] = await database.select().from(business).limit(1);
  if (existing) return existing;
  const [row] = await database
    .insert(business)
    .values({ id: newId(), name: "Test Shop", ...overrides })
    .returning();
  if (!row) throw new Error("buildBusiness failed");
  return row;
}

export async function buildBranch(
  database: DbOrTx,
  overrides: Partial<typeof branches.$inferInsert> = {},
): Promise<BranchRow> {
  const code = overrides.code ?? uniqueBranchCode();
  const [row] = await database
    .insert(branches)
    .values({ id: newId(), code, name: `Branch ${code}`, ...overrides })
    .returning();
  if (!row) throw new Error("buildBranch failed");
  await createDefaultLocations(database, row.id, null);
  return row;
}

export async function buildTerminal(
  database: DbOrTx,
  overrides: Partial<typeof terminals.$inferInsert> & { branchId?: string } = {},
): Promise<TerminalRow> {
  const branchId = overrides.branchId ?? (await buildBranch(database)).id;
  const code = overrides.code ?? `T${next().toString(36).toUpperCase().slice(-3)}`;
  const [row] = await database
    .insert(terminals)
    .values({ id: newId(), code, name: `Terminal ${code}`, type: "web", ...overrides, branchId })
    .returning();
  if (!row) throw new Error("buildTerminal failed");
  return row;
}

/** A role with exactly these permissions (a custom staff role unless overridden). */
export async function buildRole(
  database: DbOrTx,
  options: { permissions?: readonly Permission[] } & Partial<typeof roles.$inferInsert> = {},
): Promise<RoleRow> {
  const { permissions = [], ...overrides } = options;
  const key = overrides.key ?? `role_${next()}`;
  const [row] = await database
    .insert(roles)
    .values({ id: newId(), key, name: overrides.name ?? `Role ${key}`, ...overrides })
    .returning();
  if (!row) throw new Error("buildRole failed");
  if (permissions.length > 0) {
    await database
      .insert(rolePermissions)
      .values(permissions.map((permission) => ({ roleId: row.id, permission })));
  }
  return row;
}

/** The seeded system role, created with its default permissions if this file has not made it yet. */
export async function systemRole(database: DbOrTx, key: Role): Promise<RoleRow> {
  const [existing] = await database.select().from(roles).where(eq(roles.key, key));
  if (existing) return existing;
  const definition = systemRoleDefinition(key);
  return buildRole(database, {
    key,
    name: definition.name,
    description: definition.description,
    audience: definition.audience,
    isSystem: true,
    permissions: DEFAULT_ROLE_PERMISSIONS[key],
  });
}

export interface BuiltUser {
  readonly user: UserRow;
  readonly password: string;
  readonly roles: RoleRow[];
  readonly branchIds: string[];
}

/**
 * A staff user (by default) with a known password. `roles` takes system role keys or role rows;
 * `branchIds` defaults to one new branch for non-owners.
 */
export async function buildUser(
  database: DbOrTx,
  options: {
    roles?: readonly (Role | RoleRow)[];
    branchIds?: readonly string[];
    password?: string;
    pin?: string | null;
  } & Partial<typeof users.$inferInsert> = {},
): Promise<BuiltUser> {
  const {
    roles: roleInputs = ["cashier"],
    branchIds,
    password = TEST_PASSWORD,
    pin = null,
    ...overrides
  } = options;
  const [user] = await database
    .insert(users)
    .values({
      id: newId(),
      type: "staff",
      name: `Test user ${next()}`,
      phone: uniquePhone(),
      username: uniqueUsername(),
      passwordHash: await hashSecret(password),
      passwordChangedAt: new Date(),
      pinHash: pin === null ? null : await hashSecret(pin),
      ...overrides,
    })
    .returning();
  if (!user) throw new Error("buildUser failed");

  const assigned: RoleRow[] = [];
  for (const input of roleInputs) {
    assigned.push(
      typeof input === "string" && isSystemRole(input)
        ? await systemRole(database, input)
        : (input as RoleRow),
    );
  }
  if (assigned.length > 0) {
    await database
      .insert(userRoles)
      .values(assigned.map((role) => ({ userId: user.id, roleId: role.id })));
  }

  const isOwner = assigned.some((role) => role.key === "owner");
  const branchList = branchIds ?? (isOwner ? [] : [(await buildBranch(database)).id]);
  if (branchList.length > 0) {
    await database
      .insert(userBranches)
      .values(branchList.map((branchId) => ({ userId: user.id, branchId })));
  }
  return { user, password, roles: assigned, branchIds: [...branchList] };
}

/** A live session for the user (staff lifetimes by default) and its raw token. */
export async function buildSession(
  database: DbOrTx,
  userId: string,
  overrides: Partial<typeof sessions.$inferInsert> = {},
): Promise<{ token: string; session: typeof sessions.$inferSelect }> {
  const token = newSessionToken();
  const [session] = await database
    .insert(sessions)
    .values({
      id: newId(),
      userId,
      tokenHash: hashSessionToken(token),
      client: "web",
      idleTimeoutMinutes: 12 * 60,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      ...overrides,
    })
    .returning();
  if (!session) throw new Error("buildSession failed");
  return { token, session };
}

/** A supplier with a unique code (company-wide master data, PUR-01). */
export async function buildSupplier(
  database: DbOrTx,
  overrides: Partial<typeof suppliers.$inferInsert> = {},
): Promise<typeof suppliers.$inferSelect> {
  const code = overrides.code ?? `SUP${next().toString(36).toUpperCase().padStart(4, "0")}`;
  const [row] = await database
    .insert(suppliers)
    .values({ id: newId(), code, name: `Supplier ${code}`, ...overrides })
    .returning();
  if (!row) throw new Error("buildSupplier failed");
  return row;
}
