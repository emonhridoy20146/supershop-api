/**
 * AUTH-05: supplier-portal accounts, created and looked after by staff with
 * `supplier.portal.manage`. Each belongs to one supplier and holds the system `supplier` role
 * only. New and reset accounts must change their password at the next sign-in.
 */
import {
  CONFLICT_REASONS,
  type CreateSupplierUserBody,
  type CreateSupplierUserResultDto,
  type PasswordResetResultDto,
  type SupplierUserDto,
  type UpdateSupplierUserBody,
} from "@supershop/shared";
import { db } from "../../db/client";
import { isPgError, PG_ERROR, pgError } from "../../db/errors";
import { AppError, conflictError, duplicateError, notFound } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { changesOf } from "../../lib/objects";
import { generatePassword, hashSecret } from "../../lib/password";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertPasswordFitsAccount } from "../auth/password-policy";
import { endSessionsOfUser } from "../auth/session.service";
import * as usersRepository from "../users/users.repository";
import * as repository from "./supplier-users.repository";
import type { SupplierUserRow } from "./supplier-users.repository";
import { findSupplier } from "./suppliers.repository";

function toDto(row: SupplierUserRow): SupplierUserDto {
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    email: row.email,
    isActive: row.isActive,
    mustChangePassword: row.mustChangePassword,
    lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function snapshot(row: SupplierUserRow) {
  return {
    supplierId: row.supplierId,
    name: row.name,
    phone: row.phone,
    email: row.email,
    isActive: row.isActive,
  };
}

function duplicate(error: unknown): never {
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION)) {
    const constraint = pgError(error)?.constraint ?? "";
    if (constraint === "users_type_phone_uq") {
      throw duplicateError("phone", "Another supplier user already has this phone number");
    }
    if (constraint === "users_type_email_uq") {
      throw duplicateError("email", "Another supplier user already has this e-mail address");
    }
  }
  throw error;
}

async function requireSupplier(supplierId: string) {
  const supplier = await findSupplier(db, supplierId);
  if (!supplier) throw notFound("Supplier");
  return supplier;
}

async function requireUser(supplierId: string, userId: string): Promise<SupplierUserRow> {
  await requireSupplier(supplierId);
  const row = await repository.findSupplierUser(db, supplierId, userId);
  if (!row) throw notFound("Supplier user");
  return row;
}

export async function list(supplierId: string): Promise<SupplierUserDto[]> {
  await requireSupplier(supplierId);
  return (await repository.listSupplierUsers(db, supplierId)).map(toDto);
}

export async function create(
  context: AuthedContext,
  supplierId: string,
  body: CreateSupplierUserBody,
): Promise<{ result: CreateSupplierUserResultDto; created: boolean }> {
  const supplier = await requireSupplier(supplierId);
  const id = body.id ?? newId();
  const existing = await usersRepository.findAnyUser(db, id);
  if (existing) {
    if (
      existing.type !== "supplier" ||
      existing.supplierId !== supplierId ||
      existing.name !== body.name ||
      existing.phone !== body.phone ||
      existing.email !== body.email
    ) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different user already has this id");
    }
    return { result: { user: toDto(existing) }, created: false };
  }
  if (!supplier.isActive) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "supplierId", message: "Reactivate the supplier first" },
    ]);
  }
  // AUTH-13: portal sign-in sends a code to the user's mobile, so every account needs one.
  if (!body.phone) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "phone", message: "A mobile number is needed: sign-in sends a code to it" },
    ]);
  }
  const account = { name: body.name, username: null, phone: body.phone };
  if (body.password) assertPasswordFitsAccount(body.password, account, "password");
  const temporaryPassword = body.password ? undefined : generatePassword();
  const passwordHash = await hashSecret(body.password ?? temporaryPassword ?? "");
  const roleId = await repository.supplierRoleId(db);
  if (!roleId) throw new Error("The supplier role is missing; run the seed");
  try {
    const user = await db.transaction(async (tx) => {
      const now = new Date();
      const created = await usersRepository.insertUser(tx, {
        id,
        type: "supplier",
        supplierId,
        name: body.name,
        phone: body.phone,
        email: body.email,
        passwordHash,
        passwordChangedAt: now,
        mustChangePassword: true,
        createdAt: now,
        updatedAt: now,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      await usersRepository.replaceRoles(tx, created.id, [roleId], context.actor.id);
      await audit.record(tx, context, {
        action: "supplier_user.created",
        entityType: "user",
        entityId: created.id,
        branchId: null,
        after: { ...snapshot(created), passwordGenerated: !body.password },
      });
      return created;
    });
    return {
      result: { user: toDto(user), ...(temporaryPassword ? { temporaryPassword } : {}) },
      created: true,
    };
  } catch (error) {
    return duplicate(error);
  }
}

export async function update(
  context: AuthedContext,
  supplierId: string,
  userId: string,
  body: UpdateSupplierUserBody,
): Promise<SupplierUserDto> {
  const current = await requireUser(supplierId, userId);
  if (body.ifUnmodifiedSince && current.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)) {
    throw conflictError(
      CONFLICT_REASONS.STALE,
      "Someone else changed this user. Reload and try again.",
    );
  }
  const changes = changesOf(body);
  const phone = changes.phone === undefined ? current.phone : changes.phone;
  const email = changes.email === undefined ? current.email : changes.email;
  if (phone === null && email === null) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "phone", message: "Give a phone number or an e-mail address" },
    ]);
  }
  const identifierChanged = phone !== current.phone || email !== current.email;
  try {
    const updated = await db.transaction(async (tx) => {
      const row = await usersRepository.updateUser(tx, userId, {
        ...changes,
        updatedAt: new Date(),
        updatedBy: context.actor.id,
      });
      // A new sign-in identifier ends the account's sessions (docs/06 §3).
      const ended = identifierChanged ? await endSessionsOfUser(tx, userId, "revoked_by_admin") : 0;
      await audit.record(tx, context, {
        action: "supplier_user.updated",
        entityType: "user",
        entityId: userId,
        branchId: null,
        before: snapshot(current),
        after: { ...snapshot(row), endedSessions: ended },
      });
      return row;
    });
    return toDto(updated);
  } catch (error) {
    return duplicate(error);
  }
}

export async function setActive(
  context: AuthedContext,
  supplierId: string,
  userId: string,
  active: boolean,
  reason: string | null,
): Promise<SupplierUserDto> {
  const current = await requireUser(supplierId, userId);
  if (current.isActive === active) return toDto(current);
  const updated = await db.transaction(async (tx) => {
    const row = await usersRepository.updateUser(tx, userId, {
      isActive: active,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    const ended = active ? 0 : await endSessionsOfUser(tx, userId, "user_deactivated");
    await audit.record(tx, context, {
      action: active ? "supplier_user.activated" : "supplier_user.deactivated",
      entityType: "user",
      entityId: userId,
      branchId: null,
      before: { isActive: current.isActive },
      after: { isActive: active, endedSessions: ended },
      reason,
    });
    return row;
  });
  return toDto(updated);
}

export async function resetPassword(
  context: AuthedContext,
  supplierId: string,
  userId: string,
  password: string | undefined,
): Promise<PasswordResetResultDto> {
  const current = await requireUser(supplierId, userId);
  if (password) {
    assertPasswordFitsAccount(password, { ...current, username: null }, "password");
  }
  const temporaryPassword = password ? undefined : generatePassword();
  const passwordHash = await hashSecret(password ?? temporaryPassword ?? "");
  const endedSessions = await db.transaction(async (tx) => {
    const now = new Date();
    await usersRepository.updateUser(tx, userId, {
      passwordHash,
      passwordChangedAt: now,
      mustChangePassword: true,
      failedLogins: 0,
      lockedUntil: null,
      updatedAt: now,
      updatedBy: context.actor.id,
    });
    const ended = await endSessionsOfUser(tx, userId, "password_changed");
    await audit.record(tx, context, {
      action: "supplier_user.password_reset",
      entityType: "user",
      entityId: userId,
      branchId: null,
      after: { endedSessions: ended, passwordGenerated: !password },
    });
    return ended;
  });
  return { endedSessions, ...(temporaryPassword ? { temporaryPassword } : {}) };
}
