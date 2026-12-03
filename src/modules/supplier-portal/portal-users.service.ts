/**
 * AUTH-12 (D-147): a supplier's main portal user (`supplier_portal.users`) adds and manages the
 * supplier's own sub-users — sales reps and accountants — each with one of the supplier roles.
 * Every account is the supplier's: the supplier comes from the session, never the request. Each
 * needs a mobile number, as sign-in sends a code to it (AUTH-13).
 */
import {
  CONFLICT_REASONS,
  maskPhone,
  type PortalUserDto,
  type PortalUserRole,
  type createPortalUserBodySchema,
  type updatePortalUserBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db } from "../../db/client";
import { AppError, conflictError, forbidden, notFound } from "../../lib/errors";
import { generatePassword, hashSecret } from "../../lib/password";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertPasswordFitsAccount } from "../auth/password-policy";
import { endSessionsOfUser } from "../auth/session.service";
import * as usersRepository from "../users/users.repository";
import * as repository from "./portal-users.repository";
import { supplierIdOf } from "./portal.service";

type Row = NonNullable<Awaited<ReturnType<typeof repository.userOfSupplier>>>;

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

function toDto(context: AuthedContext, row: Row): PortalUserDto {
  return {
    id: row.id,
    name: row.name,
    phone: row.phone && row.id !== context.actor.id ? maskPhone(row.phone) : row.phone,
    email: row.email,
    role: (row.roleKey as PortalUserRole | null) ?? null,
    isActive: row.isActive,
    lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function list(context: AuthedContext): Promise<PortalUserDto[]> {
  const supplierId = await supplierIdOf(context);
  return (await repository.usersOfSupplier(db, supplierId)).map((row) => toDto(context, row));
}

async function roleIdOf(role: PortalUserRole): Promise<string> {
  const id = await repository.supplierRoleId(db, role);
  if (!id) throw new AppError("INTERNAL", `the ${role} role is missing; run the seed`);
  return id;
}

/** Idempotent on `id`. A generated first password is shown once and must be changed. */
export async function create(
  context: AuthedContext,
  body: z.output<typeof createPortalUserBodySchema>,
): Promise<{ user: PortalUserDto; created: boolean }> {
  const supplierId = await supplierIdOf(context);
  const existing = await repository.userOfSupplier(db, supplierId, body.id);
  if (existing) {
    if (existing.phone !== body.phone) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different user already has this id");
    }
    return { user: toDto(context, existing), created: false };
  }
  if (await repository.phoneTaken(db, body.phone)) {
    throw invalid("phone", "Another portal user already has this number");
  }
  if (body.email && (await repository.emailTaken(db, body.email))) {
    throw invalid("email", "Another portal user already has this e-mail");
  }
  if (body.password) {
    assertPasswordFitsAccount(
      body.password,
      { name: body.name, phone: body.phone, username: null },
      "password",
    );
  }
  const roleId = await roleIdOf(body.role);
  const temporaryPassword = body.password ? undefined : generatePassword();
  const passwordHash = await hashSecret(body.password ?? temporaryPassword ?? "");
  await db.transaction(async (tx) => {
    const now = new Date();
    await usersRepository.insertUser(tx, {
      id: body.id,
      type: "supplier",
      supplierId,
      name: body.name,
      phone: body.phone,
      email: body.email,
      passwordHash,
      passwordChangedAt: now,
      mustChangePassword: true,
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
      createdAt: now,
      updatedAt: now,
    });
    await repository.setRole(tx, body.id, roleId, context.actor.id);
    await audit.record(tx, context, {
      action: "user.created",
      entityType: "user",
      entityId: body.id,
      after: {
        type: "supplier",
        supplierId,
        name: body.name,
        phone: maskPhone(body.phone),
        role: body.role,
        passwordGenerated: !body.password,
      },
    });
  });
  const row = await repository.userOfSupplier(db, supplierId, body.id);
  if (!row) throw notFound("User");
  return {
    user: { ...toDto(context, row), ...(temporaryPassword ? { temporaryPassword } : {}) },
    created: true,
  };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updatePortalUserBodySchema>,
): Promise<PortalUserDto> {
  const supplierId = await supplierIdOf(context);
  const current = await repository.userOfSupplier(db, supplierId, id);
  if (!current) throw notFound("User");
  if (id === context.actor.id && (body.role !== undefined || body.isActive !== undefined)) {
    throw forbidden("You cannot change your own role or switch yourself off");
  }
  const roleId = body.role && body.role !== current.roleKey ? await roleIdOf(body.role) : null;
  await db.transaction(async (tx) => {
    await usersRepository.updateUser(tx, id, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    if (roleId) {
      await repository.setRole(tx, id, roleId, context.actor.id);
      await endSessionsOfUser(tx, id, "roles_changed");
      await audit.record(tx, context, {
        action: "user.roles_changed",
        entityType: "user",
        entityId: id,
        before: { role: current.roleKey },
        after: { role: body.role },
      });
    }
    if (body.isActive === false && current.isActive) {
      await endSessionsOfUser(tx, id, "user_deactivated");
      await audit.record(tx, context, {
        action: "user.deactivated",
        entityType: "user",
        entityId: id,
        after: { by: "supplier admin" },
      });
    }
    if (body.isActive === true && !current.isActive) {
      await audit.record(tx, context, {
        action: "user.activated",
        entityType: "user",
        entityId: id,
      });
    }
    if (body.name !== undefined && body.name !== current.name) {
      await audit.record(tx, context, {
        action: "user.updated",
        entityType: "user",
        entityId: id,
        before: { name: current.name },
        after: { name: body.name },
      });
    }
  });
  const row = await repository.userOfSupplier(db, supplierId, id);
  if (!row) throw notFound("User");
  return toDto(context, row);
}
