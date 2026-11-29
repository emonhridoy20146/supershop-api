/**
 * Repacking (CAT-10): a bulk SKU is turned into retail SKUs (a 50 kg sack into 1 kg packs). The
 * input leaves at its average cost and its whole value moves to the outputs, so normal wastage is
 * part of their cost; the wastage quantity is recorded (D-043). Posted at once, never edited.
 */
import { BUSINESS_RULES, repackSplit, type RepackDto } from "@supershop/shared";
import { db } from "../../db/client";
import { AppError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { issueNumber } from "../org/number-series.service";
import {
  assertWholeQty,
  batchInfos,
  canSeeCost,
  idTaken,
  listScope,
  locationRefs,
  requireStockVariant,
  stockVariants,
  toBatchRef,
  today,
  userRefs,
} from "./doc-support";
import { resolveLocation } from "./locations.service";
import * as repacksRepository from "./repacks.repository";
import type { RepackItemRow, RepackRow } from "./repacks.repository";
import {
  branchRefs,
  isBranchVisible,
  lineVariants,
  requireLineVariant,
  resolveBranchId,
} from "./scope";
import * as ledger from "./stock-ledger.service";

const REF_TYPE = "repack";

async function toDtos(context: AuthedContext, rows: readonly RepackRow[]): Promise<RepackDto[]> {
  const items = await repacksRepository.itemsOf(
    db,
    rows.map((row) => row.id),
  );
  const [branches, location, variants, batches, user] = await Promise.all([
    branchRefs(
      db,
      rows.map((row) => row.branchId),
    ),
    locationRefs(
      db,
      rows.map((row) => row.locationId),
    ),
    lineVariants(
      db,
      items.map((item) => item.variantId),
    ),
    batchInfos(
      db,
      items.map((item) => item.batchId),
    ),
    userRefs(
      db,
      rows.map((row) => row.createdBy),
    ),
  ]);
  const withCost = canSeeCost(context);
  const byRepack = new Map<string, RepackItemRow[]>();
  for (const item of items) {
    const list = byRepack.get(item.repackId) ?? [];
    list.push(item);
    byRepack.set(item.repackId, list);
  }
  return rows.map((row) => {
    const branch = branches.get(row.branchId);
    const own = byRepack.get(row.id) ?? [];
    const input = own.find((item) => item.direction === "out");
    if (!branch || !input) throw notFound("Repack");
    return {
      id: row.id,
      number: row.number,
      branch,
      businessDate: row.businessDate,
      location: location(row.locationId),
      input: {
        variant: requireLineVariant(variants, input.variantId),
        batch: toBatchRef(batches, input.batchId),
        qtyMilli: input.qtyMilli,
        ...(withCost ? { valuePaisa: input.valuePaisa } : {}),
      },
      outputs: own
        .filter((item) => item.direction === "in")
        .map((item) => ({
          variant: requireLineVariant(variants, item.variantId),
          qtyMilli: item.qtyMilli,
          contentMilli: item.contentMilli ?? 0,
          batch: toBatchRef(batches, item.batchId),
          ...(withCost ? { unitCostPaisa: item.unitCostPaisa, valuePaisa: item.valuePaisa } : {}),
        })),
      wastageMilli: row.wastageMilli,
      notes: row.notes,
      createdBy: user(row.createdBy),
      createdAt: row.createdAt.toISOString(),
    };
  });
}

async function reload(context: AuthedContext, id: string): Promise<RepackDto> {
  const row = await repacksRepository.findRepack(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Repack");
  const [dto] = await toDtos(context, [row]);
  if (!dto) throw notFound("Repack");
  return dto;
}

export async function list(
  context: AuthedContext,
  query: Omit<repacksRepository.RepackListFilters, "branchIds"> & {
    branchId?: string | undefined;
  },
): Promise<{ rows: RepackDto[]; total: number }> {
  const { branchId, ...filters } = query;
  const result = await repacksRepository.listRepacks(db, {
    ...filters,
    branchIds: listScope(context, branchId ?? context.branchId ?? undefined),
  });
  return { rows: await toDtos(context, result.rows), total: result.total };
}

export function get(context: AuthedContext, id: string): Promise<RepackDto> {
  return reload(context, id);
}

interface RepackOutput {
  readonly variantId: string;
  readonly qtyMilli: number;
  readonly contentMilli: number;
  readonly batchNo: string | null;
  readonly expiryDate: string | null;
}

/** What the outputs use of the input, before any stock moves. */
function splitOrRefuse(
  inputQtyMilli: number,
  inputValuePaisa: number,
  outputs: readonly RepackOutput[],
) {
  try {
    return repackSplit({ inputQtyMilli, inputValuePaisa, outputs });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    if (error.message.includes("more than the input")) {
      throw ruleError(
        BUSINESS_RULES.REPACK_EXCEEDS_INPUT,
        "The outputs need more than the input quantity",
        { inputMilli: inputQtyMilli },
      );
    }
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "outputs", message: "An output is too small to use any of the input" },
    ]);
  }
}

/**
 * Posts a repack in the acting branch: the input leaves as `repack_out` at the average cost, the
 * outputs come in as `repack_in` carrying its whole value. Idempotent on `id`.
 */
export async function create(
  context: AuthedContext,
  body: {
    id: string;
    locationId: string | null;
    input: { variantId: string; batchId: string | null; qtyMilli: number };
    outputs: readonly RepackOutput[];
    notes: string | null;
  },
): Promise<{ repack: RepackDto; created: boolean }> {
  const branchId = resolveBranchId(context);
  const existing = await repacksRepository.findRepack(db, body.id);
  if (existing) {
    if (!isBranchVisible(context, existing.branchId)) throw idTaken();
    return { repack: await reload(context, body.id), created: false };
  }
  const variantIds = [body.input.variantId, ...body.outputs.map((output) => output.variantId)];
  const variants = await stockVariants(db, variantIds);
  const inputVariant = requireStockVariant(variants, body.input.variantId);
  assertWholeQty(inputVariant, body.input.qtyMilli);
  for (const [index, output] of body.outputs.entries()) {
    const variant = requireStockVariant(variants, output.variantId);
    assertWholeQty(variant, output.qtyMilli);
    // The catalogue knows three dimensions (piece, weight, volume). Packs sold by the piece can
    // be made from anything; goods sold loose must be measured the way the input is.
    if (variant.saleType !== "piece" && variant.saleType !== inputVariant.saleType) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        {
          path: `outputs.${index}.variantId`,
          message: `${variant.sku} is sold by ${variant.saleType}; ${inputVariant.sku} is not`,
        },
      ]);
    }
  }
  // Refuse an impossible split before any stock is touched (the value does not matter here).
  splitOrRefuse(body.input.qtyMilli, 0, body.outputs);

  const businessDate = today();
  await db.transaction(async (tx) => {
    const location = await resolveLocation(tx, branchId, body.locationId);
    const number = await issueNumber(tx, { branchId, docType: "repack", businessDate });
    await ledger.lockVariants(tx, branchId, variantIds);
    const ref = { refType: REF_TYPE, refId: body.id, businessDate, note: body.notes };
    const issued = await ledger.issue(tx, context, {
      branchId,
      locationId: location.id,
      variantId: body.input.variantId,
      type: "repack_out",
      qtyMilli: body.input.qtyMilli,
      batchId: body.input.batchId,
      ref,
    });
    const split = splitOrRefuse(body.input.qtyMilli, issued.valuePaisa, body.outputs);
    // Dated outputs without their own date take the input's: the earliest among the batches used.
    const inputBatches = await batchInfos(
      tx,
      issued.parts.map((part) => part.batchId),
    );
    const [inherited] = [...inputBatches.values()]
      .filter((batch) => batch.expiryDate !== null)
      .sort((a, b) => ((a.expiryDate ?? "") < (b.expiryDate ?? "") ? -1 : 1));
    const [onlyPart] = issued.parts;
    const items: repacksRepository.NewRepackItem[] = [
      {
        id: newId(),
        repackId: body.id,
        lineNo: 1,
        direction: "out",
        variantId: body.input.variantId,
        batchId:
          body.input.batchId ?? (issued.parts.length === 1 ? (onlyPart?.batchId ?? null) : null),
        qtyMilli: body.input.qtyMilli,
        contentMilli: null,
        unitCostPaisa: issued.unitCostPaisa,
        valuePaisa: issued.valuePaisa,
      },
    ];
    for (const [index, output] of body.outputs.entries()) {
      const variant = requireStockVariant(variants, output.variantId);
      const ownBatch = output.batchNo !== null || output.expiryDate !== null;
      const newBatch = ownBatch
        ? {
            batchNo: output.batchNo,
            expiryDate: output.expiryDate,
            manufactureDate: null,
            mrpPaisa: null,
          }
        : variant.trackExpiry && inherited
          ? {
              batchNo: inherited.batchNo,
              expiryDate: inherited.expiryDate,
              manufactureDate: inherited.manufactureDate,
              mrpPaisa: null,
            }
          : null;
      const valuePaisa = split.values[index] ?? 0;
      const received = await ledger.receive(tx, context, {
        branchId,
        locationId: location.id,
        variantId: output.variantId,
        type: "repack_in",
        qtyMilli: output.qtyMilli,
        valuePaisa,
        newBatch,
        ref,
      });
      items.push({
        id: newId(),
        repackId: body.id,
        lineNo: index + 2,
        direction: "in",
        variantId: output.variantId,
        batchId: received.batchId,
        qtyMilli: output.qtyMilli,
        contentMilli: output.contentMilli,
        unitCostPaisa: received.unitCostPaisa,
        valuePaisa,
      });
    }
    await repacksRepository.insertRepack(
      tx,
      {
        id: body.id,
        branchId,
        number,
        businessDate,
        locationId: location.id,
        wastageMilli: split.wastageMilli,
        notes: body.notes,
        createdBy: context.actor.id,
      },
      items,
    );
    await audit.record(tx, context, {
      action: "repack.posted",
      entityType: "repack",
      entityId: body.id,
      branchId,
      after: {
        number,
        location: location.code,
        inputVariantId: body.input.variantId,
        inputMilli: body.input.qtyMilli,
        valuePaisa: issued.valuePaisa,
        outputs: body.outputs.length,
        wastageMilli: split.wastageMilli,
      },
    });
  });
  return { repack: await reload(context, body.id), created: true };
}
