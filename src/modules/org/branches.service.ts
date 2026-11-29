import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  type BranchDto,
  type OpeningHours,
} from "@supershop/shared";
import { db, type DbOrTx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import {
  AppError,
  conflictError,
  duplicateError,
  forbidden,
  notFound,
  ruleError,
} from "../../lib/errors";
import { changesOf } from "../../lib/objects";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as branchesRepository from "./branches.repository";
import type { BranchRow } from "./branches.repository";
import { createBranchSeries } from "./number-series.service";

export interface BranchRef {
  readonly id: string;
  readonly code: string;
  readonly name: string;
}

/** The given branches, all existing and active; used when assigning branches to people. */
export async function requireActiveBranches(
  ids: readonly string[],
  database: DbOrTx = db,
): Promise<BranchRef[]> {
  if (ids.length === 0) return [];
  const rows = await branchesRepository.findBranches(database, ids);
  if (rows.length !== new Set(ids).size) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "branchIds", message: "One of the branches does not exist" },
    ]);
  }
  const inactive = rows.find((row) => !row.isActive);
  if (inactive) {
    throw ruleError(BUSINESS_RULES.BRANCH_INACTIVE, `Branch ${inactive.code} is deactivated`, {
      field: "branchIds",
    });
  }
  return rows.map(({ id, code, name }) => ({ id, code, name }));
}

function toDto(row: BranchRow, terminalCount: number): BranchDto {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    address: row.address,
    phone: row.phone,
    email: row.email,
    openingHours: row.openingHours,
    isActive: row.isActive,
    terminalCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function withCounts(rows: readonly BranchRow[]): Promise<BranchDto[]> {
  const counts = await branchesRepository.terminalCounts(
    db,
    rows.map((row) => row.id),
  );
  return rows.map((row) => toDto(row, counts.get(row.id) ?? 0));
}

function canSee(context: AuthedContext, branchId: string): boolean {
  return context.actor.branchIds === "all" || context.actor.branchIds.has(branchId);
}

/** A branch the actor may see, or 404. */
export async function loadVisible(context: AuthedContext, id: string): Promise<BranchRow> {
  const row = await branchesRepository.findBranch(db, id);
  if (!row || !canSee(context, id)) throw notFound("Branch");
  return row;
}

function snapshot(row: BranchRow) {
  return {
    code: row.code,
    name: row.name,
    address: row.address,
    phone: row.phone,
    email: row.email,
    openingHours: row.openingHours,
    isActive: row.isActive,
  };
}

export async function list(
  context: AuthedContext,
  query: {
    status: "active" | "inactive" | "all";
    q?: string | undefined;
    page: number;
    pageSize: number;
    sort: { field: "code" | "name" | "createdAt"; direction: "asc" | "desc" };
  },
): Promise<{ rows: BranchDto[]; total: number }> {
  const { page, pageSize, sort, ...filters } = query;
  const result = await branchesRepository.listBranches(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: await withCounts(result.rows), total: result.total };
}

export async function get(context: AuthedContext, id: string): Promise<BranchDto> {
  const [dto] = await withCounts([await loadVisible(context, id)]);
  if (!dto) throw notFound("Branch");
  return dto;
}

/** Creates a branch (ORG-02) with its document number series. Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: {
    id: string;
    code: string;
    name: string;
    address: string | null;
    phone: string | null;
    email: string | null;
    openingHours: OpeningHours;
  },
): Promise<{ branch: BranchDto; created: boolean }> {
  const existing = await branchesRepository.findBranch(db, body.id);
  if (existing) {
    const same = existing.code === body.code && existing.name === body.name;
    if (!same)
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different branch already has this id");
    return { branch: await get(context, existing.id), created: false };
  }
  if (await branchesRepository.isCodeTaken(db, body.code)) {
    throw duplicateError("code", "Another branch already uses this code");
  }
  try {
    const row = await db.transaction(async (tx) => {
      const now = new Date();
      const branch = await branchesRepository.insertBranch(tx, {
        ...body,
        createdAt: now,
        updatedAt: now,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      await createBranchSeries(tx, branch.id);
      await audit.record(tx, context, {
        action: "branch.created",
        entityType: "branch",
        entityId: branch.id,
        branchId: branch.id,
        after: snapshot(branch),
      });
      return branch;
    });
    return { branch: toDto(row, 0), created: true };
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "branches_code_uq")) {
      throw duplicateError("code", "Another branch already uses this code");
    }
    throw error;
  }
}

export async function update(
  context: AuthedContext,
  id: string,
  body: {
    name?: string | undefined;
    address?: string | null | undefined;
    phone?: string | null | undefined;
    email?: string | null | undefined;
    openingHours?: OpeningHours | undefined;
    ifUnmodifiedSince?: string | undefined;
  },
): Promise<BranchDto> {
  const current = await loadVisible(context, id);
  if (body.ifUnmodifiedSince && current.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)) {
    throw conflictError(
      CONFLICT_REASONS.STALE,
      "Someone else changed this branch. Reload and try again.",
    );
  }
  const changes = changesOf(body);
  const row = await db.transaction(async (tx) => {
    const updated = await branchesRepository.updateBranch(tx, id, {
      ...changes,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "branch.updated",
      entityType: "branch",
      entityId: id,
      branchId: id,
      before: snapshot(current),
      after: snapshot(updated),
    });
    return updated;
  });
  const [dto] = await withCounts([row]);
  if (!dto) throw notFound("Branch");
  return dto;
}

/**
 * Deactivates a branch: nobody can act in it any more (requireBranch answers BRANCH_INACTIVE),
 * but its documents and history stay. The last active branch cannot be deactivated.
 */
export async function setActive(
  context: AuthedContext,
  id: string,
  isActive: boolean,
  reason: string | null,
): Promise<BranchDto> {
  const current = await loadVisible(context, id);
  if (current.isActive === isActive) return get(context, id);
  if (!isActive && (await branchesRepository.countOtherActiveBranches(db, id)) === 0) {
    throw ruleError(BUSINESS_RULES.LAST_BRANCH, "The last active branch cannot be deactivated");
  }
  if (!isActive && context.actor.branchIds !== "all" && !context.actor.branchIds.has(id)) {
    throw forbidden("You do not have access to this branch");
  }
  await db.transaction(async (tx) => {
    await branchesRepository.updateBranch(tx, id, {
      isActive,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: isActive ? "branch.activated" : "branch.deactivated",
      entityType: "branch",
      entityId: id,
      branchId: id,
      before: { isActive: current.isActive },
      after: { isActive },
      reason,
    });
  });
  return get(context, id);
}
