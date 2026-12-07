/**
 * The stock ledger: the only code that writes `stock_movements`, `stock_levels`, `stock_batches`
 * and `variant_costs` (docs/07-business-rules.md §7). Every function runs inside the caller's
 * transaction, so a document, its movements, its levels and its audit row commit together.
 *
 * Concurrency: each operation first locks the SKU's `variant_costs` row for the branch. Documents
 * with several lines should call `lockVariants()` up front so rows are locked in one order.
 */
import {
  addPaisa,
  allocateFefo,
  capitalisedShare,
  stockValue,
  formatQty,
  BUSINESS_RULES,
  isExpired,
  lineAmount,
  MILLI,
  milliQty,
  paisa,
  unitCostOf,
  weightedAverageCost,
  type StockMovementType,
  type StockOwnership,
} from "@supershop/shared";
import type { Tx } from "../../db/client";
import { AppError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { RequestContext } from "../../lib/request-context";
import * as binLedger from "../warehouse/bin-ledger.service";
import * as ledgerRepository from "./stock-ledger.repository";
import type { VariantCostRow } from "./stock-ledger.repository";

export type StockInType =
  | "opening"
  | "purchase"
  | "sale_return"
  | "transfer_in"
  | "adjustment"
  | "count"
  | "repack_in"
  | "production_in";

export type StockOutType =
  | "sale"
  | "purchase_return"
  | "transfer_out"
  | "adjustment"
  | "count"
  | "repack_out"
  | "destruction"
  | "production_out";

/** The document behind a movement. */
export interface MovementRef {
  readonly refType: string;
  readonly refId: string;
  readonly businessDate: string;
  readonly note?: string | null;
}

export interface NewBatchInput {
  readonly batchNo: string | null;
  readonly expiryDate: string | null;
  readonly manufactureDate: string | null;
  readonly mrpPaisa: number | null;
  /** SRM-09: a consignment supplier's goods (default: the shop's own). */
  readonly ownership?: StockOwnership;
  readonly consignmentSupplierId?: string | null;
}

export interface ReceiveInput {
  readonly branchId: string;
  readonly locationId: string;
  readonly variantId: string;
  readonly type: StockInType;
  /** Units coming in, free units included. */
  readonly qtyMilli: number;
  /**
   * What the units are worth in total (free units add nothing); `at_average` brings them in at
   * the current average cost and leaves the average unchanged (found stock, count gains).
   */
  readonly valuePaisa: number | "at_average";
  /** An existing batch of this SKU and branch to add to. */
  readonly batchId?: string | null;
  /** Creates a batch for the units (expiry-tracked SKUs need one with an expiry date). */
  readonly newBatch?: NewBatchInput | null;
  /** Purchases and opening stock also set the last cost. */
  readonly setLastCost?: boolean;
  readonly ref: MovementRef;
}

export interface ReceiveResult {
  readonly batchId: string | null;
  readonly unitCostPaisa: number;
  readonly valuePaisa: number;
  readonly avgCostPaisa: number;
  readonly onHandMilli: number;
}

export interface IssueInput {
  readonly branchId: string;
  readonly locationId: string;
  readonly variantId: string;
  readonly type: StockOutType;
  readonly qtyMilli: number;
  /** Take from this batch only; otherwise first-expiry-first-out over the location. */
  readonly batchId?: string | null;
  /** Only POS sales may pass true, and only when the branch setting allows (docs/07 §7.5). */
  readonly allowNegative?: boolean;
  /** Returns to the supplier, destruction and expiry write-offs may take expired batches. */
  readonly allowExpired?: boolean;
  /** SRM-09: first-expiry-first-out over the shop's own stock only (returns to own suppliers). */
  readonly ownStockOnly?: boolean;
  /**
   * SVC-05: an offline bill already sold recalled goods; take them as they were (the sale is
   * kept). Online, sales, repacks and production never take stock under an open recall.
   */
  readonly acceptRecalled?: boolean;
  readonly ref: MovementRef;
}

/** SVC-05 (D-182): stock-outs that may not take stock under an open recall. */
const RECALL_BLOCKED_OUT: readonly StockOutType[] = ["sale", "repack_out", "production_out"];

export interface IssuedPart {
  readonly batchId: string | null;
  readonly qtyMilli: number;
}

export interface IssueResult {
  readonly parts: readonly IssuedPart[];
  /** The average cost at which the units left. */
  readonly unitCostPaisa: number;
  readonly valuePaisa: number;
  readonly wentNegative: boolean;
  readonly onHandMilli: number;
}

export interface RelocateInput {
  readonly branchId: string;
  readonly fromLocationId: string;
  readonly toLocationId: string;
  readonly variantId: string;
  readonly qtyMilli: number;
  readonly batchId?: string | null;
  readonly ref: MovementRef;
}

const NO_BATCH = "none";
/** Sorts stock without a batch after every dated batch in first-expiry-first-out order. */
const NO_BATCH_RECEIVED_AT = "9999-12-31T00:00:00.000Z";

/** No document may be dated on or before the period lock (docs/07-business-rules.md §13). */
export async function assertPeriodOpen(tx: Tx, businessDate: string): Promise<void> {
  const lockDate = await ledgerRepository.periodLockDate(tx);
  if (lockDate !== null && businessDate <= lockDate) {
    throw ruleError(
      BUSINESS_RULES.PERIOD_LOCKED,
      `The books are closed up to ${lockDate}; use a date after it`,
      { periodLockDate: lockDate, businessDate },
    );
  }
}

/** Locks the cost rows of several SKUs of a branch in a fixed order (prevents deadlocks). */
export async function lockVariants(
  tx: Tx,
  branchId: string,
  variantIds: readonly string[],
): Promise<Map<string, VariantCostRow>> {
  const rows = new Map<string, VariantCostRow>();
  for (const variantId of [...new Set(variantIds)].sort()) {
    rows.set(variantId, await ledgerRepository.lockVariantCost(tx, variantId, branchId));
  }
  return rows;
}

function assertQuantity(qtyMilli: number): void {
  if (!Number.isSafeInteger(qtyMilli) || qtyMilli <= 0) {
    throw new AppError("VALIDATION_FAILED", "The quantity must be more than zero");
  }
}

async function loadVariant(tx: Tx, variantId: string, qtyMilli: number) {
  const variant = await ledgerRepository.findVariantForStock(tx, variantId);
  if (!variant) throw notFound("Product");
  if (variant.isBundle) {
    throw ruleError(
      BUSINESS_RULES.BUNDLE_NOT_STOCKED,
      `${variant.sku} is a bundle: its components are stocked, not the bundle`,
      { variantId, sku: variant.sku },
    );
  }
  if (variant.saleType === "piece" && qtyMilli % MILLI !== 0) {
    throw ruleError(BUSINESS_RULES.QTY_NOT_WHOLE, `${variant.sku} is counted in whole pieces`, {
      variantId,
      sku: variant.sku,
    });
  }
  return variant;
}

async function loadLocation(tx: Tx, locationId: string, branchId: string) {
  const location = await ledgerRepository.findLocation(tx, locationId);
  if (!location || location.branchId !== branchId) throw notFound("Location");
  if (!location.isActive) {
    throw ruleError(BUSINESS_RULES.LOCATION_INACTIVE, `Location ${location.code} is deactivated`, {
      locationId,
    });
  }
  return location;
}

async function loadBatch(tx: Tx, batchId: string, variantId: string, branchId: string) {
  const batch = await ledgerRepository.findBatch(tx, batchId);
  if (!batch || batch.variantId !== variantId || batch.branchId !== branchId) {
    throw notFound("Batch");
  }
  return batch;
}

interface MovementBase {
  readonly branchId: string;
  readonly variantId: string;
  readonly type: StockMovementType;
  readonly unitCostPaisa: number;
  readonly ref: MovementRef;
}

async function writeMovement(
  tx: Tx,
  context: RequestContext,
  base: MovementBase,
  line: {
    locationId: string;
    batchId: string | null;
    qtyMilli: number;
    balanceAfterMilli: number;
    wentNegative?: boolean;
  },
): Promise<void> {
  await ledgerRepository.insertMovement(tx, {
    id: newId(),
    createdAt: new Date(),
    branchId: base.branchId,
    locationId: line.locationId,
    variantId: base.variantId,
    batchId: line.batchId,
    type: base.type,
    qtyMilli: line.qtyMilli,
    unitCostPaisa: base.unitCostPaisa,
    balanceAfterMilli: line.balanceAfterMilli,
    wentNegative: line.wentNegative ?? false,
    refType: base.ref.refType,
    refId: base.ref.refId,
    businessDate: base.ref.businessDate,
    note: base.ref.note ?? null,
    createdBy: context.actor?.id ?? null,
  });
}

/**
 * Brings stock in and updates the weighted-average cost of the SKU in the branch:
 * `new_avg = (on_hand × old_avg + value) ÷ (on_hand + received)`, or the receipt's own unit cost
 * when nothing (or less than nothing) was on hand (docs/07 §7.2).
 */
export async function receive(
  tx: Tx,
  context: RequestContext,
  input: ReceiveInput,
): Promise<ReceiveResult> {
  assertQuantity(input.qtyMilli);
  if (input.batchId && input.newBatch) {
    throw new Error("receive(): give an existing batch or a new one, not both");
  }
  await assertPeriodOpen(tx, input.ref.businessDate);
  const variant = await loadVariant(tx, input.variantId, input.qtyMilli);
  await loadLocation(tx, input.locationId, input.branchId);
  const cost = await ledgerRepository.lockVariantCost(tx, input.variantId, input.branchId);
  // INV-11: buying or transferring in never takes the branch above its legal holding.
  if (input.type === "purchase" || input.type === "transfer_in") {
    const legalMax = await ledgerRepository.legalMaxOf(tx, input.variantId, input.branchId);
    if (legalMax !== null && cost.onHandMilli + input.qtyMilli > legalMax) {
      throw ruleError(
        BUSINESS_RULES.HOLDING_LIMIT,
        `${variant.sku}: this would hold ${formatQty(milliQty(cost.onHandMilli + input.qtyMilli))}, above the legal maximum of ${formatQty(milliQty(legalMax))}`,
        {
          variantId: input.variantId,
          sku: variant.sku,
          onHandMilli: cost.onHandMilli,
          incomingMilli: input.qtyMilli,
          legalMaxQtyMilli: legalMax,
        },
      );
    }
  }

  const atAverage = input.valuePaisa === "at_average";
  const valuePaisa =
    input.valuePaisa === "at_average"
      ? lineAmount(paisa(cost.avgCostPaisa), milliQty(input.qtyMilli))
      : input.valuePaisa;
  if (!Number.isSafeInteger(valuePaisa) || valuePaisa < 0) {
    throw new AppError("VALIDATION_FAILED", "The value of received stock cannot be negative");
  }
  const unitCostPaisa = atAverage ? cost.avgCostPaisa : unitCostOf(valuePaisa, input.qtyMilli);

  let batchId: string | null = null;
  if (input.batchId) {
    batchId = (await loadBatch(tx, input.batchId, input.variantId, input.branchId)).id;
  } else if (input.newBatch) {
    if (variant.trackExpiry && input.newBatch.expiryDate === null) {
      throw ruleError(BUSINESS_RULES.EXPIRY_REQUIRED, `${variant.sku} needs an expiry date`, {
        variantId: input.variantId,
        sku: variant.sku,
      });
    }
    const batch = await ledgerRepository.insertBatch(tx, {
      id: newId(),
      variantId: input.variantId,
      branchId: input.branchId,
      ...input.newBatch,
      costPaisa: unitCostPaisa,
      receivedAt: new Date(),
      sourceType: input.ref.refType,
      sourceId: input.ref.refId,
      createdBy: context.actor?.id ?? null,
    });
    batchId = batch.id;
  } else if (variant.trackExpiry) {
    throw ruleError(BUSINESS_RULES.EXPIRY_REQUIRED, `${variant.sku} needs an expiry date`, {
      variantId: input.variantId,
      sku: variant.sku,
    });
  }

  const avgCostPaisa = atAverage
    ? cost.avgCostPaisa
    : weightedAverageCost({
        onHandMilli: cost.onHandMilli,
        avgCostPaisa: cost.avgCostPaisa,
        receivedMilli: input.qtyMilli,
        receivedValuePaisa: valuePaisa,
      });
  const onHandMilli = cost.onHandMilli + input.qtyMilli;

  await ledgerRepository.addToLevel(
    tx,
    {
      branchId: input.branchId,
      variantId: input.variantId,
      locationId: input.locationId,
      batchId,
    },
    input.qtyMilli,
  );
  await ledgerRepository.updateVariantCost(tx, cost.id, {
    avgCostPaisa,
    lastCostPaisa: input.setLastCost ? unitCostPaisa : cost.lastCostPaisa,
    onHandMilli,
  });
  await writeMovement(
    tx,
    context,
    {
      branchId: input.branchId,
      variantId: input.variantId,
      type: input.type,
      unitCostPaisa,
      ref: input.ref,
    },
    {
      locationId: input.locationId,
      batchId,
      qtyMilli: input.qtyMilli,
      balanceAfterMilli: onHandMilli,
    },
  );
  return { batchId, unitCostPaisa, valuePaisa, avgCostPaisa, onHandMilli };
}

interface Take {
  readonly batchId: string | null;
  readonly qtyMilli: number;
}

/** Chooses what to take from a location: one batch, or first-expiry-first-out over its stock. */
async function planIssue(
  tx: Tx,
  input: {
    variantId: string;
    branchId: string;
    locationId: string;
    qtyMilli: number;
    batchId?: string | null | undefined;
    allowNegative: boolean;
    allowExpired: boolean;
    ownStockOnly?: boolean | undefined;
    blockRecalled: boolean;
    today: string;
    sku: string;
  },
): Promise<Take[]> {
  const recalled = async (batchId: string | null) => {
    const numbers = await ledgerRepository.recallsBlocking(tx, input.variantId, batchId);
    return ruleError(
      BUSINESS_RULES.BATCH_RECALLED,
      `${input.sku} is under product recall ${numbers.join(", ")}: it may not be sold`,
      { variantId: input.variantId, sku: input.sku, batchId, recalls: numbers },
    );
  };
  const insufficient = (availableMilli: number) =>
    ruleError(BUSINESS_RULES.NEGATIVE_STOCK, `Not enough stock of ${input.sku}`, {
      variantId: input.variantId,
      sku: input.sku,
      locationId: input.locationId,
      requestedMilli: input.qtyMilli,
      availableMilli,
    });

  if (input.batchId) {
    const batch = await loadBatch(tx, input.batchId, input.variantId, input.branchId);
    if (!input.allowExpired && isExpired(batch.expiryDate, input.today)) {
      throw ruleError(BUSINESS_RULES.BATCH_EXPIRED, `This batch of ${input.sku} has expired`, {
        variantId: input.variantId,
        batchId: batch.id,
        expiryDate: batch.expiryDate,
      });
    }
    if (
      input.blockRecalled &&
      (await ledgerRepository.recallsBlocking(tx, input.variantId, batch.id)).length > 0
    ) {
      throw await recalled(batch.id);
    }
    const available = await ledgerRepository.levelQty(tx, {
      variantId: input.variantId,
      locationId: input.locationId,
      batchId: batch.id,
    });
    if (available < input.qtyMilli && !input.allowNegative) throw insufficient(available);
    return [{ batchId: batch.id, qtyMilli: input.qtyMilli }];
  }

  const allLevels = await ledgerRepository.positiveLevels(
    tx,
    input.variantId,
    input.locationId,
    input.ownStockOnly === true,
  );
  const levels = input.blockRecalled ? allLevels.filter((level) => !level.recalled) : allLevels;
  const blocked = allLevels.find((level) => level.recalled);
  const { allocations, shortMilli } = allocateFefo(
    levels.map((level) => ({
      batchId: level.batchId ?? NO_BATCH,
      expiryDate: level.expiryDate,
      receivedAt: level.receivedAt?.toISOString() ?? NO_BATCH_RECEIVED_AT,
      qtyMilli: milliQty(level.qtyMilli),
    })),
    input.qtyMilli,
    { today: input.today, allowExpired: input.allowExpired },
  );
  const takes: Take[] = allocations.map((allocation) => ({
    batchId: allocation.batchId === NO_BATCH ? null : allocation.batchId,
    qtyMilli: allocation.qtyMilli,
  }));
  if (shortMilli === 0) return takes;
  // Recalled stock is on the shelf: the sale is refused, never booked short against it.
  if (input.blockRecalled && blocked) throw await recalled(blocked.batchId);

  if (!input.allowNegative) {
    const sellable = input.qtyMilli - shortMilli;
    const expired = levels
      .filter((level) => isExpired(level.expiryDate, input.today))
      .reduce((sum, level) => sum + level.qtyMilli, 0);
    if (!input.allowExpired && expired > 0) {
      throw ruleError(
        BUSINESS_RULES.BATCH_EXPIRED,
        `The remaining stock of ${input.sku} has expired`,
        {
          variantId: input.variantId,
          sku: input.sku,
          requestedMilli: input.qtyMilli,
          availableMilli: sellable,
          expiredMilli: expired,
        },
      );
    }
    throw insufficient(sellable);
  }
  // The shortfall is booked against stock without a batch; it shows as a negative level until
  // the missing receipt is entered, and the movement is flagged for review.
  const unbatched = takes.find((take) => take.batchId === null);
  if (unbatched) {
    return takes.map((take) =>
      take === unbatched ? { batchId: null, qtyMilli: take.qtyMilli + shortMilli } : take,
    );
  }
  return [...takes, { batchId: null, qtyMilli: shortMilli }];
}

/**
 * FIN-01 (D-138): adds value to stock already on hand without moving it — a landed cost billed
 * after the receipt. The units still on hand, at most the units the charge came with, carry
 * their share into the average cost; the caller books the rest to cost of goods sold. No
 * movement row: quantities do not change, and the landed cost lines record the value.
 */
export async function revalue(
  tx: Tx,
  input: {
    readonly branchId: string;
    readonly variantId: string;
    readonly valuePaisa: number;
    readonly receivedMilli: number;
  },
): Promise<{ capitalisedPaisa: number; avgCostPaisa: number }> {
  const cost = await ledgerRepository.lockVariantCost(tx, input.variantId, input.branchId);
  const { capitalisedPaisa } = capitalisedShare(
    input.valuePaisa,
    input.receivedMilli,
    cost.onHandMilli,
  );
  if (capitalisedPaisa === 0) return { capitalisedPaisa: 0, avgCostPaisa: cost.avgCostPaisa };
  const avgCostPaisa = unitCostOf(
    addPaisa(stockValue(cost.onHandMilli, cost.avgCostPaisa), capitalisedPaisa),
    cost.onHandMilli,
  );
  await ledgerRepository.updateVariantCost(tx, cost.id, {
    avgCostPaisa,
    lastCostPaisa: cost.lastCostPaisa,
    onHandMilli: cost.onHandMilli,
  });
  return { capitalisedPaisa, avgCostPaisa };
}

/**
 * Takes stock out at the current average cost (which does not change). Back-office documents
 * never go negative; a POS sale may, when the caller passes `allowNegative`.
 */
export async function issue(
  tx: Tx,
  context: RequestContext,
  input: IssueInput,
): Promise<IssueResult> {
  assertQuantity(input.qtyMilli);
  await assertPeriodOpen(tx, input.ref.businessDate);
  const variant = await loadVariant(tx, input.variantId, input.qtyMilli);
  await loadLocation(tx, input.locationId, input.branchId);
  const cost = await ledgerRepository.lockVariantCost(tx, input.variantId, input.branchId);

  const takes = await planIssue(tx, {
    variantId: input.variantId,
    branchId: input.branchId,
    locationId: input.locationId,
    qtyMilli: input.qtyMilli,
    batchId: input.batchId,
    allowNegative: input.allowNegative === true,
    allowExpired: input.allowExpired === true,
    ownStockOnly: input.ownStockOnly,
    blockRecalled: RECALL_BLOCKED_OUT.includes(input.type) && input.acceptRecalled !== true,
    today: input.ref.businessDate,
    sku: variant.sku,
  });

  let onHandMilli = cost.onHandMilli;
  let wentNegative = false;
  const base: MovementBase = {
    branchId: input.branchId,
    variantId: input.variantId,
    type: input.type,
    unitCostPaisa: cost.avgCostPaisa,
    ref: input.ref,
  };
  for (const take of takes) {
    const levelAfter = await ledgerRepository.addToLevel(
      tx,
      {
        branchId: input.branchId,
        variantId: input.variantId,
        locationId: input.locationId,
        batchId: take.batchId,
      },
      -take.qtyMilli,
    );
    // WMS-02: the location's bins never hold more than the location.
    await binLedger.trimToLevel(tx, context, {
      locationId: input.locationId,
      variantId: input.variantId,
      batchId: take.batchId,
      levelAfterMilli: levelAfter,
      ref: input.ref,
    });
    onHandMilli -= take.qtyMilli;
    const negative = levelAfter < 0;
    wentNegative ||= negative;
    await writeMovement(tx, context, base, {
      locationId: input.locationId,
      batchId: take.batchId,
      qtyMilli: -take.qtyMilli,
      balanceAfterMilli: onHandMilli,
      wentNegative: negative,
    });
  }
  await ledgerRepository.updateVariantCost(tx, cost.id, {
    avgCostPaisa: cost.avgCostPaisa,
    lastCostPaisa: cost.lastCostPaisa,
    onHandMilli,
  });
  return {
    parts: takes,
    unitCostPaisa: cost.avgCostPaisa,
    valuePaisa: lineAmount(paisa(cost.avgCostPaisa), milliQty(input.qtyMilli)),
    wentNegative,
    onHandMilli,
  };
}

/**
 * Moves stock between two locations of one branch (INV-02). Branch stock and cost do not change;
 * expired batches may be moved (to the damaged-goods location, for example).
 */
export async function relocate(
  tx: Tx,
  context: RequestContext,
  input: RelocateInput,
): Promise<{ parts: readonly IssuedPart[] }> {
  assertQuantity(input.qtyMilli);
  if (input.fromLocationId === input.toLocationId) {
    throw new AppError("VALIDATION_FAILED", "Choose two different locations");
  }
  await assertPeriodOpen(tx, input.ref.businessDate);
  const variant = await loadVariant(tx, input.variantId, input.qtyMilli);
  await loadLocation(tx, input.fromLocationId, input.branchId);
  await loadLocation(tx, input.toLocationId, input.branchId);
  const cost = await ledgerRepository.lockVariantCost(tx, input.variantId, input.branchId);

  const takes = await planIssue(tx, {
    variantId: input.variantId,
    branchId: input.branchId,
    locationId: input.fromLocationId,
    qtyMilli: input.qtyMilli,
    batchId: input.batchId,
    allowNegative: false,
    allowExpired: true,
    blockRecalled: false,
    today: input.ref.businessDate,
    sku: variant.sku,
  });
  const base: MovementBase = {
    branchId: input.branchId,
    variantId: input.variantId,
    type: "relocation",
    unitCostPaisa: cost.avgCostPaisa,
    ref: input.ref,
  };
  for (const take of takes) {
    const key = { branchId: input.branchId, variantId: input.variantId, batchId: take.batchId };
    const fromLevelAfter = await ledgerRepository.addToLevel(
      tx,
      { ...key, locationId: input.fromLocationId },
      -take.qtyMilli,
    );
    await binLedger.trimToLevel(tx, context, {
      locationId: input.fromLocationId,
      variantId: input.variantId,
      batchId: take.batchId,
      levelAfterMilli: fromLevelAfter,
      ref: input.ref,
    });
    await writeMovement(tx, context, base, {
      locationId: input.fromLocationId,
      batchId: take.batchId,
      qtyMilli: -take.qtyMilli,
      balanceAfterMilli: cost.onHandMilli - take.qtyMilli,
    });
    await ledgerRepository.addToLevel(
      tx,
      { ...key, locationId: input.toLocationId },
      take.qtyMilli,
    );
    await writeMovement(tx, context, base, {
      locationId: input.toLocationId,
      batchId: take.batchId,
      qtyMilli: take.qtyMilli,
      balanceAfterMilli: cost.onHandMilli,
    });
  }
  return { parts: takes };
}
