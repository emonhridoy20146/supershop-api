/**
 * Manager approvals by PIN (PRC-06, CRD-04, POS-10, docs/06 §3). The API checks the approver's
 * PIN and permission — never the client — and records the approval; the action it was given
 * for uses it once, within `OVERRIDE_TTL_MINUTES`, through `consume()`. Wrong PINs are limited
 * per approver and audited.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  OVERRIDE_PERMISSIONS,
  OVERRIDE_TTL_MINUTES,
  type OverrideDto,
  type OverrideType,
  type Permission,
} from "@supershop/shared";
import { db, type Tx } from "../../db/client";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { verifySecret } from "../../lib/password";
import { blindIndex } from "../../lib/secret-box";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { resolveBranchId } from "../inventory/scope";
import { loadAccess } from "../users/access.service";
import * as usersRepository from "../users/users.repository";
import { SUPERVISOR_CARD_PURPOSE } from "../users/users.service";
import { recordSelfApproval, selfApprovalBasis } from "../workflow/self-approval";
import * as overridesRepository from "./overrides.repository";
import type { OverrideRow } from "./overrides.repository";

function mayApprove(
  access: Awaited<ReturnType<typeof loadAccess>>,
  type: OverrideType,
  branchId: string,
): boolean {
  const permission = OVERRIDE_PERMISSIONS[type] as Permission;
  return (
    access.permissions.has(permission) &&
    (access.branchIds === "all" || access.branchIds.has(branchId))
  );
}

/** The people who can approve this kind of action at the acting branch (the counter's list). */
export async function approvers(
  context: AuthedContext,
  type: OverrideType,
): Promise<{ id: string; name: string }[]> {
  const branchId = resolveBranchId(context);
  const result: { id: string; name: string }[] = [];
  for (const user of await overridesRepository.staffWithPin(db)) {
    if (mayApprove(await loadAccess(user), type, branchId)) {
      result.push({ id: user.id, name: user.name });
    }
  }
  return result;
}

async function toDto(id: string): Promise<OverrideDto> {
  const row = await overridesRepository.findOverride(db, id);
  if (!row) throw notFound("Approval");
  const { override } = row;
  return {
    id: override.id,
    type: override.type,
    method: override.method,
    requestedBy: { id: override.requestedBy, name: row.requesterName },
    approvedBy: { id: override.approvedBy, name: row.approverName },
    reason: override.reason,
    details: override.details,
    expiresAt: override.expiresAt.toISOString(),
    usedAt: override.usedAt?.toISOString() ?? null,
    ref:
      override.refType !== null && override.refId !== null
        ? { type: override.refType, id: override.refId }
        : null,
    createdAt: override.createdAt.toISOString(),
  };
}

export async function create(
  context: AuthedContext,
  body: {
    readonly id: string;
    readonly type: OverrideType;
    readonly approverId?: string | undefined;
    readonly pin?: string | undefined;
    /** AUTH-17: a supervisor card swiped instead of choosing the approver and typing the PIN. */
    readonly cardCode?: string | undefined;
    readonly reason: string;
    readonly details: Record<string, unknown>;
  },
): Promise<{ override: OverrideDto; created: boolean }> {
  const branchId = resolveBranchId(context);
  const existing = await overridesRepository.findOverride(db, body.id);
  if (existing) {
    if (
      existing.override.requestedBy !== context.actor.id ||
      existing.override.type !== body.type
    ) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different approval has this id");
    }
    return { override: await toDto(body.id), created: false };
  }
  const method = body.cardCode !== undefined ? ("card" as const) : ("pin" as const);
  const approverId =
    body.cardCode !== undefined
      ? ((
          await usersRepository.findByCardIndex(
            db,
            blindIndex(SUPERVISOR_CARD_PURPOSE, body.cardCode),
          )
        )?.id ?? null)
      : (body.approverId ?? null);
  const approver = approverId ? await overridesRepository.findApprover(db, approverId) : undefined;
  const access =
    approver && approver.type === "staff" && approver.isActive ? await loadAccess(approver) : null;
  const pinOk =
    method === "card"
      ? access !== null
      : approver?.pinHash != null &&
        access !== null &&
        (await verifySecret(approver.pinHash, body.pin ?? ""));
  if (!approver || !access || !pinOk || !mayApprove(access, body.type, branchId)) {
    await db.transaction((tx) =>
      audit.record(tx, context, {
        action: "override.refused",
        entityType: "override",
        entityId: body.id,
        branchId,
        // Never the PIN or the card (docs/06 §8): who was asked, for what, and why it failed.
        after: {
          type: body.type,
          method,
          approverId,
          failure:
            method === "card" && !approverId
              ? "unknown_card"
              : !approver || !access
                ? "unknown_approver"
                : !pinOk
                  ? "wrong_pin"
                  : "not_allowed",
        },
      }),
    );
    throw ruleError(
      BUSINESS_RULES.OVERRIDE_REFUSED,
      method === "card" && !approver
        ? "This card is not enrolled"
        : !pinOk
          ? "Wrong PIN"
          : "This person cannot approve this here",
    );
  }
  await db.transaction(async (tx) => {
    const now = new Date();
    await overridesRepository.insertOverride(tx, {
      id: body.id,
      branchId,
      terminalId: context.terminalId,
      type: body.type,
      requestedBy: context.actor.id,
      approvedBy: approver.id,
      reason: body.reason,
      details: body.details,
      method,
      expiresAt: new Date(now.getTime() + OVERRIDE_TTL_MINUTES * 60_000),
      createdAt: now,
    });
    await audit.record(tx, context, {
      action: "override.approved",
      entityType: "override",
      entityId: body.id,
      branchId,
      after: { type: body.type, approvedBy: approver.id, method, details: body.details },
      reason: body.reason,
    });
    // D-273: a cashier who holds the permission approving their own sale is recorded as such.
    if (approver.id === context.actor.id) {
      await recordSelfApproval(tx, context, {
        basis: (await selfApprovalBasis(context.actor, tx)) ?? "own_permission",
        rule: BUSINESS_RULES.OVERRIDE_REFUSED,
        entityType: "override",
        entityId: body.id,
        branchId,
        extra: { type: body.type, method },
      });
    }
  });
  return { override: await toDto(body.id), created: true };
}

/**
 * docs/08 (D-252, AUTH-17): an approval a manager gave at an offline desktop counter, with the
 * PIN or supervisor card checked there against the pulled verifier. The server cannot check the
 * secret again, so it records the approval as given offline and flags it for review; one the
 * approver may not give here is still recorded (the sale has happened) and flagged.
 */
export async function recordOffline(
  context: AuthedContext,
  body: {
    readonly id: string;
    readonly type: OverrideType;
    readonly approverId: string;
    readonly method: "pin" | "card";
    readonly reason: string;
    readonly details: Record<string, unknown>;
  },
  at: Date,
): Promise<{ override: OverrideDto; allowed: boolean }> {
  const branchId = resolveBranchId(context);
  const existing = await overridesRepository.findOverride(db, body.id);
  if (existing) {
    if (
      existing.override.requestedBy !== context.actor.id ||
      existing.override.type !== body.type ||
      existing.override.approvedBy !== body.approverId
    ) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different approval has this id");
    }
    return { override: await toDto(body.id), allowed: true };
  }
  const approver = await overridesRepository.findApprover(db, body.approverId);
  if (!approver || approver.type !== "staff") {
    throw ruleError(BUSINESS_RULES.OVERRIDE_REFUSED, "The approver is not a staff member");
  }
  const access = approver.isActive ? await loadAccess(approver) : null;
  const allowed = access !== null && mayApprove(access, body.type, branchId);
  await db.transaction(async (tx) => {
    await overridesRepository.insertOverride(tx, {
      id: body.id,
      branchId,
      terminalId: context.terminalId,
      type: body.type,
      requestedBy: context.actor.id,
      approvedBy: approver.id,
      reason: body.reason,
      details: body.details,
      expiresAt: new Date(at.getTime() + OVERRIDE_TTL_MINUTES * 60_000),
      createdAt: at,
      method: body.method,
      offline: true,
    });
    await audit.record(tx, context, {
      action: "override.approved_offline",
      entityType: "override",
      entityId: body.id,
      branchId,
      after: {
        type: body.type,
        approvedBy: approver.id,
        method: body.method,
        allowed,
        details: body.details,
      },
      reason: body.reason,
    });
    if (approver.id === context.actor.id) {
      await recordSelfApproval(tx, context, {
        basis: (await selfApprovalBasis(context.actor, tx)) ?? "own_permission",
        rule: BUSINESS_RULES.OVERRIDE_REFUSED,
        entityType: "override",
        entityId: body.id,
        branchId,
        extra: { type: body.type, method: body.method, offline: true },
      });
    }
  });
  return { override: await toDto(body.id), allowed };
}

export function get(_context: AuthedContext, id: string): Promise<OverrideDto> {
  return toDto(id);
}

/**
 * Uses an approval for the action it was given for: same kind (one of `types`), same branch,
 * not used, not lapsed. Marks it used by `ref` in the caller's transaction.
 */
export async function consume(
  tx: Tx,
  input: {
    readonly id: string;
    readonly types: readonly OverrideType[];
    readonly branchId: string;
    readonly refType: string;
    readonly refId: string;
    readonly at?: Date;
  },
): Promise<OverrideRow> {
  const row = await overridesRepository.lockOverride(tx, input.id);
  const at = input.at ?? new Date();
  const invalid = (why: string) =>
    ruleError(BUSINESS_RULES.OVERRIDE_INVALID, `The approval cannot be used: ${why}`, {
      overrideId: input.id,
    });
  if (!row) throw invalid("it does not exist");
  if (!input.types.includes(row.type)) throw invalid("it was given for something else");
  if (row.branchId !== input.branchId) throw invalid("it was given at another branch");
  if (row.usedAt !== null) {
    if (row.refType === input.refType && row.refId === input.refId) return row;
    throw invalid("it has been used already");
  }
  if (row.expiresAt <= at) throw invalid("it has lapsed; ask again");
  await overridesRepository.markUsed(tx, input.id, {
    usedAt: at,
    refType: input.refType,
    refId: input.refId,
  });
  return { ...row, usedAt: at, refType: input.refType, refId: input.refId };
}
