import { BUSINESS_RULES, CONFLICT_REASONS, type UnitDto } from "@supershop/shared";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { conflictError, duplicateError, notFound, ruleError } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertFresh, fieldError } from "./common";
import * as unitsRepository from "./units.repository";
import type { UnitRow } from "./units.repository";

/**
 * Units of measure (CAT-01). The code and whether the unit takes fractions are fixed at creation:
 * stock quantities and sale types of existing products depend on them.
 */

function toDto(row: UnitRow): UnitDto {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    allowsFraction: row.allowsFraction,
    isActive: row.isActive,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** An existing, active unit a product or pack may use. */
export async function requireActiveUnit(
  id: string,
  field: string,
  database: DbOrTx = db,
): Promise<UnitRow> {
  const row = await unitsRepository.findUnit(database, id);
  return assertUsableUnit(row, field);
}

/**
 * The same check inside a transaction that is about to reference the unit: the row is
 * share-locked, so it cannot be deactivated before the transaction commits.
 */
export async function useActiveUnit(tx: Tx, id: string, field: string): Promise<UnitRow> {
  return assertUsableUnit(await unitsRepository.findUnitShared(tx, id), field);
}

function assertUsableUnit(row: UnitRow | undefined, field: string): UnitRow {
  if (!row) throw fieldError(field, "This unit does not exist");
  if (!row.isActive) {
    throw ruleError(BUSINESS_RULES.UNIT_INACTIVE, `Unit ${row.code} is deactivated`, { field });
  }
  return row;
}

export async function list(
  _context: AuthedContext,
  query: Parameters<typeof unitsRepository.listUnits>[1] &
    Parameters<typeof unitsRepository.listUnits>[2],
): Promise<{ rows: UnitDto[]; total: number }> {
  const { page, pageSize, sort, ...filters } = query;
  const result = await unitsRepository.listUnits(db, filters, { page, pageSize, sort });
  return { rows: result.rows.map(toDto), total: result.total };
}

async function load(id: string): Promise<UnitRow> {
  const row = await unitsRepository.findUnit(db, id);
  if (!row) throw notFound("Unit");
  return row;
}

export async function get(_context: AuthedContext, id: string): Promise<UnitDto> {
  return toDto(await load(id));
}

/** Creates a unit. Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: { id: string; code: string; name: string; allowsFraction: boolean },
): Promise<{ unit: UnitDto; created: boolean }> {
  const existing = await unitsRepository.findUnit(db, body.id);
  if (existing) {
    if (existing.code !== body.code || existing.allowsFraction !== body.allowsFraction) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different unit already has this id");
    }
    return { unit: toDto(existing), created: false };
  }
  if (await unitsRepository.isCodeTaken(db, body.code)) {
    throw duplicateError("code", "Another unit already uses this code");
  }
  try {
    const row = await db.transaction(async (tx) => {
      const now = new Date();
      const inserted = await unitsRepository.insertUnit(tx, {
        ...body,
        createdAt: now,
        updatedAt: now,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "unit.created",
        entityType: "unit",
        entityId: inserted.id,
        branchId: null,
        after: {
          code: inserted.code,
          name: inserted.name,
          allowsFraction: inserted.allowsFraction,
        },
      });
      return inserted;
    });
    return { unit: toDto(row), created: true };
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "units_code_uq")) {
      throw duplicateError("code", "Another unit already uses this code");
    }
    throw error;
  }
}

/** Renames a unit; the code never changes. */
export async function update(
  context: AuthedContext,
  id: string,
  body: { name: string; ifUnmodifiedSince?: string | undefined },
): Promise<UnitDto> {
  const current = await load(id);
  assertFresh(current, body.ifUnmodifiedSince, "unit");
  const updated = await db.transaction(async (tx) => {
    const row = await unitsRepository.updateUnit(tx, id, {
      name: body.name,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "unit.updated",
      entityType: "unit",
      entityId: id,
      branchId: null,
      before: { name: current.name },
      after: { name: row.name },
    });
    return row;
  });
  return toDto(updated);
}

/** A unit still used by products that are not blocked, or by active packs, cannot be deactivated. */
export async function setActive(
  context: AuthedContext,
  id: string,
  isActive: boolean,
  reason: string | null,
): Promise<UnitDto> {
  const current = await load(id);
  if (current.isActive === isActive) return toDto(current);
  const updated = await db.transaction(async (tx) => {
    // Product and pack creation lock the unit too, so nothing can start using it meanwhile.
    await unitsRepository.lockUnit(tx, id);
    if (!isActive) {
      const usage = await unitsRepository.usage(tx, id);
      if (usage.activeProducts > 0 || usage.activePacks > 0) {
        throw ruleError(BUSINESS_RULES.UNIT_IN_USE, "Products or packs still use this unit", usage);
      }
    }
    const row = await unitsRepository.updateUnit(tx, id, {
      isActive,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: isActive ? "unit.activated" : "unit.deactivated",
      entityType: "unit",
      entityId: id,
      branchId: null,
      before: { isActive: current.isActive },
      after: { isActive },
      reason,
    });
    return row;
  });
  return toDto(updated);
}
