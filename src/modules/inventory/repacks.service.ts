/**
 * Repacking (CAT-10): a bulk SKU is turned into retail SKUs (a 50 kg sack into 1 kg packs). The
 * input leaves at its average cost and its whole value moves to the outputs, so normal wastage is
 * part of their cost; the wastage quantity is recorded (D-043). Posted at once, never edited.
 */
import {
  BUSINESS_RULES,
  MILLI,
  repackSplit,
  type RepackDto,
  type RepackLabelDto,
} from "@supershop/shared";
import { db } from "../../db/client";
import { AppError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { findBranch } from "../org/branches.repository";
import { get as getBusiness } from "../org/business.service";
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
  const labelUnits = await repacksRepository.unitsByIds(
    db,
    items.flatMap((item) => (item.labelNetUnitId ? [item.labelNetUnitId] : [])),
  );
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
          labelNet:
            item.labelNetMilli !== null && item.labelNetUnitId !== null
              ? {
                  qtyMilli: item.labelNetMilli,
                  unitCode: labelUnits.get(item.labelNetUnitId)?.code ?? "",
                }
              : null,
          batch: toBatchRef(batches, item.batchId),
          mrpPaisa: item.batchId ? (batches.get(item.batchId)?.mrpPaisa ?? null) : null,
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
  readonly mrpPaisa: number | null;
  readonly labelNet: { readonly qtyMilli: number; readonly unitId: string } | null;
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
    // The printed net quantity is a measure (kg, l…), never a count (CAT-25).
    if (output.labelNet !== null) {
      const unit = (await repacksRepository.unitsByIds(db, [output.labelNet.unitId])).get(
        output.labelNet.unitId,
      );
      if (!unit?.allowsFraction) {
        throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
          {
            path: `outputs.${index}.labelNet.unitId`,
            message: "Give the net quantity in a measure unit such as kg or litre",
          },
        ]);
      }
    }
    // A pack never carries an MRP below the price it is sold at (docs/07 §3.2).
    if (output.mrpPaisa !== null && variant.pricePaisa > output.mrpPaisa) {
      throw ruleError(
        BUSINESS_RULES.PRICE_ABOVE_MRP,
        `${variant.sku} sells for more than this MRP; lower the price first`,
        {
          field: `outputs.${index}.mrpPaisa`,
          pricePaisa: variant.pricePaisa,
          mrpPaisa: output.mrpPaisa,
        },
      );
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
            mrpPaisa: output.mrpPaisa,
          }
        : variant.trackExpiry && inherited
          ? {
              batchNo: inherited.batchNo,
              expiryDate: inherited.expiryDate,
              manufactureDate: inherited.manufactureDate,
              mrpPaisa: output.mrpPaisa,
            }
          : output.mrpPaisa !== null
            ? { batchNo: null, expiryDate: null, manufactureDate: null, mrpPaisa: output.mrpPaisa }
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
        labelNetMilli: output.labelNet?.qtyMilli ?? null,
        labelNetUnitId: output.labelNet?.unitId ?? null,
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

// ---------------------------------------------------------------------------------------------
// Labels (CAT-25)

function addDays(date: string, days: number): string {
  const at = new Date(`${date}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

/**
 * The labels of a repack's packs with the content the law requires: the product's registration
 * (BFSA) and its validity, net quantity, MRP (the batch's, else the SKU's), pack date, expiry date
 * (the batch's, else pack date + shelf life) and the packer (business and branch address).
 * Refused while anything is missing or the registration has expired on the pack date.
 */
export async function labels(context: AuthedContext, id: string): Promise<RepackLabelDto[]> {
  const row = await repacksRepository.findRepack(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Repack");
  const items = (await repacksRepository.itemsOf(db, [row.id])).filter(
    (item) => item.direction === "in",
  );
  const input = (await repacksRepository.itemsOf(db, [row.id])).find(
    (item) => item.direction === "out",
  );
  const [facts, batches, inputFacts, business, branch] = await Promise.all([
    repacksRepository.labelFacts(
      db,
      items.map((item) => item.variantId),
    ),
    batchInfos(
      db,
      items.map((item) => item.batchId),
    ),
    input ? repacksRepository.labelFacts(db, [input.variantId]) : new Map(),
    getBusiness(),
    findBranch(db, row.branchId),
  ]);
  const inputFact = input ? inputFacts.get(input.variantId) : undefined;
  // The content in the input's unit is a net quantity only when the input is measured.
  const inputUnit = inputFact && inputFact.saleType !== "piece" ? inputFact.unitCode : undefined;
  const labelUnits = await repacksRepository.unitsByIds(
    db,
    items.flatMap((item) => (item.labelNetUnitId ? [item.labelNetUnitId] : [])),
  );
  const packerName = business.legalName ?? business.name;
  const packerAddress = branch?.address ?? business.address;
  const missing: { lineNo: number; sku: string; missing: string[] }[] = [];
  const expired: { lineNo: number; sku: string; registrationValidUntil: string }[] = [];
  const result: RepackLabelDto[] = [];
  for (const item of items) {
    const fact = facts.get(item.variantId);
    if (!fact) throw notFound("Product");
    const batch = item.batchId ? batches.get(item.batchId) : undefined;
    const mrpPaisa = batch?.mrpPaisa ?? fact.mrpPaisa;
    const expiryDate =
      batch?.expiryDate ??
      (fact.shelfLifeDays !== null ? addDays(row.businessDate, fact.shelfLifeDays) : null);
    const piece = fact.saleType === "piece";
    const declared =
      item.labelNetMilli !== null && item.labelNetUnitId !== null
        ? {
            qtyMilli: item.labelNetMilli,
            unitCode: labelUnits.get(item.labelNetUnitId)?.code ?? "",
          }
        : undefined;
    const net =
      declared ??
      (piece
        ? { qtyMilli: item.contentMilli ?? 0, unitCode: inputUnit ?? "" }
        : { qtyMilli: item.qtyMilli, unitCode: fact.unitCode });
    const gaps = [
      ...(fact.bfsaNo === null ? ["registrationNo"] : []),
      ...(mrpPaisa === null ? ["mrpPaisa"] : []),
      ...(expiryDate === null ? ["expiryDate"] : []),
      ...(net.qtyMilli <= 0 || net.unitCode === "" ? ["netQuantity"] : []),
      ...(packerAddress === null ? ["packerAddress"] : []),
    ];
    if (gaps.length > 0) missing.push({ lineNo: item.lineNo, sku: fact.sku, missing: gaps });
    if (fact.bfsaValidUntil !== null && fact.bfsaValidUntil < row.businessDate) {
      expired.push({
        lineNo: item.lineNo,
        sku: fact.sku,
        registrationValidUntil: fact.bfsaValidUntil,
      });
    }
    if (gaps.length > 0 || mrpPaisa === null || expiryDate === null || fact.bfsaNo === null) {
      continue;
    }
    result.push({
      lineNo: item.lineNo,
      sku: fact.sku,
      productName: fact.productName,
      productNameBn: fact.productNameBn,
      variantName: fact.variantName,
      barcode: fact.barcode,
      netQuantity: net,
      mrpPaisa,
      packDate: row.businessDate,
      expiryDate,
      batchNo: batch?.batchNo ?? null,
      registrationNo: fact.bfsaNo,
      registrationValidUntil: fact.bfsaValidUntil,
      packer: { name: packerName, address: packerAddress ?? "" },
      copies: piece ? Math.trunc(item.qtyMilli / MILLI) : 1,
    });
  }
  if (expired.length > 0) {
    throw ruleError(
      BUSINESS_RULES.REGISTRATION_EXPIRED,
      "The registration of a product on this repack has expired; renew it before printing labels",
      { lines: expired },
    );
  }
  if (missing.length > 0) {
    throw ruleError(
      BUSINESS_RULES.LABEL_INCOMPLETE,
      "These labels would lack content the law requires; complete the products first",
      { lines: missing },
    );
  }
  return result;
}
