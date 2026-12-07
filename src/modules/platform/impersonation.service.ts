/**
 * OPS-08 (task 7.16, D-184): "view as user" for support. A user with `platform.impersonate` views
 * the system as another active staff user for 5–60 minutes, giving a reason. The support user's
 * own session carries it: every request then acts with the viewed user's rights and branches,
 * read-only — any change is refused (`IMPERSONATION_READ_ONLY`) except stopping and signing out.
 * Nobody may view as an owner unless they are one, nor as a user holding rights they lack.
 * Start and stop are audited under the support user; the viewed user is told.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  type ImpersonationDto,
  type ImpersonationEndReason,
  type impersonationListQuerySchema,
  type startImpersonationBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db } from "../../db/client";
import { conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import {
  type Actor,
  type AuthedContext,
  type RequestContext,
  systemContext,
} from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { notify } from "../notifications/notify";
import { loadAccess } from "../users/access.service";
import * as repository from "./impersonation.repository";

const MINUTE_MS = 60_000;

const isLive = (row: repository.ImpersonationRow, now: Date) =>
  row.endedAt === null && row.endsAt > now;

function dto(row: Record<string, unknown>): ImpersonationDto {
  const endedAt = row.ended_at === null ? null : new Date(String(row.ended_at));
  const endsAt = new Date(String(row.ends_at));
  return {
    id: String(row.id),
    impersonator: { id: String(row.impersonator_id), name: String(row.impersonator_name) },
    target: { id: String(row.target_user_id), name: String(row.target_name) },
    reason: String(row.reason),
    startedAt: new Date(String(row.started_at)).toISOString(),
    endsAt: endsAt.toISOString(),
    endedAt: endedAt?.toISOString() ?? null,
    endReason: row.end_reason === null ? null : (String(row.end_reason) as ImpersonationEndReason),
    active: endedAt === null && endsAt.getTime() > Date.now(),
  };
}

export async function get(id: string): Promise<ImpersonationDto> {
  const row = await repository.findDetailed(db, id);
  if (!row) throw notFound("View-as-user session");
  return dto(row);
}

export async function list(
  query: z.output<typeof impersonationListQuerySchema>,
): Promise<{ rows: ImpersonationDto[]; total: number }> {
  const { rows, total } = await repository.list(
    db,
    {
      impersonatorId: query.impersonatorId,
      targetUserId: query.targetUserId,
      active: query.active,
    },
    { direction: query.sort.direction, ...pageWindow(query) },
  );
  return { rows: rows.map(dto), total };
}

/** The caller's own history as the viewed user: who looked, when and why (any signed-in user). */
export async function mine(
  context: AuthedContext,
  query: z.output<typeof impersonationListQuerySchema>,
): Promise<{ rows: ImpersonationDto[]; total: number }> {
  return list({ ...query, impersonatorId: undefined, targetUserId: context.actor.id });
}

export async function start(
  context: AuthedContext,
  body: z.output<typeof startImpersonationBodySchema>,
): Promise<ImpersonationDto> {
  const actor = context.actor;
  if (actor.apiKeyId) throw forbidden("An API key cannot view as a user");
  if (actor.impersonation || (await repository.sessionImpersonation(db, actor.sessionId))) {
    throw conflictError(CONFLICT_REASONS.INVALID_STATE, "Stop viewing as the other user first");
  }
  if (body.userId === actor.id) throw forbidden("You cannot view the system as yourself");
  const target = await repository.findUser(db, body.userId);
  if (!target) throw notFound("User");
  if (!target.isActive || target.type !== "staff") {
    throw forbidden("You can only view as an active staff user");
  }
  const access = await loadAccess(target);
  if (!actor.isOwner) {
    if (access.isOwner) throw forbidden("Only an owner may view the system as an owner");
    const beyond = [...access.permissions].filter(
      (permission) => !actor.permissions.has(permission),
    );
    if (beyond.length > 0) {
      throw forbidden("This user holds rights you do not have", { missing: beyond.sort() });
    }
  }
  const id = newId();
  const now = new Date();
  const endsAt = new Date(now.getTime() + body.minutes * MINUTE_MS);
  await db.transaction(async (tx) => {
    await repository.insertImpersonation(tx, {
      id,
      sessionId: actor.sessionId,
      impersonatorId: actor.id,
      targetUserId: target.id,
      reason: body.reason,
      startedAt: now,
      endsAt,
    });
    await repository.hookSession(tx, actor.sessionId, id);
    await audit.record(tx, context, {
      action: "impersonation.started",
      entityType: "impersonation",
      entityId: id,
      branchId: null,
      after: { targetUserId: target.id, targetName: target.name, endsAt, minutes: body.minutes },
      reason: body.reason,
    });
    await notify(tx, {
      audience: { userId: target.id },
      branchId: null,
      type: "impersonation.started",
      title: `${actor.name} is viewing the system as you (support)`,
      body: body.reason,
      link: "/account#security",
      data: { impersonationId: id },
    });
  });
  return get(id);
}

/** Ends the caller's live view-as-user (from inside it). */
export async function stop(
  context: AuthedContext,
  reason: "stopped" | "signed_out" = "stopped",
): Promise<ImpersonationDto> {
  const live = context.actor.impersonation;
  if (!live) throw conflictError(CONFLICT_REASONS.INVALID_STATE, "You are not viewing as anyone");
  await db.transaction(async (tx) => {
    if (await repository.endImpersonation(tx, live.id, reason, new Date())) {
      await audit.record(tx, context, {
        action: "impersonation.stopped",
        entityType: "impersonation",
        entityId: live.id,
        branchId: null,
        actor: { id: live.impersonatorId, roleKeys: [] },
        after: { reason },
      });
    }
  });
  return get(live.id);
}

/** Paths still open to writes while viewing as another user. */
const OPEN_WHILE_VIEWING = ["/api/v1/impersonation/stop", "/api/v1/auth/logout"] as const;
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function assertMayWrite(method: string, url: string): void {
  if (READ_METHODS.has(method)) return;
  const path = url.split("?")[0] ?? url;
  if (OPEN_WHILE_VIEWING.some((open) => path === open)) return;
  throw ruleError(
    BUSINESS_RULES.IMPERSONATION_READ_ONLY,
    "You are viewing the system as another user: nothing can be changed. Stop viewing first.",
  );
}

/**
 * The actor a session acts as while it views as someone (null = itself). An impersonation that
 * has run out, or whose user was deactivated, is ended here and the session acts as itself.
 */
export async function actorFor(
  impersonationId: string,
  impersonator: { id: string; name: string },
  sessionId: string,
  context: RequestContext | null = null,
  now: Date = new Date(),
): Promise<Actor | null> {
  const row = await repository.findImpersonation(db, impersonationId);
  const target = row && isLive(row, now) ? await repository.findUser(db, row.targetUserId) : null;
  if (!row || !target?.isActive) {
    await endExpired(impersonationId, impersonator.id, context, now);
    return null;
  }
  const access = await loadAccess(target);
  return {
    id: target.id,
    type: target.type,
    name: target.name,
    roleKeys: access.roles.map((role) => role.key),
    permissions: access.permissions,
    isOwner: access.isOwner,
    branchIds: access.branchIds,
    sessionId,
    impersonation: {
      id: row.id,
      impersonatorId: impersonator.id,
      impersonatorName: impersonator.name,
      endsAt: row.endsAt,
    },
  };
}

async function endExpired(
  id: string,
  impersonatorId: string,
  context: RequestContext | null,
  now: Date,
): Promise<void> {
  await db.transaction(async (tx) => {
    if (await repository.endImpersonation(tx, id, "expired", now)) {
      await audit.record(tx, context ?? systemContext(newId()), {
        action: "impersonation.stopped",
        entityType: "impersonation",
        entityId: id,
        branchId: null,
        actor: { id: impersonatorId, roleKeys: [] },
        after: { reason: "expired" },
      });
    }
  });
}

/** For `/auth/me`: the live view-as-user of a session, if any. */
export async function bannerOf(
  sessionId: string,
): Promise<{ id: string; by: { id: string; name: string }; endsAt: string } | null> {
  const id = await repository.sessionImpersonation(db, sessionId);
  const row = id ? await repository.findDetailed(db, id) : undefined;
  if (!row || row.ended_at !== null || new Date(String(row.ends_at)) <= new Date()) return null;
  return {
    id: String(row.id),
    by: { id: String(row.impersonator_id), name: String(row.impersonator_name) },
    endsAt: new Date(String(row.ends_at)).toISOString(),
  };
}
