/**
 * Bins (WMS-02): the zone → aisle → rack → shelf → bin layout inside a location, barcode labels,
 * bin stock, and moves between bins. Bins split a location's stock; branch stock never changes
 * here (D-131).
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  generatedBinCode,
  type BatchRefDto,
  type BinDetailDto,
  type BinDto,
  type BinLabelDto,
  type BinMoveDto,
  type BinRefDto,
  type BinStockLineDto,
  type GenerateBinsResultDto,
  type UnbinnedStockLineDto,
  type binListQuerySchema,
  type binMoveBodySchema,
  type binStockQuerySchema,
  type createBinBodySchema,
  type generateBinsBodySchema,
  type unbinnedStockQuerySchema,
  type updateBinBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { changesOf } from "../../lib/objects";
import { conflictError, duplicateError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { lockVariants } from "../inventory/stock-ledger.service";
import { toLocationRef } from "../inventory/locations.service";
import {
  assertBranchInScope,
  branchRefs,
  isBranchVisible,
  lineVariants,
  requireLineVariant,
} from "../inventory/scope";
import * as binLedger from "./bin-ledger.service";
import * as binLedgerRepository from "./bin-ledger.repository";
import * as repository from "./warehouse.repository";
import type { BinRow } from "./warehouse.repository";

type ListQuery = z.output<typeof binListQuerySchema>;
type StockQuery = z.output<typeof binStockQuerySchema>;
type UnbinnedQuery = z.output<typeof unbinnedStockQuerySchema>;

export function binRef(row: Pick<BinRow, "id" | "code" | "zone">): BinRefDto {
  return { id: row.id, code: row.code, zone: row.zone };
}

export function batchRef(
  batches: ReadonlyMap<string, BatchRefDto>,
  batchId: string | null,
): BatchRefDto | null {
  return batchId === null ? null : (batches.get(batchId) ?? null);
}

async function toDtos(database: DbOrTx, rows: readonly BinRow[]): Promise<BinDto[]> {
  const [branchMap, locationMap, usage] = await Promise.all([
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    repository.locationRefs(
      database,
      rows.map((row) => row.locationId),
    ),
    repository.binUsage(
      database,
      rows.map((row) => row.id),
    ),
  ]);
  return rows.map((row) => {
    const branch = branchMap.get(row.branchId);
    const location = locationMap.get(row.locationId);
    if (!branch || !location) throw notFound("Bin");
    const used = usage.get(row.id) ?? { usedMilli: 0, productCount: 0 };
    return {
      ...binRef(row),
      branch,
      location: toLocationRef(location),
      aisle: row.aisle,
      rack: row.rack,
      shelf: row.shelf,
      capacityMilli: row.capacityMilli,
      usedMilli: used.usedMilli,
      freeMilli:
        row.capacityMilli === null ? null : Math.max(row.capacityMilli - used.usedMilli, 0),
      productCount: used.productCount,
      isPickable: row.isPickable,
      isActive: row.isActive,
      sortOrder: row.sortOrder,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  });
}

async function toDto(database: DbOrTx, row: BinRow): Promise<BinDto> {
  const [dto] = await toDtos(database, [row]);
  if (!dto) throw notFound("Bin");
  return dto;
}

/** A bin the actor may see, or 404. */
export async function loadVisibleBin(
  context: AuthedContext,
  id: string,
  database: DbOrTx = db,
): Promise<BinRow> {
  const row = await repository.findBin(database, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Bin");
  return row;
}

/** An active location the actor may work in, or 404. */
export async function loadWorkLocation(context: AuthedContext, locationId: string) {
  const location = (await repository.locationRefs(db, [locationId])).get(locationId);
  if (!location || !isBranchVisible(context, location.branchId)) throw notFound("Location");
  assertBranchInScope(context, location.branchId);
  if (!location.isActive) {
    throw ruleError(BUSINESS_RULES.LOCATION_INACTIVE, `Location ${location.code} is deactivated`, {
      locationId,
    });
  }
  return location;
}

function snapshot(row: BinRow) {
  return {
    code: row.code,
    locationId: row.locationId,
    zone: row.zone,
    aisle: row.aisle,
    rack: row.rack,
    shelf: row.shelf,
    capacityMilli: row.capacityMilli,
    isPickable: row.isPickable,
    isActive: row.isActive,
    sortOrder: row.sortOrder,
  };
}

export async function list(
  context: AuthedContext,
  query: ListQuery,
): Promise<{ rows: BinDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listBins(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: await toDtos(db, result.rows), total: result.total };
}

async function stockLines(
  database: DbOrTx,
  rows: readonly repository.BinStockLineRow[],
): Promise<BinStockLineDto[]> {
  const [binRows, locationMap, variantMap, batchMap] = await Promise.all([
    repository.findBinsByIds(
      database,
      rows.map((row) => row.binId),
    ),
    repository.locationRefs(
      database,
      rows.map((row) => row.locationId),
    ),
    lineVariants(
      database,
      rows.map((row) => row.variantId),
    ),
    repository.batchRefs(
      database,
      rows.map((row) => row.batchId),
    ),
  ]);
  const binMap = new Map(binRows.map((row) => [row.id, row]));
  return rows.map((row) => {
    const bin = binMap.get(row.binId);
    const location = locationMap.get(row.locationId);
    if (!bin || !location) throw notFound("Bin");
    return {
      bin: binRef(bin),
      location: toLocationRef(location),
      variant: requireLineVariant(variantMap, row.variantId),
      batch: batchRef(batchMap, row.batchId),
      qtyMilli: row.qtyMilli,
    };
  });
}

export async function get(context: AuthedContext, id: string): Promise<BinDetailDto> {
  const row = await loadVisibleBin(context, id);
  const stock = await repository.listBinStock(
    db,
    { scope: "all", binId: id },
    { page: 1, pageSize: 10_000, sort: { field: "variant", direction: "asc" } },
  );
  return { ...(await toDto(db, row)), stock: await stockLines(db, stock.rows) };
}

/** Creates a bin in a location (WMS-02). Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: z.output<typeof createBinBodySchema>,
): Promise<{ bin: BinDto; created: boolean }> {
  const existing = await repository.findBin(db, body.id);
  if (existing) {
    if (existing.locationId !== body.locationId || existing.code !== body.code) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different bin already has this id");
    }
    if (!isBranchVisible(context, existing.branchId)) throw notFound("Bin");
    return { bin: await toDto(db, existing), created: false };
  }
  const location = await loadWorkLocation(context, body.locationId);
  try {
    const row = await db.transaction(async (tx) => {
      const now = new Date();
      const [bin] = await repository.insertBins(tx, [
        {
          ...body,
          branchId: location.branchId,
          createdAt: now,
          updatedAt: now,
          createdBy: context.actor.id,
          updatedBy: context.actor.id,
        },
      ]);
      if (!bin) throw new Error("bin insert returned nothing");
      await audit.record(tx, context, {
        action: "bin.created",
        entityType: "bin",
        entityId: bin.id,
        branchId: bin.branchId,
        after: snapshot(bin),
      });
      return bin;
    });
    return { bin: await toDto(db, row), created: true };
  } catch (error) {
    if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "bins_branch_code_uq")) {
      throw duplicateError("code", "Another bin of this branch already uses this code");
    }
    throw error;
  }
}

/** Lays out a zone: every aisle × rack × shelf in the ranges becomes a bin (WMS-02). */
export async function generate(
  context: AuthedContext,
  body: z.output<typeof generateBinsBodySchema>,
): Promise<GenerateBinsResultDto> {
  const location = await loadWorkLocation(context, body.locationId);
  const planned: { code: string; aisle: string; rack: string; shelf: string; order: number }[] = [];
  for (let aisle = body.aisles.from; aisle <= body.aisles.to; aisle += 1) {
    for (let rack = body.racks.from; rack <= body.racks.to; rack += 1) {
      for (let shelf = body.shelves.from; shelf <= body.shelves.to; shelf += 1) {
        planned.push({
          code: generatedBinCode(body.zone, aisle, rack, shelf),
          aisle: String(aisle).padStart(2, "0"),
          rack: String(rack).padStart(2, "0"),
          shelf: String(shelf),
          order: aisle * 10_000 + rack * 100 + shelf,
        });
      }
    }
  }
  const result = await db.transaction(async (tx) => {
    const taken = await repository.binCodesTaken(
      tx,
      location.branchId,
      planned.map((bin) => bin.code),
    );
    const now = new Date();
    const created = await repository.insertBins(
      tx,
      planned
        .filter((bin) => !taken.has(bin.code))
        .map((bin) => ({
          id: newId(),
          branchId: location.branchId,
          locationId: location.id,
          code: bin.code,
          zone: body.zone,
          aisle: bin.aisle,
          rack: bin.rack,
          shelf: bin.shelf,
          capacityMilli: body.capacityMilli,
          isPickable: body.isPickable,
          sortOrder: bin.order,
          createdAt: now,
          updatedAt: now,
          createdBy: context.actor.id,
          updatedBy: context.actor.id,
        })),
    );
    if (created.length > 0) {
      await audit.record(tx, context, {
        action: "bin.generated",
        entityType: "location",
        entityId: location.id,
        branchId: location.branchId,
        after: {
          zone: body.zone,
          aisles: body.aisles,
          racks: body.racks,
          shelves: body.shelves,
          capacityMilli: body.capacityMilli,
          created: created.length,
          skipped: taken.size,
        },
      });
    }
    return { created, skippedCodes: [...taken].sort() };
  });
  return { created: await toDtos(db, result.created), skippedCodes: result.skippedCodes };
}

/** Edits a bin. A bin holding stock stays active, and its capacity cannot drop below its stock. */
export async function update(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateBinBodySchema>,
): Promise<BinDto> {
  const current = await loadVisibleBin(context, id);
  assertBranchInScope(context, current.branchId);
  if (body.ifUnmodifiedSince && current.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)) {
    throw conflictError(
      CONFLICT_REASONS.STALE,
      "Someone else changed this bin. Reload and try again.",
    );
  }
  const changes = changesOf(body);
  const row = await db.transaction(async (tx) => {
    const locked = await binLedgerRepository.lockBin(tx, id);
    if (!locked) throw notFound("Bin");
    const used = await binLedgerRepository.binUsedQty(tx, id);
    if (changes.isActive === false && locked.isActive && used > 0) {
      throw ruleError(BUSINESS_RULES.BIN_NOT_EMPTY, `Bin ${locked.code} still holds stock`, {
        usedMilli: used,
      });
    }
    if (
      changes.capacityMilli !== undefined &&
      changes.capacityMilli !== null &&
      changes.capacityMilli < used
    ) {
      throw ruleError(
        BUSINESS_RULES.BIN_CAPACITY_EXCEEDED,
        `Bin ${locked.code} already holds more than that`,
        { usedMilli: used, field: "capacityMilli" },
      );
    }
    const updated = await repository.updateBin(tx, id, {
      ...changes,
      updatedAt: new Date(),
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "bin.updated",
      entityType: "bin",
      entityId: id,
      branchId: updated.branchId,
      before: snapshot(locked),
      after: snapshot(updated),
    });
    return updated;
  });
  return toDto(db, row);
}

/** WMS-02: what each bin's label prints; the barcode encodes the bin code. */
export async function labels(
  context: AuthedContext,
  binIds: readonly string[],
): Promise<BinLabelDto[]> {
  const rows = await repository.findBinsByIds(db, binIds);
  const visible = new Map(
    rows.filter((row) => isBranchVisible(context, row.branchId)).map((row) => [row.id, row]),
  );
  const missing = binIds.find((id) => !visible.has(id));
  if (missing) throw notFound("Bin");
  const [branchMap, locationMap] = await Promise.all([
    branchRefs(
      db,
      rows.map((row) => row.branchId),
    ),
    repository.locationRefs(
      db,
      rows.map((row) => row.locationId),
    ),
  ]);
  return [...new Set(binIds)].map((id) => {
    const row = visible.get(id);
    if (!row) throw notFound("Bin");
    const parts = [
      `Zone ${row.zone}`,
      row.aisle ? `Aisle ${row.aisle}` : null,
      row.rack ? `Rack ${row.rack}` : null,
      row.shelf ? `Shelf ${row.shelf}` : null,
    ].filter((part): part is string => part !== null);
    return {
      binId: row.id,
      code: row.code,
      barcode: row.code,
      branchCode: branchMap.get(row.branchId)?.code ?? "",
      locationCode: locationMap.get(row.locationId)?.code ?? "",
      path: parts.join(" · "),
    };
  });
}

export async function stock(
  context: AuthedContext,
  query: StockQuery,
): Promise<{ rows: BinStockLineDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listBinStock(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: await stockLines(db, result.rows), total: result.total };
}

/** Stock of a location not yet put into any bin (WMS-03). */
export async function unbinned(
  context: AuthedContext,
  query: UnbinnedQuery,
): Promise<{ rows: UnbinnedStockLineDto[]; total: number }> {
  const location = (await repository.locationRefs(db, [query.locationId])).get(query.locationId);
  if (!location || !isBranchVisible(context, location.branchId)) throw notFound("Location");
  const result = await repository.listUnbinned(
    db,
    { locationId: location.id, variantId: query.variantId, q: query.q },
    { page: query.page, pageSize: query.pageSize, direction: query.sort.direction },
  );
  const [variantMap, batchMap, tasks] = await Promise.all([
    lineVariants(
      db,
      result.rows.map((row) => row.variantId),
    ),
    repository.batchRefs(
      db,
      result.rows.map((row) => row.batchId),
    ),
    repository.openTaskQtys(db, location.id),
  ]);
  return {
    rows: result.rows.map((row) => ({
      location: toLocationRef(location),
      variant: requireLineVariant(variantMap, row.variantId),
      batch: batchRef(batchMap, row.batchId),
      onHandMilli: row.onHandMilli,
      binnedMilli: row.binnedMilli,
      unbinnedMilli: row.onHandMilli - row.binnedMilli,
      openTaskMilli: tasks.get(`${row.variantId}:${row.batchId ?? "-"}`) ?? 0,
    })),
    total: result.total,
  };
}

/** A bin that may receive stock now: active and in the location. */
export function assertReceivingBin(bin: BinRow, locationId: string): void {
  if (!bin.isActive || bin.locationId !== locationId) {
    throw ruleError(
      BUSINESS_RULES.BIN_UNAVAILABLE,
      bin.isActive ? `Bin ${bin.code} is in another location` : `Bin ${bin.code} is deactivated`,
      { binId: bin.id },
    );
  }
}

/**
 * Puts units into a bin from the location's unbinned stock: checks the bin, the unbinned stock
 * and the bin's capacity, then writes the movement. The caller holds the SKU's stock lock.
 */
export async function binIn(
  tx: Tx,
  context: AuthedContext,
  input: {
    binId: string;
    locationId: string;
    variantId: string;
    batchId: string | null;
    qtyMilli: number;
    ref: binLedger.BinRef;
  },
): Promise<BinRow> {
  const bin = await binLedgerRepository.lockBin(tx, input.binId);
  if (!bin || !isBranchVisible(context, bin.branchId)) throw notFound("Bin");
  assertReceivingBin(bin, input.locationId);
  await binLedger.assertUnbinned(tx, {
    ...input,
    locationLevelMilli: await repository.locationLevel(tx, input),
  });
  await binLedger.assertBinCapacity(tx, bin, input.qtyMilli);
  await binLedger.changeBinStock(tx, context, { ...input, binCode: bin.code });
  return bin;
}

/**
 * Moves units between two bins of one location, into a bin from unbinned stock, or out of a bin
 * (WMS-02). Idempotent on `id`.
 */
export async function move(
  context: AuthedContext,
  body: z.output<typeof binMoveBodySchema>,
): Promise<BinMoveDto> {
  const ref = { refType: "bin_move", refId: body.id };
  const binIds = [body.fromBinId, body.toBinId].filter((id): id is string => id !== null);
  const binRows = await repository.findBinsByIds(db, binIds);
  const binMap = new Map(binRows.map((row) => [row.id, row]));
  const from = body.fromBinId === null ? null : binMap.get(body.fromBinId);
  const to = body.toBinId === null ? null : binMap.get(body.toBinId);
  if (from === undefined || to === undefined) throw notFound("Bin");
  const anchor = from ?? to;
  if (!anchor || !isBranchVisible(context, anchor.branchId)) throw notFound("Bin");
  assertBranchInScope(context, anchor.branchId);
  if (from && to && from.locationId !== to.locationId) {
    throw ruleError(
      BUSINESS_RULES.BIN_UNAVAILABLE,
      `Bins ${from.code} and ${to.code} are in different locations: relocate the stock instead`,
      { fromBinId: from.id, toBinId: to.id },
    );
  }
  if (body.batchId) {
    const batch = await repository.findBatch(db, body.batchId);
    if (!batch || batch.variantId !== body.variantId || batch.branchId !== anchor.branchId) {
      throw notFound("Batch");
    }
  }
  if (await binLedgerRepository.hasMovementsOf(db, ref.refType, ref.refId)) {
    return moveDto(body, from, to, anchor.locationId);
  }
  await db.transaction(async (tx) => {
    await lockVariants(tx, anchor.branchId, [body.variantId]);
    if (await binLedgerRepository.hasMovementsOf(tx, ref.refType, ref.refId)) return;
    const key = { variantId: body.variantId, batchId: body.batchId };
    if (from) {
      await binLedger.changeBinStock(tx, context, {
        ...key,
        binId: from.id,
        binCode: from.code,
        qtyMilli: -body.qtyMilli,
        ref,
      });
    }
    if (to) {
      await binIn(tx, context, {
        ...key,
        binId: to.id,
        locationId: anchor.locationId,
        qtyMilli: body.qtyMilli,
        ref,
      });
    }
    await audit.record(tx, context, {
      action: "bin.moved",
      entityType: "bin_move",
      entityId: body.id,
      branchId: anchor.branchId,
      after: {
        variantId: body.variantId,
        batchId: body.batchId,
        qtyMilli: body.qtyMilli,
        fromBin: from?.code ?? null,
        toBin: to?.code ?? null,
        locationId: anchor.locationId,
        note: body.note,
      },
    });
  });
  return moveDto(body, from, to, anchor.locationId);
}

async function moveDto(
  body: z.output<typeof binMoveBodySchema>,
  from: BinRow | null,
  to: BinRow | null,
  locationId: string,
): Promise<BinMoveDto> {
  const [variantMap, batchMap, locationMap] = await Promise.all([
    lineVariants(db, [body.variantId]),
    repository.batchRefs(db, [body.batchId]),
    repository.locationRefs(db, [locationId]),
  ]);
  const location = locationMap.get(locationId);
  if (!location) throw notFound("Location");
  return {
    id: body.id,
    variant: requireLineVariant(variantMap, body.variantId),
    batch: batchRef(batchMap, body.batchId),
    qtyMilli: body.qtyMilli,
    from: from ? binRef(from) : null,
    to: to ? binRef(to) : null,
    location: toLocationRef(location),
  };
}
