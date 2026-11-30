import {
  businessDateOf,
  CONFLICT_REASONS,
  isExpired,
  lineAmount,
  MILLI,
  milliQty,
  addPaisa,
  paisa,
  type BatchDto,
  type ImportRowError,
  type LocationRefDto,
  type OpeningStockDto,
  type OpeningStockLine,
  type RelocationDto,
  type StockCardDto,
  type StockIntegrityDto,
  type StockItemDto,
  type StockMovementDto,
  type VariantStockDto,
} from "@supershop/shared";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { conflictError, notFound } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext, RequestContext } from "../../lib/request-context";
import { stockValueLines } from "../accounting/document-postings";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { variantsForStock } from "../catalog/catalog-import.service";
import { findLocation, listLocations } from "./locations.repository";
import { resolveLocation, toLocationRef } from "./locations.service";
import {
  branchRef,
  isBranchVisible,
  lineVariants,
  requireLineVariant,
  resolveBranchId,
} from "./scope";
import * as ledger from "./stock-ledger.service";
import * as stockRepository from "./stock.repository";
import type { StockListFilters } from "./stock.repository";

const canSeeCost = (context: AuthedContext) => context.actor.permissions.has("cost.view");

function stockValue(avgCostPaisa: number, onHandMilli: number): number {
  // Negative stock has no value to report; it is a data-entry gap, not a liability.
  return onHandMilli > 0 ? lineAmount(paisa(avgCostPaisa), milliQty(onHandMilli)) : 0;
}

type LocationQty = { readonly location: LocationRefDto; readonly qtyMilli: number };

async function locationsOf(branchId: string, variantIds: readonly string[]) {
  const rows = await stockRepository.levelsByLocation(db, branchId, variantIds);
  const byVariant = new Map<string, LocationQty[]>();
  for (const row of rows) {
    const list = byVariant.get(row.variantId) ?? [];
    list.push({
      location: { id: row.locationId, code: row.code, name: row.name },
      qtyMilli: Number(row.qtyMilli),
    });
    byVariant.set(row.variantId, list);
  }
  return byVariant;
}

/** Stock per SKU in a branch (INV-02), with cost and value for callers with `cost.view`. */
export async function list(
  context: AuthedContext,
  query: Omit<StockListFilters, "branchId"> & { branchId?: string | undefined },
): Promise<{ rows: StockItemDto[]; total: number }> {
  const branchId = resolveBranchId(context, query.branchId);
  const rows = await stockRepository.listStock(db, { ...query, branchId });
  const variantIds = rows.map((row) => row.variant_id);
  const [variants, locations] = await Promise.all([
    lineVariants(db, variantIds),
    locationsOf(branchId, variantIds),
  ]);
  const withCost = canSeeCost(context);
  const nullable = (value: string | null) => (value === null ? null : Number(value));
  return {
    total: Number(rows[0]?.total ?? 0),
    rows: rows.map((row) => {
      const onHandMilli = Number(row.on_hand);
      const avgCostPaisa = Number(row.avg_cost ?? 0);
      return {
        variant: requireLineVariant(variants, row.variant_id),
        branchId,
        onHandMilli,
        sellableMilli: Number(row.sellable),
        locations: locations.get(row.variant_id) ?? [],
        minQtyMilli: nullable(row.min_qty),
        maxQtyMilli: nullable(row.max_qty),
        reorderQtyMilli: nullable(row.reorder_qty),
        ...(withCost ? { avgCostPaisa, valuePaisa: stockValue(avgCostPaisa, onHandMilli) } : {}),
      };
    }),
  };
}

/** One SKU's stock in a branch: by location and by batch (INV-02, INV-03). */
export async function variantStock(
  context: AuthedContext,
  variantId: string,
  requestedBranchId: string | undefined,
): Promise<VariantStockDto> {
  const branchId = resolveBranchId(context, requestedBranchId);
  const variant = requireLineVariant(await lineVariants(db, [variantId]), variantId);
  const [branch, locations, batches, cost] = await Promise.all([
    branchRef(db, branchId),
    locationsOf(branchId, [variantId]),
    stockRepository.batchesWithStock(db, branchId, variantId),
    stockRepository.variantCost(db, branchId, variantId),
  ]);
  const withCost = canSeeCost(context);
  const today = businessDateOf(new Date());
  const onHandMilli = cost?.onHandMilli ?? 0;
  return {
    variant,
    branch,
    onHandMilli,
    locations: locations.get(variantId) ?? [],
    batches: batches.map((batch): BatchDto => ({
      id: batch.id,
      batchNo: batch.batchNo,
      expiryDate: batch.expiryDate,
      mrpPaisa: batch.mrpPaisa,
      ...(withCost ? { costPaisa: batch.costPaisa } : {}),
      receivedAt: batch.receivedAt.toISOString(),
      source: batch.sourceType,
      onHandMilli: Number(batch.onHandMilli),
      expired: isExpired(batch.expiryDate, today),
    })),
    ...(withCost
      ? {
          avgCostPaisa: cost?.avgCostPaisa ?? 0,
          lastCostPaisa: cost?.lastCostPaisa ?? null,
          valuePaisa: stockValue(cost?.avgCostPaisa ?? 0, onHandMilli),
        }
      : {}),
  };
}

/** The stock card: every movement of a SKU in a branch with its running balance (INV-01). */
export async function stockCard(
  context: AuthedContext,
  variantId: string,
  query: {
    branchId?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
    page: number;
    pageSize: number;
  },
): Promise<{ card: StockCardDto; total: number }> {
  const branchId = resolveBranchId(context, query.branchId);
  const variant = requireLineVariant(await lineVariants(db, [variantId]), variantId);
  const range = { branchId, variantId, from: query.from, to: query.to };
  const [branch, totals, rows] = await Promise.all([
    branchRef(db, branchId),
    stockRepository.cardTotals(db, range),
    stockRepository.cardMovements(db, range, query),
  ]);
  const numbers = await stockRepository.documentNumbers(
    db,
    rows.map((row) => row.movement),
  );
  const withCost = canSeeCost(context);
  const movements = rows.map(({ movement, ...joined }): StockMovementDto => {
    const magnitude = milliQty(Math.abs(movement.qtyMilli));
    return {
      id: movement.id,
      createdAt: movement.createdAt.toISOString(),
      businessDate: movement.businessDate,
      type: movement.type,
      location: { id: movement.locationId, code: joined.locationCode, name: joined.locationName },
      batch: movement.batchId
        ? { id: movement.batchId, batchNo: joined.batchNo, expiryDate: joined.expiryDate }
        : null,
      qtyMilli: movement.qtyMilli,
      balanceMilli: movement.balanceAfterMilli,
      ...(withCost
        ? {
            unitCostPaisa: movement.unitCostPaisa,
            valuePaisa: lineAmount(paisa(movement.unitCostPaisa), magnitude),
          }
        : {}),
      ref: {
        type: movement.refType,
        id: movement.refId,
        number: numbers.get(`${movement.refType}:${movement.refId}`) ?? null,
      },
      createdBy:
        movement.createdBy && joined.userName
          ? { id: movement.createdBy, name: joined.userName }
          : null,
      note: movement.note,
      wentNegative: movement.wentNegative,
    };
  });
  return {
    total: totals.count,
    card: {
      variant,
      branch,
      openingMilli: totals.beforeMilli,
      closingMilli: totals.beforeMilli + totals.insideMilli,
      movements,
    },
  };
}

const OPENING_REF = "opening";

async function openingResult(
  context: AuthedContext,
  id: string,
): Promise<OpeningStockDto | undefined> {
  const movements = await stockRepository.movementsOfRef(db, OPENING_REF, id);
  const [first] = movements;
  if (!first) return undefined;
  if (!isBranchVisible(context, first.branchId)) {
    throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "Another document already has this id");
  }
  const value = movements.reduce(
    (sum, movement) => sum + lineAmount(paisa(movement.unitCostPaisa), milliQty(movement.qtyMilli)),
    0,
  );
  return {
    id,
    branch: await branchRef(db, first.branchId),
    businessDate: first.businessDate,
    lineCount: movements.length,
    ...(canSeeCost(context) ? { valuePaisa: value } : {}),
  };
}

/**
 * Opening stock of the acting branch (INV-10): each line comes in at its own cost and sets the
 * average like a first receipt. Idempotent on `id`.
 */
export async function postOpeningStock(
  context: AuthedContext,
  body: { id: string; businessDate?: string | undefined; lines: readonly OpeningStockLine[] },
): Promise<{ opening: OpeningStockDto; created: boolean }> {
  const branchId = resolveBranchId(context);
  const existing = await openingResult(context, body.id);
  if (existing) return { opening: existing, created: false };

  const businessDate = body.businessDate ?? businessDateOf(new Date());
  await db.transaction((tx) =>
    writeOpeningStock(tx, context, { id: body.id, branchId, businessDate, lines: body.lines }),
  );
  const opening = await openingResult(context, body.id);
  if (!opening) throw new Error("opening stock was posted but cannot be read back");
  return { opening, created: true };
}

/**
 * Posts opening stock as movements under one document id inside the caller's transaction, with
 * its audit row (`postOpeningStock`, and opening-stock imports with the import's id — INV-10).
 * Returns the value brought in.
 */
export async function writeOpeningStock(
  tx: Tx,
  context: AuthedContext,
  input: {
    readonly id: string;
    readonly branchId: string;
    readonly businessDate: string;
    readonly lines: readonly OpeningStockLine[];
    readonly reason?: string | null;
  },
): Promise<number> {
  const { branchId, businessDate } = input;
  const ref = { refType: OPENING_REF, refId: input.id, businessDate };
  await ledger.lockVariants(
    tx,
    branchId,
    input.lines.map((line) => line.variantId),
  );
  const locationIds = new Map<string | null, string>();
  let totalValue = paisa(0);
  for (const line of input.lines) {
    let locationId = locationIds.get(line.locationId);
    if (!locationId) {
      locationId = (await resolveLocation(tx, branchId, line.locationId)).id;
      locationIds.set(line.locationId, locationId);
    }
    const hasBatchData =
      line.batchNo !== null || line.expiryDate !== null || line.mrpPaisa !== null;
    const received = await ledger.receive(tx, context, {
      branchId,
      locationId,
      variantId: line.variantId,
      type: "opening",
      qtyMilli: line.qtyMilli,
      valuePaisa: lineAmount(paisa(line.unitCostPaisa), milliQty(line.qtyMilli)),
      newBatch: hasBatchData
        ? {
            batchNo: line.batchNo,
            expiryDate: line.expiryDate,
            manufactureDate: null,
            mrpPaisa: line.mrpPaisa,
          }
        : null,
      setLastCost: true,
      ref,
    });
    totalValue = addPaisa(totalValue, paisa(received.valuePaisa));
  }
  // ACC-02: goods the shop already had come into the books as the owner's capital.
  const lines = stockValueLines({
    valueOutPaisa: 0,
    valueInPaisa: totalValue,
    counterAccount: "capital",
    memo: "Opening stock",
  });
  if (lines.length > 0) {
    await posting.post(tx, context, {
      sourceType: "opening_stock",
      sourceId: input.id,
      businessDate,
      branchId,
      memo: "Opening stock",
      lines,
    });
  }
  await audit.record(tx, context, {
    action: "stock.opening_posted",
    entityType: "stock",
    entityId: input.id,
    branchId,
    after: { businessDate, lines: input.lines.length, valuePaisa: totalValue },
    reason: input.reason ?? null,
  });
  return totalValue;
}

/** An opening-stock row of an import file, as `imports/rows.ts` parses it. */
export interface OpeningRowInput {
  readonly rowNo: number;
  readonly sku: string | null;
  readonly barcode: string | null;
  readonly locationCode: string | null;
  readonly qtyMilli: number;
  readonly unitCostPaisa: number;
  readonly batchNo: string | null;
  readonly expiryDate: string | null;
  readonly mrpPaisa: number | null;
}

/**
 * Plans an opening-stock import for one branch (INV-10): finds each row's SKU (by SKU, else by
 * a unit barcode — a pack barcode would leave the quantity unclear) and location (by code; the
 * sales floor when empty), and checks whole pieces and expiry dates. Reads only.
 */
export async function planOpeningImport(
  database: DbOrTx,
  branchId: string,
  rows: readonly OpeningRowInput[],
): Promise<{
  lines: (OpeningStockLine & { readonly rowNo: number })[];
  errors: ImportRowError[];
  summary: Record<string, number>;
}> {
  const errors: ImportRowError[] = [];
  const { bySku, byBarcode } = await variantsForStock(
    database,
    rows.flatMap((row) => (row.sku ? [row.sku] : [])),
    rows.flatMap((row) => (row.barcode ? [row.barcode] : [])),
  );
  const branchLocations = await listLocations(database, { branchIds: [branchId], status: "all" });
  const locationByCode = new Map(branchLocations.map((row) => [row.code.toUpperCase(), row]));
  const defaultLocation = branchLocations.find((row) => row.isDefault);
  const today = businessDateOf(new Date());
  const lines: (OpeningStockLine & { readonly rowNo: number })[] = [];
  for (const row of rows) {
    const fail = (column: string, message: string) => {
      errors.push({ row: row.rowNo, column, message });
    };
    const bySkuFound = row.sku ? bySku.get(row.sku) : undefined;
    const byCodeFound = row.barcode ? byBarcode.get(row.barcode) : undefined;
    if (row.sku && !bySkuFound) {
      fail("sku", `There is no SKU ${row.sku}`);
      continue;
    }
    if (!row.sku && row.barcode && !byCodeFound) {
      fail("barcode", `No product has the barcode ${row.barcode}`);
      continue;
    }
    if (byCodeFound && byCodeFound.packQtyMilli !== MILLI) {
      fail("barcode", "This is the barcode of a pack; give the SKU or the unit barcode");
      continue;
    }
    if (bySkuFound && byCodeFound && bySkuFound.id !== byCodeFound.id) {
      fail("barcode", `The barcode belongs to SKU ${byCodeFound.sku}, not ${bySkuFound.sku}`);
      continue;
    }
    const variant = bySkuFound ?? byCodeFound;
    if (!variant) continue;
    if (variant.saleType === "piece" && row.qtyMilli % MILLI !== 0) {
      fail("qty", `${variant.sku} is counted in whole pieces`);
      continue;
    }
    if (variant.trackExpiry && row.expiryDate === null) {
      fail("expiry_date", `${variant.sku} needs an expiry date`);
      continue;
    }
    if (row.expiryDate !== null && isExpired(row.expiryDate, today)) {
      fail("expiry_date", "This batch has expired; record it with an expiry write-off instead");
      continue;
    }
    const location = row.locationCode ? locationByCode.get(row.locationCode) : defaultLocation;
    if (!location) {
      fail("location", `There is no location ${row.locationCode ?? ""} in this branch`);
      continue;
    }
    if (!location.isActive) {
      fail("location", `The location ${location.code} is deactivated`);
      continue;
    }
    lines.push({
      rowNo: row.rowNo,
      variantId: variant.id,
      locationId: location.id,
      qtyMilli: milliQty(row.qtyMilli),
      unitCostPaisa: paisa(row.unitCostPaisa),
      batchNo: row.batchNo,
      expiryDate: row.expiryDate,
      mrpPaisa: row.mrpPaisa === null ? null : paisa(row.mrpPaisa),
    });
  }
  return {
    lines,
    errors,
    summary: {
      lines: lines.length,
      variants: new Set(lines.map((line) => line.variantId)).size,
      locations: new Set(lines.map((line) => line.locationId)).size,
      valuePaisa: lines.reduce(
        (sum, line) => sum + lineAmount(line.unitCostPaisa, line.qtyMilli),
        0,
      ),
    },
  };
}

async function relocationDto(context: AuthedContext, id: string): Promise<RelocationDto> {
  const row = await stockRepository.findRelocation(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Stock move");
  const items = await stockRepository.relocationItems(db, id);
  const [branch, from, to, variants, createdBy] = await Promise.all([
    branchRef(db, row.branchId),
    resolveLocationRef(row.fromLocationId),
    resolveLocationRef(row.toLocationId),
    lineVariants(
      db,
      items.map(({ item }) => item.variantId),
    ),
    stockRepository.userName(db, row.createdBy),
  ]);
  return {
    id: row.id,
    branch,
    from,
    to,
    reason: row.reason,
    businessDate: row.businessDate,
    lines: items.map(({ item, batchNo, expiryDate }) => ({
      variant: requireLineVariant(variants, item.variantId),
      batch: item.batchId ? { id: item.batchId, batchNo, expiryDate } : null,
      qtyMilli: item.qtyMilli,
    })),
    createdBy,
    createdAt: row.createdAt.toISOString(),
  };
}

async function resolveLocationRef(locationId: string): Promise<LocationRefDto> {
  const row = await findLocation(db, locationId);
  if (!row) throw notFound("Location");
  return toLocationRef(row);
}

export function getRelocation(context: AuthedContext, id: string): Promise<RelocationDto> {
  return relocationDto(context, id);
}

/** Moves stock between two locations of the acting branch (INV-02). Idempotent on `id`. */
export async function relocate(
  context: AuthedContext,
  body: {
    id: string;
    fromLocationId: string;
    toLocationId: string;
    reason: string;
    lines: readonly { variantId: string; batchId: string | null; qtyMilli: number }[];
  },
): Promise<{ relocation: RelocationDto; created: boolean }> {
  const branchId = resolveBranchId(context);
  const existing = await stockRepository.findRelocation(db, body.id);
  if (existing) {
    if (!isBranchVisible(context, existing.branchId)) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "Another document already has this id");
    }
    return { relocation: await relocationDto(context, body.id), created: false };
  }
  const businessDate = businessDateOf(new Date());
  await db.transaction(async (tx) => {
    const from = await resolveLocation(tx, branchId, body.fromLocationId);
    const to = await resolveLocation(tx, branchId, body.toLocationId);
    await stockRepository.insertRelocation(
      tx,
      {
        id: body.id,
        branchId,
        fromLocationId: from.id,
        toLocationId: to.id,
        reason: body.reason,
        businessDate,
        createdBy: context.actor.id,
      },
      body.lines.map((line, index) => ({
        id: newId(),
        relocationId: body.id,
        lineNo: index + 1,
        variantId: line.variantId,
        batchId: line.batchId,
        qtyMilli: line.qtyMilli,
      })),
    );
    await ledger.lockVariants(
      tx,
      branchId,
      body.lines.map((line) => line.variantId),
    );
    for (const line of body.lines) {
      await ledger.relocate(tx, context, {
        branchId,
        fromLocationId: from.id,
        toLocationId: to.id,
        variantId: line.variantId,
        qtyMilli: line.qtyMilli,
        batchId: line.batchId,
        ref: { refType: "stock_relocation", refId: body.id, businessDate, note: body.reason },
      });
    }
    await audit.record(tx, context, {
      action: "stock.relocated",
      entityType: "stock_relocation",
      entityId: body.id,
      branchId,
      after: { from: from.code, to: to.code, lines: body.lines.length },
      reason: body.reason,
    });
  });
  return { relocation: await relocationDto(context, body.id), created: true };
}

const MAX_REPORTED_MISMATCHES = 200;

/**
 * Compares every cached level with the sum of its movements (docs/03-database.md §3.1) and the
 * branch totals with their levels. Reports only; it never corrects.
 */
export async function checkIntegrity(): Promise<StockIntegrityDto> {
  const [mismatches, checkedLevels, totalsOff] = await Promise.all([
    stockRepository.integrityMismatches(db, MAX_REPORTED_MISMATCHES),
    stockRepository.levelCount(db),
    stockRepository.onHandMismatchCount(db),
  ]);
  return {
    ok: mismatches.length === 0 && totalsOff === 0,
    checkedLevels,
    mismatches: mismatches.map((row) => ({
      variantId: row.variant_id,
      locationId: row.location_id,
      batchId: row.batch_id,
      levelMilli: Number(row.level_milli),
      movementsMilli: Number(row.movements_milli),
    })),
    checkedAt: new Date().toISOString(),
  };
}

/** The check on request (`stock.verify`); the result is audited. */
export async function verifyAndRecord(context: RequestContext): Promise<StockIntegrityDto> {
  const result = await checkIntegrity();
  await db.transaction((tx) =>
    audit.record(tx, context, {
      action: "stock.verified",
      entityType: "stock",
      entityId: null,
      after: {
        ok: result.ok,
        checkedLevels: result.checkedLevels,
        mismatches: result.mismatches.length,
      },
    }),
  );
  return result;
}
