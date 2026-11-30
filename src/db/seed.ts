import { pathToFileURL } from "node:url";
import {
  bdMobileSchema,
  DEFAULT_DOCUMENT_PREFIXES,
  DEFAULT_NUMBER_PADDING,
  DEFAULT_ROLE_PERMISSIONS,
  DOCUMENT_TYPES,
  isTerminalDocumentType,
  OWNER_ROLE,
  passwordSchema,
  SETTING_DEFINITIONS,
  SETTING_KEYS,
  STAFF_PERMISSIONS,
  SYSTEM_ROLE_DEFINITIONS,
  type Permission,
  type Role,
} from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { newId } from "../lib/ids";
import { createDefaultCashAccounts } from "../modules/accounting/default-cash-accounts";
import { ensureSystemAccounts } from "../modules/accounting/posting.repository";
import { createDefaultLocations } from "../modules/inventory/default-locations";
import { generatePassword, hashSecret } from "../lib/password";
import { systemContext } from "../lib/request-context";
import * as audit from "../modules/audit/audit.service";
import type { DbOrTx, Tx } from "./client";
import { syncPermissions } from "./permission-catalogue";
import {
  branches,
  business,
  numberSeries,
  roleDefaultGrants,
  rolePermissions,
  roles,
  settings,
  terminals,
  units,
  userRoles,
  users,
} from "./schema";

/**
 * Base data (docs/03-database.md §5): business, one branch, one web terminal, system roles and
 * permissions, an owner user, units and default settings. Idempotent: it only adds what is
 * missing and never overwrites data the owner has changed. Run on every deploy.
 */

export interface SeedOptions {
  readonly businessName: string;
  readonly branch: { readonly code: string; readonly name: string };
  readonly terminal: { readonly code: string; readonly name: string };
  readonly owner: {
    readonly name: string;
    readonly username: string;
    readonly phone: string | null;
    /** `null`: generate one, print it once, and require a change at first login. */
    readonly password: string | null;
  };
}

export interface SeedResult {
  readonly newPermissions: number;
  /** Default permissions given to existing system roles in this run (D-090). */
  readonly defaultsGranted: number;
  readonly rolesCreated: string[];
  readonly businessCreated: boolean;
  readonly branchCreated: boolean;
  readonly terminalCreated: boolean;
  readonly unitsCreated: number;
  readonly accountsCreated: number;
  readonly cashAccountsCreated: number;
  readonly settingsCreated: number;
  readonly ownerCreated: boolean;
  readonly generatedOwnerPassword: string | null;
}

export const SEED_UNITS = [
  { code: "pc", name: "Piece", allowsFraction: false },
  { code: "kg", name: "Kilogram", allowsFraction: true },
  { code: "g", name: "Gram", allowsFraction: false },
  { code: "l", name: "Litre", allowsFraction: true },
  { code: "ml", name: "Millilitre", allowsFraction: false },
  { code: "m", name: "Metre", allowsFraction: true },
  { code: "pack", name: "Pack", allowsFraction: false },
  { code: "dz", name: "Dozen", allowsFraction: false },
  { code: "box", name: "Box", allowsFraction: false },
  { code: "ctn", name: "Carton", allowsFraction: false },
  { code: "bag", name: "Bag", allowsFraction: false },
] as const;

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
async function seedRoles(tx: DbOrTx): Promise<{ created: string[]; granted: number }> {
  const created: string[] = [];
  let granted = 0;
  for (const definition of SYSTEM_ROLE_DEFINITIONS) {
    const defaults: readonly Permission[] = DEFAULT_ROLE_PERMISSIONS[definition.key as Role];
    const [existing] = await tx.select().from(roles).where(eq(roles.key, definition.key));
    if (!existing) {
      const id = newId();
      await tx.insert(roles).values({
        id,
        key: definition.key,
        name: definition.name,
        description: definition.description,
        audience: definition.audience,
        isSystem: true,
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

async function seedNumberSeries(tx: DbOrTx, branchId: string, terminalId: string): Promise<void> {
  const rows = DOCUMENT_TYPES.map((docType) => ({
    id: newId(),
    branchId,
    terminalId: isTerminalDocumentType(docType) ? terminalId : null,
    docType,
    prefix: DEFAULT_DOCUMENT_PREFIXES[docType],
    padding: DEFAULT_NUMBER_PADDING,
  }));
  await tx.insert(numberSeries).values(rows).onConflictDoNothing();
}

async function findOwner(tx: DbOrTx): Promise<string | undefined> {
  const [row] = await tx
    .select({ id: users.id })
    .from(users)
    .innerJoin(userRoles, eq(userRoles.userId, users.id))
    .innerJoin(roles, eq(roles.id, userRoles.roleId))
    .where(and(eq(roles.key, OWNER_ROLE), eq(users.isActive, true)))
    .limit(1);
  return row?.id;
}

async function seedOwner(
  tx: DbOrTx,
  owner: SeedOptions["owner"],
): Promise<{ created: boolean; generatedPassword: string | null }> {
  if (await findOwner(tx)) return { created: false, generatedPassword: null };

  const [taken] = await tx
    .select({ id: users.id })
    .from(users)
    .where(eq(users.username, owner.username));
  if (taken) {
    throw new Error(`Cannot create the owner: username "${owner.username}" is already in use`);
  }
  const generatedPassword = owner.password === null ? generatePassword() : null;
  const password = owner.password ?? generatedPassword ?? "";
  const [ownerRole] = await tx
    .select({ id: roles.id })
    .from(roles)
    .where(eq(roles.key, OWNER_ROLE));
  if (!ownerRole) throw new Error("The owner role is missing");

  const id = newId();
  const now = new Date();
  await tx.insert(users).values({
    id,
    type: "staff",
    name: owner.name,
    username: owner.username,
    phone: owner.phone,
    passwordHash: await hashSecret(password),
    passwordChangedAt: now,
    mustChangePassword: generatedPassword !== null,
  });
  await tx.insert(userRoles).values({ userId: id, roleId: ownerRole.id });
  return { created: true, generatedPassword };
}

export { syncPermissions };

export async function seedDatabase(tx: Tx, options: SeedOptions): Promise<SeedResult> {
  const newPermissions = await syncPermissions(tx);
  const { created: rolesCreated, granted: defaultsGranted } = await seedRoles(tx);

  const [existingBusiness] = await tx.select({ id: business.id }).from(business).limit(1);
  if (!existingBusiness)
    await tx.insert(business).values({ id: newId(), name: options.businessName });

  // The first branch and its web terminal are created only on an empty database; branches and
  // terminals the owner adds later are never touched (their series come from the org module).
  const [anyBranch] = await tx.select({ id: branches.id }).from(branches).limit(1);
  const [anyTerminal] = await tx.select({ id: terminals.id }).from(terminals).limit(1);
  if (!anyBranch) {
    const [branch] = await tx
      .insert(branches)
      .values({ id: newId(), code: options.branch.code, name: options.branch.name })
      .returning();
    if (!branch) throw new Error("Could not create the first branch");
    await createDefaultLocations(tx, branch.id, null);
    const [terminal] = await tx
      .insert(terminals)
      .values({
        id: newId(),
        branchId: branch.id,
        code: options.terminal.code,
        name: options.terminal.name,
        type: "web",
      })
      .returning();
    if (!terminal) throw new Error("Could not create the first terminal");
    await seedNumberSeries(tx, branch.id, terminal.id);
  }

  // ACC-01: the default chart of accounts, and every branch's till and safe cash accounts.
  const accountsCreated = await ensureSystemAccounts(tx);
  let cashAccountsCreated = 0;
  for (const branch of await tx.select({ id: branches.id }).from(branches)) {
    cashAccountsCreated += await createDefaultCashAccounts(tx, branch.id, null);
  }

  const unitsCreated = await tx
    .insert(units)
    .values(SEED_UNITS.map((unit) => ({ id: newId(), ...unit })))
    .onConflictDoNothing()
    .returning({ id: units.id });

  const settingsCreated = await tx
    .insert(settings)
    .values(
      SETTING_KEYS.map((key) => ({
        id: newId(),
        scope: "global" as const,
        key,
        value: SETTING_DEFINITIONS[key].defaultValue,
      })),
    )
    .onConflictDoNothing()
    .returning({ id: settings.id });

  const owner = await seedOwner(tx, options.owner);

  const result: SeedResult = {
    newPermissions: newPermissions.length,
    defaultsGranted,
    rolesCreated,
    businessCreated: !existingBusiness,
    branchCreated: !anyBranch,
    terminalCreated: !anyBranch && !anyTerminal,
    unitsCreated: unitsCreated.length,
    accountsCreated,
    cashAccountsCreated,
    settingsCreated: settingsCreated.length,
    ownerCreated: owner.created,
    generatedOwnerPassword: owner.generatedPassword,
  };
  const changed =
    result.newPermissions > 0 ||
    result.defaultsGranted > 0 ||
    result.rolesCreated.length > 0 ||
    result.businessCreated ||
    result.branchCreated ||
    result.terminalCreated ||
    result.unitsCreated > 0 ||
    result.accountsCreated > 0 ||
    result.cashAccountsCreated > 0 ||
    result.settingsCreated > 0 ||
    result.ownerCreated;
  if (changed) {
    await audit.record(tx, systemContext(newId()), {
      action: "system.seeded",
      entityType: "system",
      entityId: null,
      after: { ...result, generatedOwnerPassword: undefined },
    });
  }
  return result;
}

/** Seed options from SEED_* environment variables (documented in .env.example). */
export function seedOptionsFromEnv(source: NodeJS.ProcessEnv): SeedOptions {
  const optional = z
    .string()
    .trim()
    .optional()
    .transform((value) => (value ? value : undefined));
  const schema = z.object({
    SEED_BUSINESS_NAME: z.string().trim().min(1).max(120).default("SuperShop"),
    SEED_BRANCH_CODE: z
      .string()
      .regex(/^[A-Z0-9]{2,4}$/)
      .default("MN"),
    SEED_BRANCH_NAME: z.string().trim().min(1).max(120).default("Main branch"),
    SEED_OWNER_NAME: z.string().trim().min(1).max(120).default("Owner"),
    SEED_OWNER_USERNAME: z
      .string()
      .regex(/^[a-z0-9][a-z0-9._-]{2,31}$/)
      .default("owner"),
    SEED_OWNER_PHONE: optional.pipe(bdMobileSchema.optional()),
    SEED_OWNER_PASSWORD: optional.pipe(passwordSchema.optional()),
  });
  const env = schema.parse(source);
  return {
    businessName: env.SEED_BUSINESS_NAME,
    branch: { code: env.SEED_BRANCH_CODE, name: env.SEED_BRANCH_NAME },
    terminal: { code: "W1", name: "Web POS 1" },
    owner: {
      name: env.SEED_OWNER_NAME,
      username: env.SEED_OWNER_USERNAME,
      phone: env.SEED_OWNER_PHONE ?? null,
      password: env.SEED_OWNER_PASSWORD ?? null,
    },
  };
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const { db, closeDatabase } = await import("./client");
  try {
    const options = seedOptionsFromEnv(process.env);
    const result = await db.transaction((tx) => seedDatabase(tx, options));
    console.warn("Seed complete:", { ...result, generatedOwnerPassword: undefined });
    if (result.generatedOwnerPassword) {
      // Shown once to the operator on the terminal (never logged); it must be changed at first login.
      console.warn(
        `\nOwner account created. Sign in as "${options.owner.username}" with this temporary password:\n\n  ${result.generatedOwnerPassword}\n`,
      );
    }
  } finally {
    await closeDatabase();
  }
}
