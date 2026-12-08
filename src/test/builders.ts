/**
 * Test data builders (docs/09-testing-and-quality.md §2). Each builder inserts one valid row with
 * unique values and accepts overrides; there are no shared mutable fixtures. Builders take a
 * `Db | Tx`, so they work inside `withRollback` and in HTTP tests alike.
 */
import {
  DEFAULT_ROLE_PERMISSIONS,
  type SettingKey,
  type SettingValue,
  isSystemRole,
  systemRoleDefinition,
  type Permission,
  type Role,
} from "@supershop/shared";
import { eq } from "drizzle-orm";
import type { DbOrTx } from "../db/client";
import {
  barcodes,
  branches,
  brands,
  business,
  categories,
  products,
  rolePermissions,
  roles,
  sessions,
  settings,
  suppliers,
  terminals,
  userBranches,
  units,
  userRoles,
  users,
  variants,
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
  // Test files run in parallel on one database: another may create the role first.
  const [created] = await database
    .insert(roles)
    .values({
      id: newId(),
      key,
      name: definition.name,
      description: definition.description,
      audience: definition.audience,
      isSystem: true,
    })
    .onConflictDoNothing({ target: roles.key })
    .returning();
  if (created) {
    const permissions = DEFAULT_ROLE_PERMISSIONS[key];
    if (permissions.length > 0) {
      await database
        .insert(rolePermissions)
        .values(permissions.map((permission) => ({ roleId: created.id, permission })));
    }
    return created;
  }
  const [other] = await database.select().from(roles).where(eq(roles.key, key));
  if (!other) throw new Error(`systemRole: ${key} could not be created`);
  return other;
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

// ---------------------------------------------------------------------------------------------
// Catalog (phase 2)

function letters(value: number): string {
  let rest = value;
  let text = "";
  do {
    text = String.fromCharCode(97 + (rest % 26)) + text;
    rest = Math.floor(rest / 26);
  } while (rest > 0);
  return text;
}

/** A unit of measure with a unique code (counted by default; `allowsFraction` for kg, l …). */
export async function buildUnit(
  database: DbOrTx,
  overrides: Partial<typeof units.$inferInsert> = {},
): Promise<typeof units.$inferSelect> {
  const code = overrides.code ?? `u${letters(next())}`.slice(0, 8);
  const [row] = await database
    .insert(units)
    .values({ id: newId(), code, name: `Unit ${code}`, allowsFraction: false, ...overrides })
    .returning();
  if (!row) throw new Error("buildUnit failed");
  return row;
}

/** A category; a root unless `parentId` is given (the depth follows the parent). */
export async function buildCategory(
  database: DbOrTx,
  overrides: Partial<typeof categories.$inferInsert> = {},
): Promise<typeof categories.$inferSelect> {
  const tag = next();
  let depth = overrides.depth ?? 1;
  if (overrides.depth === undefined && overrides.parentId) {
    const [parent] = await database
      .select({ depth: categories.depth })
      .from(categories)
      .where(eq(categories.id, overrides.parentId));
    depth = (parent?.depth ?? 0) + 1;
  }
  const [row] = await database
    .insert(categories)
    .values({
      id: newId(),
      name: `Category ${tag}`,
      slug: `category-${tag}`,
      ...overrides,
      depth,
    })
    .returning();
  if (!row) throw new Error("buildCategory failed");
  return row;
}

export async function buildBrand(
  database: DbOrTx,
  overrides: Partial<typeof brands.$inferInsert> = {},
): Promise<typeof brands.$inferSelect> {
  const [row] = await database
    .insert(brands)
    .values({ id: newId(), name: `Brand ${next()}`, ...overrides })
    .returning();
  if (!row) throw new Error("buildBrand failed");
  return row;
}

/** One more SKU of an existing product (not the default unless asked). */
export async function buildVariant(
  database: DbOrTx,
  productId: string,
  overrides: Partial<typeof variants.$inferInsert> & { barcode?: string } = {},
): Promise<typeof variants.$inferSelect> {
  const { barcode, ...values } = overrides;
  const tag = next();
  const [row] = await database
    .insert(variants)
    .values({
      id: newId(),
      productId,
      sku: `TSKU-${tag}`,
      name: `Variant ${tag}`,
      pricePaisa: 10_000,
      ...values,
    })
    .returning();
  if (!row) throw new Error("buildVariant failed");
  if (barcode) {
    await database.insert(barcodes).values({
      id: newId(),
      variantId: row.id,
      code: barcode,
      kind: "other",
      isPrimary: true,
    });
  }
  return row;
}

export interface BuiltProduct {
  readonly product: typeof products.$inferSelect;
  /** The default SKU. */
  readonly variant: typeof variants.$inferSelect;
  readonly unit: typeof units.$inferSelect;
  readonly category: typeof categories.$inferSelect;
}

/**
 * An active product with one default SKU (৳100.00, no MRP unless given). Creates its own unit
 * and category unless `baseUnitId` / `categoryId` are passed. `saleType` follows the unit:
 * pass `saleType: "weight"` (or `"volume"`) to get a fractional unit.
 */
export async function buildProduct(
  database: DbOrTx,
  options: Partial<typeof products.$inferInsert> & {
    variant?: Partial<typeof variants.$inferInsert> & { barcode?: string };
  } = {},
): Promise<BuiltProduct> {
  const { variant: variantOverrides = {}, ...overrides } = options;
  const saleType = overrides.saleType ?? "piece";
  const unit = overrides.baseUnitId
    ? (await database.select().from(units).where(eq(units.id, overrides.baseUnitId)))[0]
    : await buildUnit(database, { allowsFraction: saleType !== "piece" });
  const category = overrides.categoryId
    ? (await database.select().from(categories).where(eq(categories.id, overrides.categoryId)))[0]
    : await buildCategory(database);
  if (!unit || !category) throw new Error("buildProduct: unit or category not found");
  const tag = next();
  const [product] = await database
    .insert(products)
    .values({
      id: newId(),
      name: `Product ${tag}`,
      slug: `product-${tag}`,
      vatRateBp: 1500,
      ...overrides,
      saleType,
      categoryId: category.id,
      baseUnitId: unit.id,
    })
    .returning();
  if (!product) throw new Error("buildProduct failed");
  const variant = await buildVariant(database, product.id, {
    name: product.name,
    isDefault: true,
    ...variantOverrides,
  });
  return { product, variant, unit, category };
}

/** Sets a company-wide setting directly (tests that exercise one configuration of a feature). */
export async function buildSetting<K extends SettingKey>(
  database: DbOrTx,
  key: K,
  value: SettingValue<K>,
): Promise<void> {
  await database
    .insert(settings)
    .values({ id: newId(), scope: "global", branchId: null, key, value })
    .onConflictDoUpdate({
      target: [settings.scope, settings.branchId, settings.key],
      set: { value, updatedAt: new Date() },
    });
}
