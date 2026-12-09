import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  OWNER_ROLE,
  type CreateUserResultDto,
  type PasswordResetResultDto,
  type SessionDto,
  type UserDto,
  type UserListItemDto,
  type setUserScopesBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { isPgError, PG_ERROR, pgError } from "../../db/errors";
import {
  AppError,
  conflictError,
  duplicateError,
  forbidden,
  notFound,
  ruleError,
} from "../../lib/errors";
import { generatePassword, hashSecret } from "../../lib/password";
import { blindIndex } from "../../lib/secret-box";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertPasswordFitsAccount } from "../auth/password-policy";
import { clearTrustedDevices } from "../auth/auth.repository";
import { endSessionsOfUser, liveSessionsOf } from "../auth/session.service";
import { disableTotp } from "../auth/totp.repository";
import * as orgBranches from "../org/branches.service";
import {
  assertBranchesInScope,
  assertCanHandleRoles,
  assertCanTakeCredentials,
  assertNotSelf,
  isUserInScope,
} from "./guards";
import * as accessRepository from "./access.repository";
import * as rolesRepository from "./roles.repository";
import * as usersRepository from "./users.repository";
import type { UserRow } from "./users.repository";
import { replaceScopes, scopesOf } from "./scopes";

interface RoleRef {
  readonly id: string;
  readonly key: string;
  readonly name: string;
}
interface BranchRef {
  readonly id: string;
  readonly code: string;
  readonly name: string;
}

interface LoadedUser {
  readonly user: UserRow;
  readonly roles: RoleRef[];
  readonly branches: BranchRef[];
  readonly isOwner: boolean;
}

function toListItem(loaded: LoadedUser): UserListItemDto {
  const { user } = loaded;
  return {
    id: user.id,
    name: user.name,
    username: user.username,
    phone: user.phone,
    email: user.email,
    isActive: user.isActive,
    isOwner: loaded.isOwner,
    roles: loaded.roles,
    branches: loaded.branches,
    lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
    lockedUntil:
      user.lockedUntil && user.lockedUntil.getTime() > Date.now()
        ? user.lockedUntil.toISOString()
        : null,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
  };
}

function toDto(loaded: LoadedUser): UserDto {
  const { user } = loaded;
  return {
    ...toListItem(loaded),
    hasPin: user.pinHash !== null,
    hasSupervisorCard: user.cardHash !== null,
    mustChangePassword: user.mustChangePassword,
    passwordChangedAt: user.passwordChangedAt?.toISOString() ?? null,
    pinChangedAt: user.pinChangedAt?.toISOString() ?? null,
    createdBy: user.createdBy,
  };
}

/** What the audit log keeps about a user: identity and access, never credentials. */
function snapshot(loaded: {
  user: UserRow;
  roles: readonly RoleRef[];
  branches: readonly BranchRef[];
}) {
  return {
    name: loaded.user.name,
    username: loaded.user.username,
    phone: loaded.user.phone,
    email: loaded.user.email,
    isActive: loaded.user.isActive,
    roles: loaded.roles.map((role) => role.key).sort(),
    branches: loaded.branches.map((branch) => branch.code).sort(),
  };
}

async function hydrate(database: DbOrTx, rows: readonly UserRow[]): Promise<LoadedUser[]> {
  const ids = rows.map((row) => row.id);
  const [roleRows, branchRows] = await Promise.all([
    usersRepository.rolesOfUsers(database, ids),
    usersRepository.branchesOfUsers(database, ids),
  ]);
  return rows.map((user) => {
    const roles = roleRows
      .filter((row) => row.userId === user.id)
      .map(({ id, key, name }) => ({ id, key, name }));
    return {
      user,
      roles,
      branches: branchRows
        .filter((row) => row.userId === user.id)
        .map(({ id, code, name }) => ({ id, code, name })),
      isOwner: roles.some((role) => role.key === OWNER_ROLE),
    };
  });
}

/** Loads a staff user the actor may see, or answers 404 (docs/06-security.md §3). */
async function loadVisible(
  context: AuthedContext,
  id: string,
  database: DbOrTx = db,
): Promise<LoadedUser> {
  const user = await usersRepository.findStaffUser(database, id);
  if (!user) throw notFound("User");
  const [loaded] = await hydrate(database, [user]);
  if (
    !loaded ||
    !isUserInScope(context.actor, {
      isOwner: loaded.isOwner,
      branchIds: loaded.branches.map((b) => b.id),
    })
  ) {
    throw notFound("User");
  }
  return loaded;
}

/** Visible, and changeable by this actor: owners are managed only by owners. */
async function loadManageable(context: AuthedContext, id: string): Promise<LoadedUser> {
  const loaded = await loadVisible(context, id);
  if (loaded.isOwner && !context.actor.isOwner)
    throw forbidden("Only an owner can change an owner");
  return loaded;
}

/** Manageable, and the actor may also take over how the user signs in (password, PIN, identifiers). */
async function assertCredentialsManageable(
  context: AuthedContext,
  loaded: LoadedUser,
): Promise<void> {
  if (context.actor.isOwner) return;
  const rows = await accessRepository.findPermissionsOfRoles(
    db,
    loaded.roles.map((role) => role.id),
  );
  assertCanTakeCredentials(context.actor, {
    permissions: rows.map((row) => row.permission),
    branchIds: loaded.branches.map((branch) => branch.id),
  });
}

/**
 * Run inside the transaction that removes an owner: an advisory lock makes concurrent removals
 * wait for each other, so two owners cannot deactivate or demote one another at the same time.
 */
async function assertNotLastOwner(tx: Tx, loaded: LoadedUser, message: string): Promise<void> {
  if (!loaded.isOwner || !loaded.user.isActive) return;
  await usersRepository.lockOwnerChanges(tx);
  if ((await usersRepository.countOtherActiveOwners(tx, loaded.user.id)) === 0) {
    throw ruleError(BUSINESS_RULES.LAST_OWNER, message);
  }
}

/** Assignable roles with their permissions; unknown, archived or non-staff roles are refused. */
async function resolveRoles(roleIds: readonly string[]) {
  const rows = await rolesRepository.findRoles(db, roleIds);
  if (rows.length !== new Set(roleIds).size) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "roleIds", message: "One of the roles does not exist" },
    ]);
  }
  const notStaff = rows.find((role) => role.audience !== "staff");
  if (notStaff) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "roleIds", message: `"${notStaff.name}" is not a staff role` },
    ]);
  }
  const archived = rows.find((role) => !role.isActive);
  if (archived) {
    throw ruleError(
      BUSINESS_RULES.ROLE_INACTIVE,
      `"${archived.name}" is archived and cannot be assigned`,
    );
  }
  const permissions = await rolesRepository.permissionsOf(
    db,
    rows.map((role) => role.id),
  );
  return rows.map((role) => ({
    id: role.id,
    key: role.key,
    name: role.name,
    permissions: permissions.get(role.id) ?? [],
  }));
}

/** Translates a unique-constraint race into the same 409 the pre-check gives. */
function duplicateFromPg(error: unknown): AppError | undefined {
  if (!isPgError(error, PG_ERROR.UNIQUE_VIOLATION)) return undefined;
  const constraint = pgError(error)?.constraint ?? "";
  if (constraint === "users_type_phone_uq")
    return duplicateError("phone", "This phone number is already used by another user");
  if (constraint === "users_username_uq")
    return duplicateError("username", "This username is already taken");
  if (constraint === "users_type_email_uq")
    return duplicateError("email", "This e-mail address is already used by another user");
  return undefined;
}

async function assertIdentifiersFree(
  values: { phone?: string | null; username?: string | null; email?: string | null },
  excludeId?: string,
): Promise<void> {
  const taken = await usersRepository.findTakenIdentifier(db, values, excludeId);
  if (taken === "phone")
    throw duplicateError("phone", "This phone number is already used by another user");
  if (taken === "username") throw duplicateError("username", "This username is already taken");
  if (taken === "email")
    throw duplicateError("email", "This e-mail address is already used by another user");
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && [...a].sort().join() === [...b].sort().join();
}

export async function list(
  context: AuthedContext,
  query: Omit<usersRepository.UserListFilters, "scope"> & {
    page: number;
    pageSize: number;
    sort: { field: "name" | "createdAt" | "lastLoginAt"; direction: "asc" | "desc" };
  },
): Promise<{ rows: UserListItemDto[]; total: number }> {
  const { page, pageSize, sort, ...filters } = query;
  const result = await usersRepository.listUsers(
    db,
    { ...filters, scope: context.actor.isOwner ? "all" : context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: (await hydrate(db, result.rows)).map(toListItem), total: result.total };
}

export async function get(context: AuthedContext, id: string): Promise<UserDto> {
  const loaded = await loadVisible(context, id);
  return { ...toDto(loaded), scopes: await scopesOf(db, loaded.user.id) };
}

/** AUTH-11: the regions and legal entities whose branches the user may act in. */
export async function setScopes(
  context: AuthedContext,
  id: string,
  body: z.output<typeof setUserScopesBodySchema>,
): Promise<UserDto> {
  assertNotSelf(context.actor, id, "You cannot change your own access");
  const loaded = await loadManageable(context, id);
  await db.transaction(async (tx) => {
    await replaceScopes(tx, context, loaded.user.id, body);
    // Bumps the user's sync version, so cached access is reloaded.
    await usersRepository.updateUser(tx, loaded.user.id, {
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
  });
  return get(context, id);
}

/**
 * Creates a staff user (AUTH-08). The first password must be changed at first sign-in; when none
 * is given a temporary one is generated and returned once. Repeating the same `id` returns the
 * existing user (idempotent create).
 */
export async function create(
  context: AuthedContext,
  body: {
    id: string;
    name: string;
    phone: string | null;
    username: string | null;
    email: string | null;
    roleIds: readonly string[];
    branchIds: readonly string[];
    password?: string | undefined;
  },
): Promise<{ result: CreateUserResultDto; created: boolean }> {
  const existing = await usersRepository.findAnyUser(db, body.id);
  if (existing) {
    const loaded = await loadVisible(context, body.id);
    const same =
      existing.name === body.name &&
      existing.phone === body.phone &&
      existing.username === body.username &&
      existing.email === body.email &&
      sameSet(
        loaded.roles.map((role) => role.id),
        body.roleIds,
      ) &&
      sameSet(
        loaded.branches.map((branch) => branch.id),
        body.branchIds,
      );
    if (!same)
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different user already has this id");
    return { result: { user: toDto(loaded) }, created: false };
  }

  const roles = await resolveRoles(body.roleIds);
  assertCanHandleRoles(context.actor, roles);
  const willBeOwner = roles.some((role) => role.key === OWNER_ROLE);
  if (!willBeOwner && body.branchIds.length === 0) {
    throw ruleError(BUSINESS_RULES.BRANCH_REQUIRED, "Choose at least one branch for this user", {
      field: "branchIds",
    });
  }
  assertBranchesInScope(context.actor, body.branchIds);
  const branches = await orgBranches.requireActiveBranches(body.branchIds);
  await assertIdentifiersFree(body);
  if (body.password) {
    assertPasswordFitsAccount(body.password, body, "password");
  }
  const temporaryPassword = body.password ? undefined : generatePassword();
  const passwordHash = await hashSecret(body.password ?? temporaryPassword ?? "");

  try {
    const user = await db.transaction(async (tx) => {
      const now = new Date();
      const created = await usersRepository.insertUser(tx, {
        id: body.id,
        type: "staff",
        name: body.name,
        phone: body.phone,
        username: body.username,
        email: body.email,
        passwordHash,
        passwordChangedAt: now,
        mustChangePassword: true,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
        createdAt: now,
        updatedAt: now,
      });
      await usersRepository.replaceRoles(tx, created.id, body.roleIds, context.actor.id);
      await usersRepository.replaceBranches(tx, created.id, body.branchIds, context.actor.id);
      await audit.record(tx, context, {
        action: "user.created",
        entityType: "user",
        entityId: created.id,
        after: {
          ...snapshot({ user: created, roles, branches }),
          passwordGenerated: !body.password,
        },
      });
      return created;
    });
    const loaded: LoadedUser = { user, roles, branches, isOwner: willBeOwner };
    return {
      result: { user: toDto(loaded), ...(temporaryPassword ? { temporaryPassword } : {}) },
      created: true,
    };
  } catch (error) {
    throw duplicateFromPg(error) ?? error;
  }
}

export async function update(
  context: AuthedContext,
  id: string,
  body: {
    name?: string | undefined;
    phone?: string | null | undefined;
    username?: string | null | undefined;
    email?: string | null | undefined;
    ifUnmodifiedSince?: string | undefined;
  },
): Promise<UserDto> {
  const loaded = await loadManageable(context, id);
  const { user } = loaded;
  if (body.ifUnmodifiedSince && user.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)) {
    throw conflictError(
      CONFLICT_REASONS.STALE,
      "Someone else changed this user. Reload and try again.",
    );
  }
  const next = {
    name: body.name ?? user.name,
    phone: body.phone !== undefined ? body.phone : user.phone,
    username: body.username !== undefined ? body.username : user.username,
    email: body.email !== undefined ? body.email : user.email,
  };
  if (next.phone !== user.phone || next.username !== user.username || next.email !== user.email) {
    await assertCredentialsManageable(context, loaded);
  }
  if (next.phone === null && next.username === null) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "username", message: "Give a phone number or a username to sign in with" },
    ]);
  }
  await assertIdentifiersFree(
    {
      phone: next.phone !== user.phone ? next.phone : null,
      username: next.username !== user.username ? next.username : null,
      email: next.email !== user.email ? next.email : null,
    },
    user.id,
  );
  try {
    const updated = await db.transaction(async (tx) => {
      const row = await usersRepository.updateUser(tx, user.id, {
        ...next,
        updatedAt: new Date(),
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "user.updated",
        entityType: "user",
        entityId: user.id,
        before: { name: user.name, phone: user.phone, username: user.username, email: user.email },
        after: next,
      });
      return row;
    });
    return toDto({ ...loaded, user: updated });
  } catch (error) {
    throw duplicateFromPg(error) ?? error;
  }
}

/**
 * Replaces a user's roles. The actor must hold every permission of the roles added and removed;
 * the last owner keeps the owner role; the user's sessions end (docs/06-security.md §2).
 */
export async function setRoles(
  context: AuthedContext,
  id: string,
  roleIds: readonly string[],
): Promise<UserDto> {
  assertNotSelf(context.actor, id, "You cannot change your own roles");
  const loaded = await loadManageable(context, id);
  const next = await resolveRoles(roleIds);
  const removedIds = loaded.roles
    .map((role) => role.id)
    .filter((roleId) => !roleIds.includes(roleId));
  const removedPermissions = await rolesRepository.permissionsOf(db, removedIds);
  const addedOrRemoved = [
    ...next.filter((role) => !loaded.roles.some((current) => current.id === role.id)),
    ...loaded.roles
      .filter((role) => removedIds.includes(role.id))
      .map((role) => ({ key: role.key, permissions: removedPermissions.get(role.id) ?? [] })),
  ];
  assertCanHandleRoles(context.actor, addedOrRemoved);
  const willBeOwner = next.some((role) => role.key === OWNER_ROLE);
  if (!willBeOwner && loaded.branches.length === 0) {
    throw ruleError(
      BUSINESS_RULES.BRANCH_REQUIRED,
      "Give this user a branch before removing the owner role",
    );
  }
  if (
    sameSet(
      loaded.roles.map((role) => role.id),
      roleIds,
    )
  )
    return toDto(loaded);

  await db.transaction(async (tx) => {
    if (!willBeOwner)
      await assertNotLastOwner(tx, loaded, "The last owner must keep the owner role");
    await usersRepository.replaceRoles(tx, loaded.user.id, roleIds, context.actor.id);
    await usersRepository.updateUser(tx, loaded.user.id, {
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    const ended = await endSessionsOfUser(tx, loaded.user.id, "roles_changed");
    await audit.record(tx, context, {
      action: "user.roles_changed",
      entityType: "user",
      entityId: loaded.user.id,
      before: { roles: loaded.roles.map((role) => role.key).sort() },
      after: { roles: next.map((role) => role.key).sort(), endedSessions: ended },
    });
  });
  return get(context, id);
}

/** Replaces a user's branches, within the actor's own branches. */
export async function setBranches(
  context: AuthedContext,
  id: string,
  branchIds: readonly string[],
): Promise<UserDto> {
  assertNotSelf(context.actor, id, "You cannot change your own branches");
  const loaded = await loadManageable(context, id);
  const current = loaded.branches.map((branch) => branch.id);
  const added = branchIds.filter((branchId) => !current.includes(branchId));
  const removed = current.filter((branchId) => !branchIds.includes(branchId));
  assertBranchesInScope(context.actor, [...added, ...removed]);
  const scoped = await accessRepository.hasScopeGrants(db, loaded.user.id);
  if (!loaded.isOwner && branchIds.length === 0 && !scoped) {
    throw ruleError(BUSINESS_RULES.BRANCH_REQUIRED, "A user needs at least one branch", {
      field: "branchIds",
    });
  }
  const addedBranches = await orgBranches.requireActiveBranches(added);
  if (added.length === 0 && removed.length === 0) return toDto(loaded);

  await db.transaction(async (tx) => {
    await usersRepository.replaceBranches(tx, loaded.user.id, branchIds, context.actor.id);
    await usersRepository.updateUser(tx, loaded.user.id, {
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "user.branches_changed",
      entityType: "user",
      entityId: loaded.user.id,
      before: { branches: loaded.branches.map((branch) => branch.code).sort() },
      after: {
        branches: [
          ...loaded.branches.filter((branch) => !removed.includes(branch.id)),
          ...addedBranches,
        ]
          .map((branch) => branch.code)
          .sort(),
      },
    });
  });
  return get(context, id);
}

export async function deactivate(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<UserDto> {
  assertNotSelf(context.actor, id, "You cannot deactivate yourself");
  const loaded = await loadManageable(context, id);
  if (!loaded.user.isActive) return toDto(loaded);
  const user = await db.transaction(async (tx) => {
    await assertNotLastOwner(tx, loaded, "The last active owner cannot be deactivated");
    const row = await usersRepository.updateUser(tx, loaded.user.id, {
      isActive: false,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    const ended = await endSessionsOfUser(tx, loaded.user.id, "user_deactivated");
    await audit.record(tx, context, {
      action: "user.deactivated",
      entityType: "user",
      entityId: loaded.user.id,
      before: { isActive: true },
      after: { isActive: false, endedSessions: ended },
      reason,
    });
    return row;
  });
  return toDto({ ...loaded, user });
}

export async function activate(context: AuthedContext, id: string): Promise<UserDto> {
  const loaded = await loadManageable(context, id);
  if (loaded.user.isActive) return toDto(loaded);
  const user = await db.transaction(async (tx) => {
    const row = await usersRepository.updateUser(tx, loaded.user.id, {
      isActive: true,
      failedLogins: 0,
      lockedUntil: null,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "user.activated",
      entityType: "user",
      entityId: loaded.user.id,
      before: { isActive: false },
      after: { isActive: true },
    });
    return row;
  });
  return toDto({ ...loaded, user });
}

/**
 * Administrator password reset (AUTH-08): every session ends, the lockout clears, and the user
 * must choose a new password at next sign-in.
 */
export async function resetPassword(
  context: AuthedContext,
  id: string,
  password: string | undefined,
): Promise<PasswordResetResultDto> {
  assertNotSelf(context.actor, id, "Change your own password from your account page");
  const loaded = await loadManageable(context, id);
  await assertCredentialsManageable(context, loaded);
  if (password) assertPasswordFitsAccount(password, loaded.user, "password");
  const temporaryPassword = password ? undefined : generatePassword();
  const passwordHash = await hashSecret(password ?? temporaryPassword ?? "");
  const endedSessions = await db.transaction(async (tx: Tx) => {
    const now = new Date();
    await usersRepository.updateUser(tx, loaded.user.id, {
      passwordHash,
      passwordChangedAt: now,
      mustChangePassword: true,
      failedLogins: 0,
      lockedUntil: null,
      updatedAt: now,
      updatedBy: context.actor.id,
    });
    const ended = await endSessionsOfUser(tx, loaded.user.id, "password_changed");
    await audit.record(tx, context, {
      action: "user.password_reset",
      entityType: "user",
      entityId: loaded.user.id,
      after: { endedSessions: ended, passwordGenerated: !password },
    });
    return ended;
  });
  return { endedSessions, ...(temporaryPassword ? { temporaryPassword } : {}) };
}

/**
 * OPS-10 (D-231): clears another user's authenticator and recovery codes (a lost phone). Their
 * sessions end and remembered devices are forgotten; the next sign-in sets the app up again when
 * a role requires it.
 */
export async function resetSecondFactor(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<{ endedSessions: number }> {
  assertNotSelf(context.actor, id, "Switch your own authenticator off from your account page");
  const loaded = await loadManageable(context, id);
  await assertCredentialsManageable(context, loaded);
  return db.transaction(async (tx: Tx) => {
    const now = new Date();
    await disableTotp(tx, loaded.user.id);
    const ended = await endSessionsOfUser(tx, loaded.user.id, "revoked_by_admin");
    const devices = await clearTrustedDevices(tx, loaded.user.id, now);
    await audit.record(tx, context, {
      action: "auth.totp_reset",
      entityType: "user",
      entityId: loaded.user.id,
      reason,
      after: {
        hadAuthenticator: loaded.user.totpEnabledAt !== null,
        endedSessions: ended,
        devices,
      },
    });
    return { endedSessions: ended };
  });
}

/** Sets another user's POS PIN (AUTH-02 needs it in phase 3); the user's sessions end. */
export async function setPin(context: AuthedContext, id: string, pin: string): Promise<UserDto> {
  assertNotSelf(context.actor, id, "Set your own PIN from your account page");
  const loaded = await loadManageable(context, id);
  await assertCredentialsManageable(context, loaded);
  const pinHash = await hashSecret(pin);
  const user = await db.transaction(async (tx) => {
    const now = new Date();
    const row = await usersRepository.updateUser(tx, loaded.user.id, {
      pinHash,
      pinChangedAt: now,
      updatedAt: now,
      updatedBy: context.actor.id,
    });
    const ended = await endSessionsOfUser(tx, loaded.user.id, "pin_changed");
    await audit.record(tx, context, {
      action: "user.pin_reset",
      entityType: "user",
      entityId: loaded.user.id,
      after: { endedSessions: ended, hadPin: loaded.user.pinHash !== null },
    });
    return row;
  });
  return toDto({ ...loaded, user });
}

/** The blind index's purpose for supervisor cards (overrides look the card up the same way). */
export const SUPERVISOR_CARD_PURPOSE = "supervisor-card";

/**
 * AUTH-17 (D-255): enrols a supervisor card. The card's number is kept twice: as argon2id (desktop
 * tills check a swipe offline, like the PIN) and as a keyed blind index (the server finds who
 * swiped, and one card belongs to one person). Never in plain text, never in the audit row.
 */
export async function setSupervisorCard(
  context: AuthedContext,
  id: string,
  cardCode: string,
): Promise<UserDto> {
  assertNotSelf(context.actor, id, "Someone else enrols your supervisor card");
  const loaded = await loadManageable(context, id);
  await assertCredentialsManageable(context, loaded);
  const cardIndex = blindIndex(SUPERVISOR_CARD_PURPOSE, cardCode);
  const owner = await usersRepository.findByCardIndex(db, cardIndex);
  if (owner && owner.id !== loaded.user.id) {
    throw conflictError(CONFLICT_REASONS.DUPLICATE, "This card is already another person's");
  }
  const cardHash = await hashSecret(cardCode);
  const user = await db.transaction(async (tx) => {
    const now = new Date();
    const row = await usersRepository.updateUser(tx, loaded.user.id, {
      cardHash,
      cardIndex,
      cardSetAt: now,
      updatedAt: now,
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "user.supervisor_card_set",
      entityType: "user",
      entityId: loaded.user.id,
      after: { replaced: loaded.user.cardHash !== null },
    });
    return row;
  });
  return toDto({ ...loaded, user });
}

/** AUTH-17: a lost card stops approving at once (tills drop it with their next pull). */
export async function removeSupervisorCard(context: AuthedContext, id: string): Promise<UserDto> {
  const loaded = await loadManageable(context, id);
  await assertCredentialsManageable(context, loaded);
  if (loaded.user.cardHash === null) return toDto(loaded);
  const user = await db.transaction(async (tx) => {
    const now = new Date();
    const row = await usersRepository.updateUser(tx, loaded.user.id, {
      cardHash: null,
      cardIndex: null,
      cardSetAt: null,
      updatedAt: now,
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "user.supervisor_card_removed",
      entityType: "user",
      entityId: loaded.user.id,
    });
    return row;
  });
  return toDto({ ...loaded, user });
}

export async function listSessions(context: AuthedContext, id: string): Promise<SessionDto[]> {
  const loaded = await loadVisible(context, id);
  const rows = await liveSessionsOf(loaded.user.id);
  return rows.map((row) => ({
    id: row.id,
    client: row.client,
    ip: row.ip,
    userAgent: row.userAgent,
    createdAt: row.createdAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    current: row.id === context.actor.sessionId,
  }));
}

export async function revokeSessions(
  context: AuthedContext,
  id: string,
): Promise<{ ended: number }> {
  assertNotSelf(context.actor, id, "Use “Sign out everywhere” on your account page");
  const loaded = await loadManageable(context, id);
  const ended = await db.transaction(async (tx) => {
    const count = await endSessionsOfUser(tx, loaded.user.id, "revoked_by_admin");
    await audit.record(tx, context, {
      action: "user.sessions_revoked",
      entityType: "user",
      entityId: loaded.user.id,
      after: { ended: count },
    });
    return count;
  });
  return { ended };
}
