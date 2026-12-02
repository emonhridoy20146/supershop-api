import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  type LocationDto,
  type LocationRefDto,
  type LocationType,
} from "@supershop/shared";
import { db, type DbOrTx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { conflictError, duplicateError, notFound, ruleError } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as locationsRepository from "./locations.repository";
import type { LocationRow } from "./locations.repository";
import { assertBranchInScope, isBranchVisible, resolveBranchId } from "./scope";

function toDto(row: LocationRow): LocationDto {
  return {
    id: row.id,
    branchId: row.branchId,
    code: row.code,
    name: row.name,
    type: row.type,
    isSellable: row.isSellable,
    isDefault: row.isDefault,
    isActive: row.isActive,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toLocationRef(row: Pick<LocationRow, "id" | "code" | "name">): LocationRefDto {
  return { id: row.id, code: row.code, name: row.name };
}

function snapshot(row: LocationRow) {
  return {
    code: row.code,
    name: row.name,
    type: row.type,
    isSellable: row.isSellable,
    isDefault: row.isDefault,
    isActive: row.isActive,
  };
}

async function loadVisible(context: AuthedContext, id: string): Promise<LocationRow> {
  const row = await locationsRepository.findLocation(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Location");
  return row;
}

/**
 * The location a document uses: the one named (it must be an active location of the branch), or
 * the branch's default sales-floor location.
 */
export async function resolveLocation(
  database: DbOrTx,
  branchId: string,
  locationId: string | null | undefined,
): Promise<LocationRow> {
  const row = locationId
    ? await locationsRepository.findLocation(database, locationId)
    : await locationsRepository.defaultLocation(database, branchId);
  if (!row || row.branchId !== branchId) throw notFound("Location");
  if (!row.isActive) {
    throw ruleError(BUSINESS_RULES.LOCATION_INACTIVE, `Location ${row.code} is deactivated`, {
      locationId: row.id,
    });
  }
  return row;
}

export async function list(
  context: AuthedContext,
  query: { branchId?: string | undefined; status: "active" | "inactive" | "all" },
): Promise<LocationDto[]> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const scope = context.actor.branchIds;
  const branchIds = query.branchId ? [query.branchId] : scope === "all" ? "all" : [...scope];
  const rows = await locationsRepository.listLocations(db, { branchIds, status: query.status });
  return rows.map(toDto);
}

export async function get(context: AuthedContext, id: string): Promise<LocationDto> {
  return toDto(await loadVisible(context, id));
}

/** Creates a location in the acting branch (INV-02). Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: {
    id: string;
    code: string;
    name: string;
    type: LocationType;
    isSellable?: boolean | undefined;
  },
): Promise<{ location: LocationDto; created: boolean }> {
  const branchId = resolveBranchId(context);
  const existing = await locationsRepository.findLocation(db, body.id);
  if (existing) {
    if (existing.branchId !== branchId || existing.code !== body.code) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different location already has this id");
    }
    return { location: toDto(existing), created: false };
  }
  if (await locationsRepository.isCodeTaken(db, branchId, body.code)) {
    throw duplicateError("code", "Another location of this branch already uses this code");
  }
  try {
    const row = await db.transaction(async (tx) => {
      const now = new Date();
      const location = await locationsRepository.insertLocation(tx, {
        id: body.id,
        branchId,
        code: body.code,
        name: body.name,
        type: body.type,
        isSellable: body.isSellable ?? body.type === "floor",
        createdAt: now,
        updatedAt: now,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "location.created",
        entityType: "location",
        entityId: location.id,
        branchId,
        after: snapshot(location),
      });
      return location;
    });
    return { location: toDto(row), created: true };
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION)) {
      throw duplicateError("code", "Another location of this branch already uses this code");
    }
    throw error;
  }
}

export async function update(
  context: AuthedContext,
  id: string,
  body: {
    name?: string | undefined;
    isSellable?: boolean | undefined;
    isDefault?: true | undefined;
    ifUnmodifiedSince?: string | undefined;
  },
): Promise<LocationDto> {
  const current = await loadVisible(context, id);
  if (body.ifUnmodifiedSince && current.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)) {
    throw conflictError(
      CONFLICT_REASONS.STALE,
      "Someone else changed this location. Reload and try again.",
    );
  }
  const isSellable = body.isSellable ?? current.isSellable;
  const isDefault = body.isDefault ?? current.isDefault;
  if ((current.type === "damaged" || current.type === "quarantine") && isSellable) {
    const what = current.type === "damaged" ? "Damaged" : "Quarantined";
    throw ruleError(BUSINESS_RULES.LOCATION_IN_USE, `${what} goods cannot be sold`, {
      field: "isSellable",
    });
  }
  if (isDefault && (!isSellable || !current.isActive)) {
    throw ruleError(
      BUSINESS_RULES.LOCATION_IN_USE,
      "The default location must be active and sellable: sales take their stock from it",
      { field: isSellable ? "isDefault" : "isSellable" },
    );
  }
  const row = await db.transaction(async (tx) => {
    if (isDefault && !current.isDefault) {
      await locationsRepository.clearDefault(tx, current.branchId, current.id);
    }
    const updated = await locationsRepository.updateLocation(tx, current.id, {
      name: body.name ?? current.name,
      isSellable,
      isDefault,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "location.updated",
      entityType: "location",
      entityId: current.id,
      branchId: current.branchId,
      before: snapshot(current),
      after: snapshot(updated),
    });
    return updated;
  });
  return toDto(row);
}

/** Deactivates or reactivates a location; the default one and locations holding stock stay. */
export async function setActive(
  context: AuthedContext,
  id: string,
  isActive: boolean,
  reason: string | null,
): Promise<LocationDto> {
  const current = await loadVisible(context, id);
  if (current.isActive === isActive) return toDto(current);
  if (!isActive) {
    if (current.isDefault) {
      throw ruleError(
        BUSINESS_RULES.LOCATION_IN_USE,
        "Make another location the default before deactivating this one",
      );
    }
    if (await locationsRepository.hasStock(db, current.id)) {
      throw ruleError(
        BUSINESS_RULES.LOCATION_IN_USE,
        "Move the stock out of this location before deactivating it",
      );
    }
  }
  const row = await db.transaction(async (tx) => {
    const updated = await locationsRepository.updateLocation(tx, current.id, {
      isActive,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: isActive ? "location.activated" : "location.deactivated",
      entityType: "location",
      entityId: current.id,
      branchId: current.branchId,
      before: { isActive: current.isActive },
      after: { isActive },
      reason,
    });
    return updated;
  });
  return toDto(row);
}
