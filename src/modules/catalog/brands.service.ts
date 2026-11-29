import { BUSINESS_RULES, CONFLICT_REASONS, type BrandDto } from "@supershop/shared";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { conflictError, duplicateError, notFound, ruleError } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as brandsRepository from "./brands.repository";
import type { BrandRow } from "./brands.repository";
import { assertFresh, fieldError } from "./common";

/** Brands (CAT-01): company-wide master data; names are unique without regard to case. */

function toDto(row: BrandRow, productCount: number): BrandDto {
  return {
    id: row.id,
    name: row.name,
    isActive: row.isActive,
    productCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function toDtos(rows: readonly BrandRow[]): Promise<BrandDto[]> {
  const counts = await brandsRepository.productCounts(
    db,
    rows.map((row) => row.id),
  );
  return rows.map((row) => toDto(row, counts.get(row.id) ?? 0));
}

/** An existing, active brand a product may be given. */
export async function requireActiveBrand(
  id: string,
  field: string,
  database: DbOrTx = db,
): Promise<BrandRow> {
  const row = await brandsRepository.findBrand(database, id);
  return assertUsableBrand(row, field);
}

/**
 * The same check inside a transaction that is about to reference the brand: the row is
 * share-locked, so it cannot be deactivated before the transaction commits.
 */
export async function useActiveBrand(tx: Tx, id: string, field: string): Promise<BrandRow> {
  return assertUsableBrand(await brandsRepository.findBrandShared(tx, id), field);
}

function assertUsableBrand(row: BrandRow | undefined, field: string): BrandRow {
  if (!row) throw fieldError(field, "This brand does not exist");
  if (!row.isActive) {
    throw ruleError(BUSINESS_RULES.BRAND_INACTIVE, `Brand ${row.name} is deactivated`, { field });
  }
  return row;
}

export async function list(
  _context: AuthedContext,
  query: Parameters<typeof brandsRepository.listBrands>[1] &
    Parameters<typeof brandsRepository.listBrands>[2],
): Promise<{ rows: BrandDto[]; total: number }> {
  const { page, pageSize, sort, ...filters } = query;
  const result = await brandsRepository.listBrands(db, filters, { page, pageSize, sort });
  return { rows: await toDtos(result.rows), total: result.total };
}

async function load(id: string): Promise<BrandRow> {
  const row = await brandsRepository.findBrand(db, id);
  if (!row) throw notFound("Brand");
  return row;
}

export async function get(_context: AuthedContext, id: string): Promise<BrandDto> {
  const [dto] = await toDtos([await load(id)]);
  if (!dto) throw notFound("Brand");
  return dto;
}

function mapUniqueViolation(error: unknown): never {
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "brands_name_lower_uq")) {
    throw duplicateError("name", "Another brand already has this name");
  }
  throw error;
}

/** Creates a brand. Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: { id: string; name: string },
): Promise<{ brand: BrandDto; created: boolean }> {
  const existing = await brandsRepository.findBrand(db, body.id);
  if (existing) {
    if (existing.name !== body.name) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different brand already has this id");
    }
    return { brand: await get(context, existing.id), created: false };
  }
  if (await brandsRepository.isNameTaken(db, body.name)) {
    throw duplicateError("name", "Another brand already has this name");
  }
  try {
    await db.transaction(async (tx) => {
      const now = new Date();
      const row = await brandsRepository.insertBrand(tx, {
        ...body,
        createdAt: now,
        updatedAt: now,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "brand.created",
        entityType: "brand",
        entityId: row.id,
        branchId: null,
        after: { name: row.name, isActive: row.isActive },
      });
    });
  } catch (error) {
    mapUniqueViolation(error);
  }
  return { brand: await get(context, body.id), created: true };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: { name: string; ifUnmodifiedSince?: string | undefined },
): Promise<BrandDto> {
  const current = await load(id);
  assertFresh(current, body.ifUnmodifiedSince, "brand");
  if (await brandsRepository.isNameTaken(db, body.name, id)) {
    throw duplicateError("name", "Another brand already has this name");
  }
  try {
    await db.transaction(async (tx) => {
      const updated = await brandsRepository.updateBrand(tx, id, {
        name: body.name,
        updatedAt: new Date(),
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "brand.updated",
        entityType: "brand",
        entityId: id,
        branchId: null,
        before: { name: current.name },
        after: { name: updated.name },
      });
    });
  } catch (error) {
    mapUniqueViolation(error);
  }
  return get(context, id);
}

/** A brand still carried by products that are not blocked cannot be deactivated. */
export async function setActive(
  context: AuthedContext,
  id: string,
  isActive: boolean,
  reason: string | null,
): Promise<BrandDto> {
  const current = await load(id);
  if (current.isActive === isActive) return get(context, id);
  await db.transaction(async (tx) => {
    // Product create and update lock the brand too, so a product cannot slip in meanwhile.
    await brandsRepository.lockBrand(tx, id);
    if (!isActive) {
      const activeProducts = (await brandsRepository.productCounts(tx, [id])).get(id) ?? 0;
      if (activeProducts > 0) {
        throw ruleError(
          BUSINESS_RULES.BRAND_IN_USE,
          "Products still use this brand; move or block them first",
          { activeProducts },
        );
      }
    }
    await brandsRepository.updateBrand(tx, id, {
      isActive,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: isActive ? "brand.activated" : "brand.deactivated",
      entityType: "brand",
      entityId: id,
      branchId: null,
      before: { isActive: current.isActive },
      after: { isActive },
      reason,
    });
  });
  return get(context, id);
}
