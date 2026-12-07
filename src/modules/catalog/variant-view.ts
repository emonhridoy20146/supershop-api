import type { BarcodeDto, PackDto, VariantBranchDto, VariantDto } from "@supershop/shared";
import { db, type DbOrTx } from "../../db/client";
import type { AuthedContext } from "../../lib/request-context";
import { branchGroupPrices } from "../pricing/price-groups.service";
import * as variantsRepository from "./variants.repository";
import type { BarcodeRow, VariantBranchRow, VariantRow } from "./variants.repository";

/**
 * DTO mappers of SKUs. Cost fields leave the API only for callers with `cost.view`, and branch
 * fields (override, stock levels, on-hand) only when the request names a branch (`X-Branch-Id`).
 */

export function barcodeDto(row: BarcodeRow): BarcodeDto {
  return {
    id: row.id,
    code: row.code,
    kind: row.kind,
    packQtyMilli: row.packQtyMilli,
    packId: row.packId,
    isPrimary: row.isPrimary,
    isActive: row.isActive,
  };
}

type PackView = Awaited<ReturnType<typeof variantsRepository.packsOf>>[number];

function packDto(row: PackView): PackDto {
  return {
    id: row.id,
    unit: { id: row.unitId, code: row.unitCode, name: row.unitName },
    factorMilli: row.factorMilli,
    isPurchaseDefault: row.isPurchaseDefault,
    isActive: row.isActive,
  };
}

/** Prices in a branch (docs/07 §3.3, PRC-12): branch override, else group price, else base. */
export function variantBranchDto(
  variant: Pick<VariantRow, "pricePaisa">,
  branchId: string,
  row: VariantBranchRow | undefined,
  onHandMilli: number,
  groupPricePaisa: number | null = null,
): VariantBranchDto {
  const override = row?.pricePaisa ?? null;
  return {
    branchId,
    isListed: row?.isListed ?? true,
    overridePricePaisa: override,
    groupPricePaisa,
    effectivePricePaisa: override ?? groupPricePaisa ?? variant.pricePaisa,
    minQtyMilli: row?.minQtyMilli ?? null,
    maxQtyMilli: row?.maxQtyMilli ?? null,
    reorderQtyMilli: row?.reorderQtyMilli ?? null,
    legalMaxQtyMilli: row?.legalMaxQtyMilli ?? null,
    onHandMilli,
    updatedAt: row ? row.updatedAt.toISOString() : null,
  };
}

function groupBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const result = new Map<string, T[]>();
  for (const row of rows) {
    const list = result.get(key(row));
    if (list) list.push(row);
    else result.set(key(row), [row]);
  }
  return result;
}

export async function variantDtos(
  context: AuthedContext,
  rows: readonly VariantRow[],
  database: DbOrTx = db,
): Promise<VariantDto[]> {
  const ids = rows.map((row) => row.id);
  const branchId = context.branchId;
  const [barcodeRows, packRows, branchRows, costRows, groupPrices, banglaNames] = await Promise.all(
    [
      variantsRepository.barcodesOf(database, ids),
      variantsRepository.packsOf(database, ids),
      branchId ? variantsRepository.variantBranchRows(database, ids, branchId) : [],
      branchId ? variantsRepository.costRows(database, ids, branchId) : [],
      branchId ? branchGroupPrices(database, branchId, ids) : null,
      variantsRepository.productBanglaNames(
        database,
        rows.map((row) => row.productId),
      ),
    ],
  );
  const barcodesByVariant = groupBy(barcodeRows, (row) => row.variantId);
  const packsByVariant = groupBy(packRows, (row) => row.variantId);
  const branchByVariant = new Map(branchRows.map((row) => [row.variantId, row]));
  const costByVariant = new Map(costRows.map((row) => [row.variantId, row]));
  const seesCost = context.actor.permissions.has("cost.view");

  return rows.map((row) => {
    const cost = costByVariant.get(row.id);
    return {
      id: row.id,
      productId: row.productId,
      sku: row.sku,
      name: row.name,
      attributes: row.attributes,
      mrpPaisa: row.mrpPaisa,
      pricePaisa: row.pricePaisa,
      isDefault: row.isDefault,
      status: row.status,
      sortOrder: row.sortOrder,
      scaleCode: row.scaleCode,
      contentCount: row.contentCount,
      productNameBn: banglaNames.get(row.productId) ?? null,
      barcodes: (barcodesByVariant.get(row.id) ?? []).map(barcodeDto),
      packs: (packsByVariant.get(row.id) ?? []).map(packDto),
      ...(branchId
        ? {
            branch: variantBranchDto(
              row,
              branchId,
              branchByVariant.get(row.id),
              cost?.onHandMilli ?? 0,
              groupPrices?.prices.get(row.id) ?? null,
            ),
          }
        : {}),
      ...(branchId && seesCost
        ? {
            cost: {
              branchId,
              avgCostPaisa: cost?.avgCostPaisa ?? 0,
              lastCostPaisa: cost?.lastCostPaisa ?? null,
            },
          }
        : {}),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  });
}

/** What the audit log keeps of a SKU. */
export function variantSnapshot(row: VariantRow) {
  return {
    productId: row.productId,
    sku: row.sku,
    name: row.name,
    attributes: row.attributes,
    mrpPaisa: row.mrpPaisa,
    pricePaisa: row.pricePaisa,
    isDefault: row.isDefault,
    status: row.status,
    sortOrder: row.sortOrder,
    scaleCode: row.scaleCode,
    contentCount: row.contentCount,
  };
}
