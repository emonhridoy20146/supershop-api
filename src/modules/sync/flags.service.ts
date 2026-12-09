/**
 * The back office's side of desktop sync (task 9.1/9.10, docs/08 §5–7, D-252): every desktop
 * counter's sync state, and the queue of review flags offline documents raised. Resolving the
 * last open flag of an offline sale also clears the sale's review (POS-28).
 */
import {
  CONFLICT_REASONS,
  SYNC_UNSENT_BLOCK_DAYS,
  SYNC_UNSENT_WARN_HOURS,
  type SyncFlagDto,
  type TerminalSyncDto,
} from "@supershop/shared";
import { db } from "../../db/client";
import { AppError, conflictError, notFound } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as sales from "../sales/sales.service";
import * as syncRepository from "./sync.repository";

const HOUR_MS = 3_600_000;
/** A counter whose clock is off by more than this is shown as a warning. */
const CLOCK_WARN_MS = 5 * 60_000;

function toFlagDto(view: syncRepository.FlagView): SyncFlagDto {
  const { flag } = view;
  return {
    id: flag.id,
    kind: flag.kind,
    status: flag.status,
    branch: { id: flag.branchId, code: view.branchCode, name: view.branchName },
    terminal: { id: flag.terminalId, code: view.terminalCode, name: view.terminalName },
    docType: flag.documentType,
    docId: flag.documentId,
    docRef: flag.documentRef,
    cashier:
      flag.cashierId && view.cashierName ? { id: flag.cashierId, name: view.cashierName } : null,
    message: flag.message,
    details: flag.details,
    documentAt: flag.documentAt.toISOString(),
    createdAt: flag.createdAt.toISOString(),
    resolvedAt: flag.resolvedAt?.toISOString() ?? null,
    resolvedBy:
      flag.resolvedBy && view.resolverName
        ? { id: flag.resolvedBy, name: view.resolverName }
        : null,
    resolution: flag.resolution,
  };
}

export async function listFlags(
  context: AuthedContext,
  query: {
    page: number;
    pageSize: number;
    sort: { field: string; direction: "asc" | "desc" };
    status: "open" | "resolved" | "all";
    kind?: syncRepository.FlagRow["kind"] | undefined;
    branchId?: string | undefined;
    terminalId?: string | undefined;
    docType?: syncRepository.FlagRow["documentType"] | undefined;
    from?: string | undefined;
    to?: string | undefined;
  },
): Promise<{ rows: SyncFlagDto[]; total: number }> {
  const result = await syncRepository.listFlags(
    db,
    {
      scope: context.actor.branchIds,
      status: query.status,
      kind: query.kind,
      branchId: query.branchId,
      terminalId: query.terminalId,
      docType: query.docType,
      from: query.from,
      to: query.to,
    },
    { page: query.page, pageSize: query.pageSize, direction: query.sort.direction },
  );
  return { rows: result.rows.map(toFlagDto), total: result.total };
}

async function visibleFlag(context: AuthedContext, id: string): Promise<syncRepository.FlagView> {
  const view = await syncRepository.findFlag(db, id);
  const scope = context.actor.branchIds;
  if (!view || (scope !== "all" && !scope.has(view.flag.branchId))) throw notFound("Sync flag");
  return view;
}

export async function getFlag(context: AuthedContext, id: string): Promise<SyncFlagDto> {
  return toFlagDto(await visibleFlag(context, id));
}

export async function resolveFlag(
  context: AuthedContext,
  id: string,
  note: string,
  now: Date = new Date(),
): Promise<SyncFlagDto> {
  const view = await visibleFlag(context, id);
  if (view.flag.status !== "open") {
    throw conflictError(CONFLICT_REASONS.STALE, "This flag is already resolved");
  }
  const remaining = await db.transaction(async (tx) => {
    const flag = await syncRepository.lockFlag(tx, id);
    if (!flag || flag.status !== "open") {
      throw conflictError(CONFLICT_REASONS.STALE, "This flag is already resolved");
    }
    await syncRepository.resolveFlag(tx, id, {
      resolvedAt: now,
      resolvedBy: context.actor.id,
      resolution: note,
    });
    await audit.record(tx, context, {
      action: "sync.flag_resolved",
      entityType: "sync_flag",
      entityId: id,
      branchId: flag.branchId,
      before: { status: "open", kind: flag.kind, documentId: flag.documentId },
      after: { status: "resolved" },
      reason: note,
    });
    return syncRepository.openFlagsOfDocument(tx, flag.documentId);
  });
  // POS-28: the sale's review clears with its last flag.
  if (remaining === 0 && view.flag.documentType === "sale") {
    try {
      await sales.review(context, view.flag.documentId, note);
    } catch (error) {
      const stale =
        error instanceof AppError &&
        (error.details as { reason?: string } | undefined)?.reason === CONFLICT_REASONS.STALE;
      if (!stale) throw error;
    }
  }
  return getFlag(context, id);
}

export async function resolveFlags(
  context: AuthedContext,
  ids: readonly string[],
  note: string,
): Promise<SyncFlagDto[]> {
  const done: SyncFlagDto[] = [];
  for (const id of ids) {
    const view = await visibleFlag(context, id);
    done.push(view.flag.status === "open" ? await resolveFlag(context, id, note) : toFlagDto(view));
  }
  return done;
}

/** Every desktop counter the user can see, with its sync health (docs/08 §7). */
export async function terminals(
  context: AuthedContext,
  query: { branchId?: string | undefined },
  now: Date = new Date(),
): Promise<TerminalSyncDto[]> {
  const rows = await syncRepository.desktopTerminals(db, {
    scope: context.actor.branchIds,
    branchId: query.branchId,
  });
  const ids = rows.map((row) => row.terminal.id);
  const pending = await syncRepository.pendingCodes(db, ids, now);
  const flags = await syncRepository.openFlagCounts(db, ids);
  return rows.map(({ terminal, branchCode, branchName }) => {
    const registered = terminal.deviceKeyHash !== null;
    const unsentAge =
      terminal.oldestUnsentAt && (terminal.unsentCount ?? 0) > 0
        ? now.getTime() - terminal.oldestUnsentAt.getTime()
        : 0;
    const health: TerminalSyncDto["health"] = !registered
      ? "unregistered"
      : (terminal.rejectedCount ?? 0) > 0 || unsentAge > SYNC_UNSENT_BLOCK_DAYS * 24 * HOUR_MS
        ? "alert"
        : unsentAge > SYNC_UNSENT_WARN_HOURS * HOUR_MS ||
            Math.abs(terminal.clockOffsetMs ?? 0) > CLOCK_WARN_MS ||
            (flags.get(terminal.id) ?? 0) > 0
          ? "warn"
          : "ok";
    return {
      terminalId: terminal.id,
      code: terminal.code,
      name: terminal.name,
      branch: { id: terminal.branchId, code: branchCode, name: branchName },
      isActive: terminal.isActive,
      registered,
      deviceName: terminal.deviceName,
      registeredAt: terminal.registeredAt?.toISOString() ?? null,
      lastSeenAt: terminal.lastSeenAt?.toISOString() ?? null,
      lastSyncAt: terminal.lastSyncAt?.toISOString() ?? null,
      lastPushAt: terminal.lastPushAt?.toISOString() ?? null,
      appVersion: terminal.appVersion,
      unsentCount: terminal.unsentCount,
      oldestUnsentAt: terminal.oldestUnsentAt?.toISOString() ?? null,
      rejectedCount: terminal.rejectedCount,
      clockOffsetMs: terminal.clockOffsetMs,
      pendingCodeExpiresAt: pending.get(terminal.id)?.toISOString() ?? null,
      openFlags: flags.get(terminal.id) ?? 0,
      health,
    };
  });
}
