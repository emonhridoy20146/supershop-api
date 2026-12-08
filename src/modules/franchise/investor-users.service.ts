/**
 * FRN-05 (D-222): investor-portal accounts, created and looked after by staff with
 * `investor.portal.manage`, as supplier-portal accounts are (AUTH-05). Each belongs to one
 * investor and holds the system `investor` role only. New and reset accounts must change their
 * password at the next sign-in; sign-in sends a code to the account's mobile.
 */
import {
  CONFLICT_REASONS,
  type CreateInvestorUserBody,
  type CreateInvestorUserResultDto,
  type PasswordResetResultDto,
  type InvestorUserDto,
  type UpdateInvestorUserBody,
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
import * as repository from "./investor-users.repository";
import type { InvestorUserRow } from "./investor-users.repository";
import { findInvestorRow } from "./investors.repository";

function toDto(row: InvestorUserRow): InvestorUserDto {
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

function snapshot(row: InvestorUserRow) {
  return {
    investorId: row.investorId,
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
      throw duplicateError("phone", "Another investor user already has this phone number");
    }
    if (constraint === "users_type_email_uq") {
      throw duplicateError("email", "Another investor user already has this e-mail address");
    }
  }
  throw error;
}

async function requireInvestor(investorId: string) {
  const investor = await findInvestorRow(db, investorId);
  if (!investor) throw notFound("Investor");
  return investor;
}

async function requireUser(investorId: string, userId: string): Promise<InvestorUserRow> {
  await requireInvestor(investorId);
  const row = await repository.findInvestorUser(db, investorId, userId);
  if (!row) throw notFound("Investor user");
  return row;
}

export async function list(investorId: string): Promise<InvestorUserDto[]> {
  await requireInvestor(investorId);
  return (await repository.listInvestorUsers(db, investorId)).map(toDto);
}

export async function create(
  context: AuthedContext,
  investorId: string,
  body: CreateInvestorUserBody,
): Promise<{ result: CreateInvestorUserResultDto; created: boolean }> {
  const investor = await requireInvestor(investorId);
  const id = body.id ?? newId();
  const existing = await usersRepository.findAnyUser(db, id);
  if (existing) {
    if (
      existing.type !== "investor" ||
      existing.investorId !== investorId ||
      existing.name !== body.name ||
      existing.phone !== body.phone ||
      existing.email !== body.email
    ) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different user already has this id");
    }
    return { result: { user: toDto(existing) }, created: false };
  }
  if (!investor.isActive) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "investorId", message: "Reactivate the investor first" },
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
  const roleId = await repository.investorRoleId(db);
  if (!roleId) throw new Error("The investor role is missing; run the seed");
  try {
    const user = await db.transaction(async (tx) => {
      const now = new Date();
      const created = await usersRepository.insertUser(tx, {
        id,
        type: "investor",
        investorId,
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
        action: "investor_user.created",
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
  investorId: string,
  userId: string,
  body: UpdateInvestorUserBody,
): Promise<InvestorUserDto> {
  const current = await requireUser(investorId, userId);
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
        action: "investor_user.updated",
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
  investorId: string,
  userId: string,
  active: boolean,
  reason: string | null,
): Promise<InvestorUserDto> {
  const current = await requireUser(investorId, userId);
  if (current.isActive === active) return toDto(current);
  const updated = await db.transaction(async (tx) => {
    const row = await usersRepository.updateUser(tx, userId, {
      isActive: active,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    const ended = active ? 0 : await endSessionsOfUser(tx, userId, "user_deactivated");
    await audit.record(tx, context, {
      action: active ? "investor_user.activated" : "investor_user.deactivated",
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
  investorId: string,
  userId: string,
  password: string | undefined,
): Promise<PasswordResetResultDto> {
  const current = await requireUser(investorId, userId);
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
      action: "investor_user.password_reset",
      entityType: "user",
      entityId: userId,
      branchId: null,
      after: { endedSessions: ended, passwordGenerated: !password },
    });
    return ended;
  });
  return { endedSessions, ...(temporaryPassword ? { temporaryPassword } : {}) };
}
