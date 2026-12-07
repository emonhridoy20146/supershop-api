/**
 * CAT-17 (task 7.16 part 3, D-186): planograms. A branch's fixtures (gondola, chiller…) with
 * bays and shelves, and the SKU in each slot with facings, depth, stack, capacity and the
 * minimum on show. Layouts are replaced whole and audited with before and after; the shelf
 * report grades each slot against branch stock, and the unplaced list shows stocked SKUs that
 * have no slot. The ESL feed takes each SKU's first slot as its label location.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  type createFixtureBodySchema,
  type FixtureDto,
  type FixtureKind,
  type fixtureListQuerySchema,
  PLANOGRAM_SLOT_STATUSES,
  type PlacementDto,
  type planogramComplianceQuerySchema,
  type PlanogramComplianceDto,
  type PlanogramDto,
  type PlanogramPositionDto,
  type PlanogramSlotDto,
  type PlanogramSlotStatus,
  type setPlanogramBodySchema,
  slotCapacityMilli,
  slotMinDisplayMilli,
  slotStatus,
  type UnplacedItemDto,
  type unplacedQuerySchema,
  type updateFixtureBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import type { shelfFixtures } from "../../db/schema";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { likePattern, pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, isBranchVisible, resolveBranchId } from "../inventory/scope";
import { listBranchScope } from "../purchasing/common";
import type { SqlRow } from "../reports/report-kit";
import * as repository from "./planogram.repository";

const text = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);
const numOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);

function fixtureDto(row: SqlRow): FixtureDto {
  const locationId = text(row.location_id);
  const updatedBy = text(row.updated_by);
  return {
    id: String(row.id),
    branch: { id: String(row.branch_id), name: String(row.branch_name) },
    code: String(row.code),
    name: String(row.name),
    kind: String(row.kind) as FixtureKind,
    aisle: text(row.aisle),
    bays: Number(row.bays),
    shelvesPerBay: Number(row.shelves_per_bay),
    location: locationId
      ? { id: locationId, code: String(row.location_code), name: String(row.location_name) }
      : null,
    notes: text(row.notes),
    isActive: Boolean(row.is_active),
    positionCount: Number(row.position_count),
    updatedBy: updatedBy ? { id: updatedBy, name: String(row.updated_by_name) } : null,
    updatedAt: new Date(String(row.updated_at)).toISOString(),
  };
}

function positionDto(row: SqlRow): PlanogramPositionDto {
  const slot = {
    facings: Number(row.facings),
    depth: Number(row.depth),
    stack: Number(row.stack),
    capacityMilli: numOrNull(row.capacity_milli),
    minDisplayMilli: numOrNull(row.min_display_milli),
  };
  return {
    id: String(row.id),
    bay: Number(row.bay),
    shelf: Number(row.shelf),
    position: Number(row.position),
    variant: {
      id: String(row.variant_id),
      sku: String(row.sku),
      name: String(row.variant_name),
      unitCode: String(row.unit_code),
    },
    ...slot,
    effectiveCapacityMilli: slotCapacityMilli(slot),
    effectiveMinDisplayMilli: slotMinDisplayMilli(slot),
  };
}

async function visibleFixture(context: AuthedContext, id: string): Promise<SqlRow> {
  const row = await repository.fixtureById(db, id);
  if (!row || !isBranchVisible(context, String(row.branch_id))) throw notFound("Fixture");
  return row;
}

export async function getFixture(context: AuthedContext, id: string): Promise<PlanogramDto> {
  const row = await visibleFixture(context, id);
  const positions = await repository.positionsOf(db, [id]);
  return { fixture: fixtureDto(row), positions: positions.map(positionDto) };
}

const ACTIVE_FILTER: Readonly<Record<string, boolean | undefined>> = {
  active: true,
  inactive: false,
  all: undefined,
};

export async function listFixtures(
  context: AuthedContext,
  query: z.output<typeof fixtureListQuerySchema>,
): Promise<{ rows: FixtureDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { rows, total } = await repository.listFixtures(
    db,
    {
      branchIds: listBranchScope(context, query.branchId),
      kind: query.kind,
      active: ACTIVE_FILTER[query.status],
      search: query.q ? likePattern(query.q) : undefined,
    },
    { sort: query.sort, ...pageWindow(query) },
  );
  return { rows: rows.map(fixtureDto), total };
}

async function assertLocation(
  database: DbOrTx,
  branchId: string,
  locationId: string | null,
): Promise<void> {
  if (locationId === null) return;
  const location = await repository.locationOf(database, locationId);
  if (!location || String(location.branch_id) !== branchId) throw notFound("Location");
  if (!location.is_sellable || !location.is_active) {
    throw ruleError(
      BUSINESS_RULES.LOCATION_INACTIVE,
      "A fixture belongs to an active sellable location",
      { locationId },
    );
  }
}

async function assertCodeFree(
  database: DbOrTx,
  branchId: string,
  code: string,
  exceptId: string | null,
): Promise<void> {
  if (await repository.codeTaken(database, branchId, code, exceptId)) {
    throw conflictError(CONFLICT_REASONS.DUPLICATE, `Fixture ${code} already exists here`, {
      code,
    });
  }
}

export async function createFixture(
  context: AuthedContext,
  body: z.output<typeof createFixtureBodySchema>,
): Promise<{ fixture: FixtureDto; created: boolean }> {
  assertBranchInScope(context, body.branchId);
  const existing = await repository.fixtureById(db, body.id);
  if (existing) {
    if (!isBranchVisible(context, String(existing.branch_id))) throw notFound("Fixture");
    return { fixture: fixtureDto(existing), created: false };
  }
  await assertLocation(db, body.branchId, body.locationId);
  await assertCodeFree(db, body.branchId, body.code, null);
  await db.transaction(async (tx) => {
    await repository.insertFixture(tx, {
      id: body.id,
      branchId: body.branchId,
      code: body.code,
      name: body.name,
      kind: body.kind,
      aisle: body.aisle,
      bays: body.bays,
      shelvesPerBay: body.shelvesPerBay,
      locationId: body.locationId,
      notes: body.notes,
      createdBy: context.actor.id,
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "fixture.created",
      entityType: "fixture",
      entityId: body.id,
      branchId: body.branchId,
      after: { ...body },
    });
  });
  return { fixture: fixtureDto(await visibleFixture(context, body.id)), created: true };
}

export async function updateFixture(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateFixtureBodySchema>,
): Promise<FixtureDto> {
  const before = fixtureDto(await visibleFixture(context, id));
  const branchId = before.branch.id;
  await db.transaction(async (tx) => {
    await repository.lockFixture(tx, id);
    if (body.code !== undefined) await assertCodeFree(tx, branchId, body.code, id);
    if (body.locationId !== undefined) await assertLocation(tx, branchId, body.locationId);
    const used = await repository.usedExtent(tx, id);
    const bays = body.bays ?? before.bays;
    const shelves = body.shelvesPerBay ?? before.shelvesPerBay;
    if (bays < used.bay || shelves < used.shelf) {
      throw conflictError(
        CONFLICT_REASONS.INVALID_STATE,
        "Items sit in bays or shelves this change removes; move them first",
        { usedBays: used.bay, usedShelves: used.shelf },
      );
    }
    const patch = Object.fromEntries(
      Object.entries(body).filter(([, value]) => value !== undefined),
    ) as Partial<typeof shelfFixtures.$inferInsert>;
    await repository.updateFixture(tx, id, {
      ...patch,
      updatedBy: context.actor.id,
      updatedAt: new Date(),
    });
    await audit.record(tx, context, {
      action: "fixture.updated",
      entityType: "fixture",
      entityId: id,
      branchId,
      before,
      after: { ...body },
    });
  });
  return fixtureDto(await visibleFixture(context, id));
}

/** Weighed and measured goods have no whole "unit": their capacity must be entered. */
const COUNTED_SALE_TYPE = "piece";

export async function setPositions(
  context: AuthedContext,
  id: string,
  body: z.output<typeof setPlanogramBodySchema>,
): Promise<PlanogramDto> {
  const fixture = await visibleFixture(context, id);
  const branchId = String(fixture.branch_id);
  const variantIds = [...new Set(body.positions.map((position) => position.variantId))];
  const facts = new Map(
    (await repository.variantFacts(db, variantIds)).map((row) => [
      String(row.id),
      String(row.sale_type),
    ]),
  );
  const missing = variantIds.filter((variantId) => !facts.has(variantId));
  if (missing.length > 0) throw notFound("Product");
  const needCapacity = body.positions.filter(
    (position) =>
      position.capacityMilli === null && facts.get(position.variantId) !== COUNTED_SALE_TYPE,
  );
  if (needCapacity.length > 0) {
    throw ruleError(
      BUSINESS_RULES.PLANOGRAM_CAPACITY_REQUIRED,
      "Enter the shelf capacity for goods sold by weight or volume",
      { variantIds: [...new Set(needCapacity.map((position) => position.variantId))] },
    );
  }
  await db.transaction(async (tx) => {
    const locked = await repository.lockFixture(tx, id);
    if (!locked?.is_active) {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "The fixture is not in use", {
        fixtureId: id,
      });
    }
    const outside = body.positions.filter(
      (position) =>
        position.bay > Number(locked.bays) || position.shelf > Number(locked.shelves_per_bay),
    );
    if (outside.length > 0) {
      throw ruleError(
        BUSINESS_RULES.PLANOGRAM_SLOT_OUTSIDE,
        `Fixture ${String(locked.code)} has ${String(locked.bays)} bays of ${String(locked.shelves_per_bay)} shelves`,
        { slots: outside.map(({ bay, shelf, position }) => ({ bay, shelf, position })) },
      );
    }
    const before = (await repository.positionsOf(tx, [id])).map(positionDto);
    await repository.replacePositions(
      tx,
      id,
      body.positions.map((position) => ({
        id: newId(),
        fixtureId: id,
        branchId,
        bay: position.bay,
        shelf: position.shelf,
        position: position.position,
        variantId: position.variantId,
        facings: position.facings,
        depth: position.depth,
        stack: position.stack,
        capacityMilli: position.capacityMilli,
        minDisplayMilli: position.minDisplayMilli,
      })),
    );
    await repository.updateFixture(tx, id, { updatedBy: context.actor.id, updatedAt: new Date() });
    await audit.record(tx, context, {
      action: "planogram.updated",
      entityType: "fixture",
      entityId: id,
      branchId,
      before: { positions: before.map(slotSummary) },
      after: { positions: body.positions },
      reason: body.reason,
    });
  });
  return getFixture(context, id);
}

function slotSummary(position: PlanogramPositionDto) {
  return {
    bay: position.bay,
    shelf: position.shelf,
    position: position.position,
    variantId: position.variant.id,
    facings: position.facings,
    depth: position.depth,
    stack: position.stack,
    capacityMilli: position.capacityMilli,
    minDisplayMilli: position.minDisplayMilli,
  };
}

function placementOf(row: SqlRow): PlacementDto {
  const position = positionDto(row);
  return {
    fixture: {
      id: String(row.fixture_id),
      code: String(row.fixture_code),
      name: String(row.fixture_name),
    },
    aisle: text(row.aisle),
    bay: position.bay,
    shelf: position.shelf,
    position: position.position,
    facings: position.facings,
    effectiveCapacityMilli: position.effectiveCapacityMilli,
  };
}

/** Where a SKU sits in the branch. */
export async function placements(
  context: AuthedContext,
  variantId: string,
  branchId: string | undefined,
): Promise<PlacementDto[]> {
  const branch = resolveBranchId(context, branchId);
  const rows = await repository.slotsInBranch(db, branch, { variantIds: [variantId] });
  return rows.map(placementOf);
}

/** First slot of each SKU in the branch (fixture code order), for shelf labels. */
export async function firstPlacements(
  database: DbOrTx,
  branchId: string,
): Promise<Map<string, PlacementDto>> {
  const rows = await repository.slotsInBranch(database, branchId, {});
  const first = new Map<string, PlacementDto>();
  rows.forEach((row) => {
    const variantId = String(row.variant_id);
    if (!first.has(variantId)) first.set(variantId, placementOf(row));
  });
  return first;
}

export async function compliance(
  context: AuthedContext,
  query: z.output<typeof planogramComplianceQuerySchema>,
): Promise<PlanogramComplianceDto> {
  const branchId = resolveBranchId(context, query.branchId);
  if (query.fixtureId) {
    const fixture = await visibleFixture(context, query.fixtureId);
    if (String(fixture.branch_id) !== branchId) throw notFound("Fixture");
  }
  const rows = await repository.slotsInBranch(db, branchId, {});
  const variantIds = [...new Set(rows.map((row) => String(row.variant_id)))];
  const stock = await repository.onHand(db, branchId, variantIds);
  const capacityBy = new Map<string, number>();
  rows.forEach((row) => {
    const variantId = String(row.variant_id);
    capacityBy.set(
      variantId,
      (capacityBy.get(variantId) ?? 0) + positionDto(row).effectiveCapacityMilli,
    );
  });
  const graded = rows
    .filter((row) => !query.fixtureId || String(row.fixture_id) === query.fixtureId)
    .map((row): PlanogramSlotDto => {
      const position = positionDto(row);
      const onHandMilli = stock.get(position.variant.id) ?? 0;
      const branchCapacityMilli = capacityBy.get(position.variant.id) ?? 0;
      return {
        ...position,
        fixture: {
          id: String(row.fixture_id),
          code: String(row.fixture_code),
          name: String(row.fixture_name),
        },
        aisle: text(row.aisle),
        onHandMilli,
        branchCapacityMilli,
        status: slotStatus({
          onHandMilli,
          minDisplayMilli: position.effectiveMinDisplayMilli,
          branchCapacityMilli,
        }),
      };
    });
  const counts = Object.fromEntries(
    PLANOGRAM_SLOT_STATUSES.map((status) => [
      status,
      graded.filter((slot) => slot.status === status).length,
    ]),
  ) as Record<PlanogramSlotStatus, number>;
  return {
    branchId,
    counts,
    slots: query.status ? graded.filter((slot) => slot.status === query.status) : graded,
  };
}

export async function unplaced(
  context: AuthedContext,
  query: z.output<typeof unplacedQuerySchema>,
): Promise<{ rows: UnplacedItemDto[]; total: number }> {
  const branchId = resolveBranchId(context, query.branchId);
  const { rows, total } = await repository.unplaced(
    db,
    branchId,
    { search: query.q ? likePattern(query.q) : undefined },
    { sort: query.sort, ...pageWindow(query) },
  );
  return {
    rows: rows.map((row) => ({
      variant: {
        id: String(row.variant_id),
        sku: String(row.sku),
        name: String(row.variant_name),
        unitCode: String(row.unit_code),
      },
      onHandMilli: Number(row.on_hand),
    })),
    total,
  };
}
