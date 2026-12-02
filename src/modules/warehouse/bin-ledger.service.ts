/**
 * The bin ledger (WMS-02): the only code that writes `bin_movements` and `bin_stock`. Bin stock is
 * a split of a location's stock (`stock_levels`) into bins; what is in no bin is the location's
 * "unbinned" stock, waiting for put-away. The rule kept here: for every location, SKU and batch,
 * the bins never hold more than the location does.
 *
 * Runs inside the caller's transaction, after it has taken the SKU's stock lock
 * (`lockVariants`), so bin changes of one SKU in one branch run one after another.
 */
import { BUSINESS_RULES, formatQty, milliQty } from "@supershop/shared";
import type { Tx } from "../../db/client";
import { ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { RequestContext } from "../../lib/request-context";
import * as binRepository from "./bin-ledger.repository";
import type { BinStockKey } from "./bin-ledger.repository";

export interface BinRef {
  readonly refType: string;
  readonly refId: string;
}

/**
 * Adds (or, negative, takes) units to a bin and writes the movement. Refuses to take more than
 * the bin holds; capacity is the caller's check (`assertBinCapacity`).
 */
export async function changeBinStock(
  tx: Tx,
  context: RequestContext,
  input: BinStockKey & { binId: string; binCode: string; qtyMilli: number; ref: BinRef },
): Promise<number> {
  if (input.qtyMilli === 0) return 0;
  const row = await binRepository.lockBinStock(tx, input.binId, input);
  const after = row.qtyMilli + input.qtyMilli;
  if (after < 0) {
    throw ruleError(
      BUSINESS_RULES.BIN_STOCK_SHORT,
      `Bin ${input.binCode} holds only ${formatQty(milliQty(row.qtyMilli))}`,
      { binId: input.binId, variantId: input.variantId, availableMilli: row.qtyMilli },
    );
  }
  await binRepository.setBinStock(tx, row.id, after);
  await binRepository.insertBinMovement(tx, {
    id: newId(),
    binId: input.binId,
    variantId: input.variantId,
    batchId: input.batchId,
    qtyMilli: input.qtyMilli,
    refType: input.ref.refType,
    refId: input.ref.refId,
    at: new Date(),
    createdBy: context.actor?.id ?? null,
  });
  return after;
}

/**
 * After stock left a location (a sale, transfer, adjustment, relocation…) without naming a bin:
 * if the bins now hold more than the location, takes the excess out of them — pickable bins
 * first — with movements against the same document. A location without bins costs one query.
 */
export async function trimToLevel(
  tx: Tx,
  context: RequestContext,
  input: BinStockKey & { locationId: string; levelAfterMilli: number; ref: BinRef },
): Promise<void> {
  const binned = await binRepository.binnedQty(tx, input.locationId, input);
  let excess = binned - Math.max(input.levelAfterMilli, 0);
  if (excess <= 0) return;
  for (const holding of await binRepository.holdingBins(tx, input.locationId, input)) {
    if (excess <= 0) break;
    const take = Math.min(excess, holding.qtyMilli);
    await changeBinStock(tx, context, {
      binId: holding.binId,
      binCode: holding.code,
      variantId: input.variantId,
      batchId: input.batchId,
      qtyMilli: -take,
      ref: input.ref,
    });
    excess -= take;
  }
}

/** Refuses a put-away that would take a bin over its capacity. */
export async function assertBinCapacity(
  tx: Tx,
  bin: { id: string; code: string; capacityMilli: number | null },
  addMilli: number,
): Promise<void> {
  if (bin.capacityMilli === null) return;
  const used = await binRepository.binUsedQty(tx, bin.id);
  if (used + addMilli > bin.capacityMilli) {
    throw ruleError(
      BUSINESS_RULES.BIN_CAPACITY_EXCEEDED,
      `Bin ${bin.code} has room for ${formatQty(milliQty(Math.max(bin.capacityMilli - used, 0)))} more`,
      { binId: bin.id, capacityMilli: bin.capacityMilli, usedMilli: used },
    );
  }
}

/** Refuses to bin more of a SKU and batch than the location holds outside its bins. */
export async function assertUnbinned(
  tx: Tx,
  input: BinStockKey & { locationId: string; locationLevelMilli: number; qtyMilli: number },
): Promise<void> {
  const binned = await binRepository.binnedQty(tx, input.locationId, input);
  const unbinned = input.locationLevelMilli - binned;
  if (input.qtyMilli > unbinned) {
    throw ruleError(
      BUSINESS_RULES.BIN_STOCK_SHORT,
      `Only ${formatQty(milliQty(Math.max(unbinned, 0)))} of it is waiting outside the bins`,
      { variantId: input.variantId, availableMilli: Math.max(unbinned, 0) },
    );
  }
}
