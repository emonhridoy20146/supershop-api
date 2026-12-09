import { BUSINESS_RULES, CONFLICT_REASONS, type TerminalDto } from "@supershop/shared";
import { db } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { conflictError, duplicateError, notFound, ruleError } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { endSessionsOfTerminal } from "../auth/session.service";
import { loadVisible as loadVisibleBranch } from "./branches.service";
import { createTerminalSeries } from "./number-series.service";
import * as terminalsRepository from "./terminals.repository";

type TerminalView = NonNullable<Awaited<ReturnType<typeof terminalsRepository.findTerminal>>>;

function toDto(view: TerminalView): TerminalDto {
  const { terminal } = view;
  return {
    id: terminal.id,
    branch: { id: terminal.branchId, code: view.branchCode, name: view.branchName },
    code: terminal.code,
    name: terminal.name,
    type: terminalsRepository.counterType(terminal.type),
    isActive: terminal.isActive,
    registered: terminal.deviceKeyHash !== null,
    registeredAt: terminal.registeredAt?.toISOString() ?? null,
    lastSeenAt: terminal.lastSeenAt?.toISOString() ?? null,
    lastSyncAt: terminal.lastSyncAt?.toISOString() ?? null,
    appVersion: terminal.appVersion,
    createdAt: terminal.createdAt.toISOString(),
    updatedAt: terminal.updatedAt.toISOString(),
  };
}

async function loadVisible(context: AuthedContext, id: string): Promise<TerminalView> {
  const view = await terminalsRepository.findTerminal(db, id);
  const scope = context.actor.branchIds;
  if (!view || (scope !== "all" && !scope.has(view.terminal.branchId))) throw notFound("Terminal");
  return view;
}

export async function list(
  context: AuthedContext,
  query: Omit<Parameters<typeof terminalsRepository.listTerminals>[1], "scope"> &
    Parameters<typeof terminalsRepository.listTerminals>[2],
): Promise<{ rows: TerminalDto[]; total: number }> {
  const { page, pageSize, sort, ...filters } = query;
  const result = await terminalsRepository.listTerminals(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: result.rows.map(toDto), total: result.total };
}

export async function get(context: AuthedContext, id: string): Promise<TerminalDto> {
  return toDto(await loadVisible(context, id));
}

/** Creates a counter (ORG-03) with its own gapless invoice series. Idempotent on `id`. */
/** WMS-01: a warehouse (DC) holds stock but has no tills. */
function assertNotWarehouse(branch: { type: string; code: string }): void {
  if (branch.type === "warehouse") {
    throw ruleError(
      BUSINESS_RULES.WAREHOUSE_NO_TILLS,
      `${branch.code} is a warehouse: it has no counters`,
    );
  }
}

export async function create(
  context: AuthedContext,
  body: { id: string; branchId: string; code: string; name: string; type: "web" | "desktop" },
): Promise<{ terminal: TerminalDto; created: boolean }> {
  const existing = await terminalsRepository.findTerminal(db, body.id);
  if (existing) {
    const same =
      existing.terminal.branchId === body.branchId &&
      existing.terminal.code === body.code &&
      existing.terminal.type === body.type;
    if (!same)
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different terminal already has this id");
    return { terminal: await get(context, body.id), created: false };
  }
  const branch = await loadVisibleBranch(context, body.branchId);
  if (!branch.isActive)
    throw ruleError(BUSINESS_RULES.BRANCH_INACTIVE, "This branch is deactivated");
  assertNotWarehouse(branch);
  if (await terminalsRepository.isCodeTaken(db, body.branchId, body.code)) {
    throw duplicateError("code", "Another terminal of this branch already uses this code");
  }
  try {
    await db.transaction(async (tx) => {
      const now = new Date();
      const terminal = await terminalsRepository.insertTerminal(tx, {
        ...body,
        createdAt: now,
        updatedAt: now,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      await createTerminalSeries(tx, body.branchId, terminal.id, branch.invoicePrefix);
      await audit.record(tx, context, {
        action: "terminal.created",
        entityType: "terminal",
        entityId: terminal.id,
        branchId: body.branchId,
        after: { code: body.code, name: body.name, type: body.type },
      });
    });
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "terminals_branch_id_code_uq")) {
      throw duplicateError("code", "Another terminal of this branch already uses this code");
    }
    throw error;
  }
  return { terminal: await get(context, body.id), created: true };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: { name: string; ifUnmodifiedSince?: string | undefined },
): Promise<TerminalDto> {
  const view = await loadVisible(context, id);
  if (
    body.ifUnmodifiedSince &&
    view.terminal.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)
  ) {
    throw conflictError(
      CONFLICT_REASONS.STALE,
      "Someone else changed this terminal. Reload and try again.",
    );
  }
  await db.transaction(async (tx) => {
    await terminalsRepository.updateTerminal(tx, id, {
      name: body.name,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "terminal.updated",
      entityType: "terminal",
      entityId: id,
      branchId: view.terminal.branchId,
      before: { name: view.terminal.name },
      after: { name: body.name },
    });
  });
  return get(context, id);
}

/**
 * Deactivating a terminal ends the sessions bound to it at once; a desktop terminal's device key
 * stops working because the sync endpoints require an active terminal (docs/08-offline-sync.md §2).
 */
export async function setActive(
  context: AuthedContext,
  id: string,
  isActive: boolean,
  reason: string | null,
  options: { readonly force?: boolean } = {},
): Promise<TerminalDto> {
  const view = await loadVisible(context, id);
  if (view.terminal.isActive === isActive) return toDto(view);
  // docs/08 §7: a counter still holding unsent documents is deactivated only after an export.
  const unsent = view.terminal.unsentCount ?? 0;
  if (!isActive && view.terminal.deviceKeyHash !== null && unsent > 0 && !options.force) {
    throw ruleError(
      BUSINESS_RULES.TERMINAL_HAS_UNSENT,
      `Counter ${view.terminal.code} still has ${unsent} unsent documents. Export them on the counter first.`,
      { unsentCount: unsent },
    );
  }
  if (isActive) assertNotWarehouse(await loadVisibleBranch(context, view.terminal.branchId));
  await db.transaction(async (tx) => {
    await terminalsRepository.updateTerminal(tx, id, {
      isActive,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    const ended = isActive ? 0 : await endSessionsOfTerminal(tx, id);
    await audit.record(tx, context, {
      action: isActive ? "terminal.activated" : "terminal.deactivated",
      entityType: "terminal",
      entityId: id,
      branchId: view.terminal.branchId,
      before: { isActive: view.terminal.isActive },
      after: { isActive, endedSessions: ended, ...(options.force ? { forced: true, unsent } : {}) },
      reason,
    });
  });
  return get(context, id);
}
