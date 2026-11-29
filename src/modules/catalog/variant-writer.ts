import {
  gtinKind,
  inHouseEan13,
  isInHouseBarcode,
  MILLI,
  type BarcodeKind,
  type SaleType,
  type VariantInput,
} from "@supershop/shared";
import type { Tx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { duplicateError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import { fieldError } from "./common";
import { useActiveUnit } from "./units.service";
import * as variantsRepository from "./variants.repository";
import type { BarcodeRow, PackRow, VariantRow } from "./variants.repository";

/**
 * Writes new SKUs with their barcodes and packs (CAT-02, 03, 05). Used by product creation and by
 * "add variant"; the caller owns the transaction, holds the product lock and writes the audit row.
 */

export const GENERATED_SKU_PREFIX = "P";
const GENERATED_SKU_DIGITS = 6;

export function generatedSku(number: number): string {
  return `${GENERATED_SKU_PREFIX}${String(number).padStart(GENERATED_SKU_DIGITS, "0")}`;
}

/** The kind stored with a barcode: its GTIN family, in-house for the `04` range, else other. */
export function barcodeKindOf(code: string): BarcodeKind {
  if (isInHouseBarcode(code)) return "inhouse";
  return gtinKind(code) ?? "other";
}

/** Hands out in-house EAN-13 codes; takes the generation lock on first use. */
export class InHouseBarcodes {
  private next: number | null = null;

  constructor(private readonly tx: Tx) {}

  async issue(): Promise<string> {
    if (this.next === null) {
      await variantsRepository.lockCodeGeneration(this.tx);
      this.next = (await variantsRepository.maxInHouseSequence(this.tx)) + 1;
    }
    const code = inHouseEan13(this.next);
    this.next += 1;
    return code;
  }
}

/** Maps the unique constraints of SKUs, barcodes and packs to `409 DUPLICATE`. */
export function mapVariantUniqueViolation(error: unknown): never {
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "variants_sku_uq")) {
    throw duplicateError("sku", "Another product already uses this SKU");
  }
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "barcodes_code_active_uq")) {
    throw duplicateError("code", "Another product already uses this barcode");
  }
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "variant_packs_variant_unit_factor_uq")) {
    throw duplicateError("factorMilli", "This SKU already has a pack of this unit and size");
  }
  throw error;
}

export async function assertCodesFree(
  tx: Tx,
  codes: readonly { code: string; path: string }[],
): Promise<void> {
  const taken = await variantsRepository.activeBarcodesByCode(
    tx,
    codes.map((entry) => entry.code),
  );
  const first = codes.find((entry) => taken.some((row) => row.code === entry.code));
  if (first)
    throw duplicateError(first.path, `Barcode ${first.code} is already used by another SKU`);
}

export interface VariantTree {
  readonly variants: VariantRow[];
  readonly barcodes: BarcodeRow[];
  readonly packs: PackRow[];
}

export async function insertVariantTree(
  tx: Tx,
  context: AuthedContext,
  product: { readonly id: string; readonly baseUnitId: string; readonly saleType: SaleType },
  inputs: readonly VariantInput[],
  options: {
    /** Field path of variant `index` in the request body, e.g. `variants.0.` or an empty string. */
    readonly pathOf: (index: number) => string;
    readonly firstSortOrder: number;
    /** Which input becomes the product's default variant (-1 for none). */
    readonly defaultIndex: number;
  },
): Promise<VariantTree> {
  const now = new Date();
  const actorId = context.actor.id;

  // SKUs: the given ones must be free; the missing ones continue the P-series.
  const givenSkus = inputs.flatMap((input) => (input.sku === undefined ? [] : [input.sku]));
  const takenSkus = new Set(
    (await variantsRepository.takenSkus(tx, givenSkus)).map((row) => row.sku),
  );
  const clash = inputs.findIndex((input) => input.sku !== undefined && takenSkus.has(input.sku));
  if (clash >= 0) {
    throw duplicateError(`${options.pathOf(clash)}sku`, "Another product already uses this SKU");
  }
  let nextSkuNumber = 0;
  if (inputs.some((input) => input.sku === undefined)) {
    await variantsRepository.lockCodeGeneration(tx);
    nextSkuNumber = (await variantsRepository.maxGeneratedSkuNumber(tx)) + 1;
  }
  const reserved = new Set(givenSkus);
  const skus: string[] = [];
  for (const input of inputs) {
    if (input.sku !== undefined) {
      skus.push(input.sku);
      continue;
    }
    let sku = generatedSku(nextSkuNumber);
    while (reserved.has(sku)) {
      nextSkuNumber += 1;
      sku = generatedSku(nextSkuNumber);
    }
    nextSkuNumber += 1;
    reserved.add(sku);
    skus.push(sku);
  }

  // Printed barcodes (unit and pack level) must not belong to another SKU.
  await assertCodesFree(
    tx,
    inputs.flatMap((input, index) => [
      ...input.barcodes.flatMap((barcode, barcodeIndex) =>
        barcode.code === undefined
          ? []
          : [{ code: barcode.code, path: `${options.pathOf(index)}barcodes.${barcodeIndex}.code` }],
      ),
      ...input.packs.flatMap((pack, packIndex) =>
        pack.barcode === null
          ? []
          : [{ code: pack.barcode, path: `${options.pathOf(index)}packs.${packIndex}.barcode` }],
      ),
    ]),
  );

  const inHouse = new InHouseBarcodes(tx);
  const variantRows: Parameters<typeof variantsRepository.insertVariants>[1][number][] = [];
  const packRows: Parameters<typeof variantsRepository.insertPacks>[1][number][] = [];
  const barcodeRows: Parameters<typeof variantsRepository.insertBarcodes>[1][number][] = [];
  const stamp = { createdAt: now, updatedAt: now, createdBy: actorId, updatedBy: actorId };

  for (const [index, input] of inputs.entries()) {
    const path = options.pathOf(index);
    variantRows.push({
      id: input.id,
      productId: product.id,
      sku: skus[index] ?? generatedSku(nextSkuNumber),
      name: input.name,
      attributes: input.attributes,
      mrpPaisa: input.mrpPaisa,
      pricePaisa: input.pricePaisa,
      isDefault: index === options.defaultIndex,
      sortOrder: options.firstSortOrder + index,
      ...stamp,
    });

    const shapes = new Set<string>();
    const purchaseDefault = input.packs.findIndex((pack) => pack.isPurchaseDefault);
    for (const [packIndex, pack] of input.packs.entries()) {
      const packPath = `${path}packs.${packIndex}.`;
      if (pack.unitId === product.baseUnitId) {
        throw fieldError(`${packPath}unitId`, "A pack needs its own unit (carton, dozen …)");
      }
      if (product.saleType === "piece" && pack.factorMilli % MILLI !== 0) {
        throw fieldError(`${packPath}factorMilli`, "A pack holds whole pieces");
      }
      const shape = `${pack.unitId}:${pack.factorMilli}`;
      if (shapes.has(shape)) {
        throw fieldError(`${packPath}factorMilli`, "This pack is listed twice");
      }
      shapes.add(shape);
      await useActiveUnit(tx, pack.unitId, `${packPath}unitId`);
      packRows.push({
        id: pack.id,
        variantId: input.id,
        unitId: pack.unitId,
        factorMilli: pack.factorMilli,
        // Only one purchase default per SKU: the first one flagged.
        isPurchaseDefault: packIndex === purchaseDefault,
        ...stamp,
      });
      if (pack.barcode !== null) {
        barcodeRows.push({
          id: newId(),
          variantId: input.id,
          code: pack.barcode,
          kind: barcodeKindOf(pack.barcode),
          packQtyMilli: pack.factorMilli,
          packId: pack.id,
          isPrimary: false,
          ...stamp,
        });
      }
    }

    // One primary barcode per SKU: the one flagged, else the first.
    const flagged = input.barcodes.findIndex((barcode) => barcode.isPrimary);
    const primary = flagged >= 0 ? flagged : 0;
    for (const [barcodeIndex, barcode] of input.barcodes.entries()) {
      if (product.saleType === "piece" && barcode.packQtyMilli % MILLI !== 0) {
        throw fieldError(`${path}barcodes.${barcodeIndex}.packQtyMilli`, "Pieces are sold whole");
      }
      const code = barcode.code ?? (await inHouse.issue());
      barcodeRows.push({
        id: newId(),
        variantId: input.id,
        code,
        kind: barcode.code === undefined ? "inhouse" : barcodeKindOf(code),
        packQtyMilli: barcode.packQtyMilli,
        packId: null,
        isPrimary: barcodeIndex === primary,
        ...stamp,
      });
    }
  }

  const variants = await variantsRepository.insertVariants(tx, variantRows);
  const packs = await variantsRepository.insertPacks(tx, packRows);
  const barcodes = await variantsRepository.insertBarcodes(tx, barcodeRows);
  return { variants, barcodes, packs };
}

/** What the audit log keeps of new SKUs. */
export function treeSnapshot(tree: VariantTree) {
  return tree.variants.map((variant) => ({
    id: variant.id,
    sku: variant.sku,
    name: variant.name,
    mrpPaisa: variant.mrpPaisa,
    pricePaisa: variant.pricePaisa,
    isDefault: variant.isDefault,
    barcodes: tree.barcodes
      .filter((barcode) => barcode.variantId === variant.id)
      .map((barcode) => ({ code: barcode.code, packQtyMilli: barcode.packQtyMilli })),
    packs: tree.packs
      .filter((pack) => pack.variantId === variant.id)
      .map((pack) => ({ id: pack.id, unitId: pack.unitId, factorMilli: pack.factorMilli })),
  }));
}
