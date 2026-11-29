import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  MAX_REGION_DEPTH,
  type RegionDto,
  type RegionRefDto,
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
import * as regionsRepository from "./regions.repository";
import type { RegionRow } from "./regions.repository";

/**
 * Regions/areas (ORG-11): a tree of at most three levels that groups branches. Branch lists and
 * (later) price groups and reports take a region and include every region below it.
 */

type RegionMap = ReadonlyMap<string, RegionRow>;

async function regionMap(database: DbOrTx = db): Promise<Map<string, RegionRow>> {
  const rows = await regionsRepository.allRegions(database);
  return new Map(rows.map((row) => [row.id, row]));
}

function pathOf(map: RegionMap, row: RegionRow): string[] {
  const names: string[] = [];
  let current: RegionRow | undefined = row;
  for (let guard = 0; current && guard <= MAX_REGION_DEPTH; guard += 1) {
    names.unshift(current.name);
    current = current.parentId ? map.get(current.parentId) : undefined;
  }
  return names;
}

function childrenOf(map: RegionMap, id: string): RegionRow[] {
  return [...map.values()].filter((row) => row.parentId === id);
}

/** The region and every region below it. */
function subtreeOf(map: RegionMap, id: string): RegionRow[] {
  const result: RegionRow[] = [];
  const pending = [id];
  while (pending.length > 0) {
    const next = pending.pop();
    const row = next ? map.get(next) : undefined;
    if (!row) continue;
    result.push(row);
    pending.push(...childrenOf(map, row.id).map((child) => child.id));
  }
  return result;
}

/** Ids of a region and all regions below it (empty when the region does not exist). */
export async function regionSubtreeIds(id: string, database: DbOrTx = db): Promise<string[]> {
  return subtreeOf(await regionMap(database), id).map((row) => row.id);
}

/** `{ id, code, name }` of the given regions, for DTOs of other entities. */
export async function regionRefs(
  ids: readonly (string | null)[],
  database: DbOrTx = db,
): Promise<Map<string, RegionRefDto>> {
  const wanted = new Set(ids.filter((id): id is string => id !== null));
  const result = new Map<string, RegionRefDto>();
  if (wanted.size === 0) return result;
  for (const row of (await regionMap(database)).values()) {
    if (wanted.has(row.id)) result.set(row.id, { id: row.id, code: row.code, name: row.name });
  }
  return result;
}

/** An existing, active region a branch or sub-region may be placed in. */
export async function requireActiveRegion(
  id: string,
  field: string,
  database: DbOrTx = db,
): Promise<RegionRow> {
  const row = await regionsRepository.findRegion(database, id);
  if (!row) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: field, message: "This region does not exist" },
    ]);
  }
  if (!row.isActive) {
    throw ruleError(BUSINESS_RULES.REGION_INACTIVE, `Region ${row.code} is deactivated`, { field });
  }
  return row;
}

function assertCompanyWide(context: AuthedContext): void {
  if (context.actor.branchIds !== "all") {
    throw forbidden("Only users with access to every branch can change regions");
  }
}

function assertFresh(row: RegionRow, ifUnmodifiedSince: string | undefined): void {
  if (ifUnmodifiedSince && row.updatedAt.getTime() > Date.parse(ifUnmodifiedSince)) {
    throw conflictError(
      CONFLICT_REASONS.STALE,
      "Someone else changed this region. Reload and try again.",
    );
  }
}

async function branchCounts(
  context: AuthedContext,
  map: RegionMap,
  ids: readonly string[],
): Promise<Map<string, number>> {
  const assigned = await regionsRepository.branchRegions(db, context.actor.branchIds);
  const result = new Map<string, number>();
  for (const id of ids) {
    const subtree = new Set(subtreeOf(map, id).map((row) => row.id));
    result.set(id, assigned.filter((row) => row.regionId && subtree.has(row.regionId)).length);
  }
  return result;
}

function toDto(map: RegionMap, row: RegionRow, branchCount: number): RegionDto {
  const parent = row.parentId ? map.get(row.parentId) : undefined;
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    description: row.description,
    parent: parent ? { id: parent.id, code: parent.code, name: parent.name } : null,
    path: pathOf(map, row),
    depth: row.depth,
    isActive: row.isActive,
    branchCount,
    childCount: childrenOf(map, row.id).filter((child) => child.isActive).length,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function toDtos(context: AuthedContext, rows: readonly RegionRow[]): Promise<RegionDto[]> {
  const map = await regionMap();
  const counts = await branchCounts(
    context,
    map,
    rows.map((row) => row.id),
  );
  return rows.map((row) => toDto(map, map.get(row.id) ?? row, counts.get(row.id) ?? 0));
}

function snapshot(row: RegionRow) {
  return {
    code: row.code,
    name: row.name,
    description: row.description,
    parentId: row.parentId,
    depth: row.depth,
    isActive: row.isActive,
  };
}

export async function list(
  context: AuthedContext,
  query: Parameters<typeof regionsRepository.listRegions>[1] &
    Parameters<typeof regionsRepository.listRegions>[2],
): Promise<{ rows: RegionDto[]; total: number }> {
  const { page, pageSize, sort, ...filters } = query;
  const result = await regionsRepository.listRegions(db, filters, { page, pageSize, sort });
  return { rows: await toDtos(context, result.rows), total: result.total };
}

async function load(id: string): Promise<RegionRow> {
  const row = await regionsRepository.findRegion(db, id);
  if (!row) throw notFound("Region");
  return row;
}

export async function get(context: AuthedContext, id: string): Promise<RegionDto> {
  const [dto] = await toDtos(context, [await load(id)]);
  if (!dto) throw notFound("Region");
  return dto;
}

function mapUniqueViolation(error: unknown): never {
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "regions_code_uq")) {
    throw duplicateError("code", "Another region already uses this code");
  }
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "regions_name_lower_uq")) {
    throw duplicateError("name", "Another region already has this name");
  }
  throw error;
}

/** Creates a region (ORG-11). Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: {
    id: string;
    code: string;
    name: string;
    description: string | null;
    parentId: string | null;
  },
): Promise<{ region: RegionDto; created: boolean }> {
  assertCompanyWide(context);
  const existing = await regionsRepository.findRegion(db, body.id);
  if (existing) {
    if (existing.code !== body.code || existing.name !== body.name) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different region already has this id");
    }
    return { region: await get(context, existing.id), created: false };
  }
  const parent = body.parentId ? await requireActiveRegion(body.parentId, "parentId") : null;
  const depth = parent ? parent.depth + 1 : 1;
  if (depth > MAX_REGION_DEPTH) {
    throw ruleError(
      BUSINESS_RULES.REGION_DEPTH,
      `Regions nest at most ${MAX_REGION_DEPTH} levels deep`,
      { field: "parentId", maxDepth: MAX_REGION_DEPTH },
    );
  }
  if (await regionsRepository.isCodeTaken(db, body.code)) {
    throw duplicateError("code", "Another region already uses this code");
  }
  if (await regionsRepository.isNameTaken(db, body.name)) {
    throw duplicateError("name", "Another region already has this name");
  }
  try {
    await db.transaction(async (tx) => {
      const now = new Date();
      const row = await regionsRepository.insertRegion(tx, {
        ...body,
        depth,
        createdAt: now,
        updatedAt: now,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "region.created",
        entityType: "region",
        entityId: row.id,
        branchId: null,
        after: snapshot(row),
      });
    });
  } catch (error) {
    mapUniqueViolation(error);
  }
  return { region: await get(context, body.id), created: true };
}

/** Renames, describes or moves a region; a move keeps the whole subtree within the depth limit. */
export async function update(
  context: AuthedContext,
  id: string,
  body: {
    name?: string | undefined;
    description?: string | null | undefined;
    parentId?: string | null | undefined;
    ifUnmodifiedSince?: string | undefined;
  },
): Promise<RegionDto> {
  assertCompanyWide(context);
  const current = await load(id);
  assertFresh(current, body.ifUnmodifiedSince);
  const changes = changesOf(body);
  if (changes.name !== undefined && (await regionsRepository.isNameTaken(db, changes.name, id))) {
    throw duplicateError("name", "Another region already has this name");
  }
  const moving = changes.parentId !== undefined && changes.parentId !== current.parentId;

  try {
    await db.transaction(async (tx) => {
      let depth = current.depth;
      if (moving) {
        const map = await regionMap(tx);
        const subtree = subtreeOf(map, id);
        const newParent = changes.parentId
          ? await requireActiveRegion(changes.parentId, "parentId", tx)
          : null;
        if (newParent && subtree.some((row) => row.id === newParent.id)) {
          throw ruleError(
            BUSINESS_RULES.REGION_CYCLE,
            "A region cannot be moved below itself or one of its sub-regions",
            { field: "parentId" },
          );
        }
        depth = newParent ? newParent.depth + 1 : 1;
        const deepest = Math.max(...subtree.map((row) => row.depth)) - current.depth + depth;
        if (deepest > MAX_REGION_DEPTH) {
          throw ruleError(
            BUSINESS_RULES.REGION_DEPTH,
            `Regions nest at most ${MAX_REGION_DEPTH} levels deep`,
            { field: "parentId", maxDepth: MAX_REGION_DEPTH },
          );
        }
        await regionsRepository.lockRegions(
          tx,
          subtree.map((row) => row.id),
        );
        const shift = depth - current.depth;
        for (const row of subtree) {
          if (row.id !== id) await regionsRepository.setDepth(tx, row.id, row.depth + shift);
        }
      }
      const updated = await regionsRepository.updateRegion(tx, id, {
        ...changes,
        depth,
        updatedAt: new Date(),
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "region.updated",
        entityType: "region",
        entityId: id,
        branchId: null,
        before: snapshot(current),
        after: snapshot(updated),
      });
    });
  } catch (error) {
    mapUniqueViolation(error);
  }
  return get(context, id);
}

/**
 * Deactivating needs an empty region: no active branches and no active sub-regions in it.
 * Reactivating needs an active parent.
 */
export async function setActive(
  context: AuthedContext,
  id: string,
  isActive: boolean,
  reason: string | null,
): Promise<RegionDto> {
  assertCompanyWide(context);
  const current = await load(id);
  if (current.isActive === isActive) return get(context, id);
  await db.transaction(async (tx) => {
    if (isActive) {
      if (current.parentId) await requireActiveRegion(current.parentId, "parentId", tx);
    } else {
      const map = await regionMap(tx);
      const activeChildren = childrenOf(map, id).filter((child) => child.isActive).length;
      const activeBranches = await regionsRepository.countActiveBranchesIn(
        tx,
        subtreeOf(map, id).map((row) => row.id),
      );
      if (activeChildren > 0 || activeBranches > 0) {
        throw ruleError(
          BUSINESS_RULES.REGION_IN_USE,
          "Move the branches and sub-regions out of this region first",
          { activeBranches, activeChildren },
        );
      }
    }
    await regionsRepository.updateRegion(tx, id, {
      isActive,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: isActive ? "region.activated" : "region.deactivated",
      entityType: "region",
      entityId: id,
      branchId: null,
      before: { isActive: current.isActive },
      after: { isActive },
      reason,
    });
  });
  return get(context, id);
}
