/**
 * The printable price list of a branch (PRC-11): every sellable SKU with the shelf price the
 * counter charges (from the same snapshot the POS prices with), its MRP and government maximum,
 * and when the price last changed, so the shop can display it as the law asks.
 */
import { listPrice, type PriceListDto, type PriceListRowDto } from "@supershop/shared";
import { db } from "../../db/client";
import { notFound } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import { resolveBranchId } from "../inventory/scope";
import { findBranch } from "../org/branches.repository";
import * as snapshot from "../pos/snapshot.service";
import * as priceListRepository from "./price-list.repository";

export async function priceList(
  context: AuthedContext,
  query: { readonly branchId?: string | undefined; readonly categoryId?: string | undefined },
): Promise<PriceListDto> {
  const branchId = resolveBranchId(context, query.branchId);
  const branch = await findBranch(db, branchId);
  if (!branch) throw notFound("Branch");
  const now = new Date();
  const { items } = await snapshot.pricingItems(db, {
    branchId,
    variantIds: "all",
    today: snapshot.todayOf(now),
    withStock: false,
  });
  const listed = items
    .filter((item) => item.status !== "blocked" && !item.bundle)
    .filter((item) => !query.categoryId || item.categoryIds.includes(query.categoryId))
    .sort((a, b) => a.name.localeCompare(b.name) || a.sku.localeCompare(b.sku));
  const changed = await priceListRepository.lastPriceChanges(
    db,
    branchId,
    listed.map((item) => item.variantId),
  );
  const rows: PriceListRowDto[] = listed.map((item) => {
    const shelf = listPrice(item);
    return {
      variantId: item.variantId,
      sku: item.sku,
      name: item.name,
      unitCode: item.unitCode,
      pricePaisa: shelf.pricePaisa,
      priceSource: shelf.source,
      mrpPaisa: item.mrpPaisa ?? null,
      governmentMaxPricePaisa: item.governmentMaxPricePaisa ?? null,
      priceChangedAt: changed.get(item.variantId)?.toISOString() ?? null,
    };
  });
  const latest = [...changed.values()].reduce<Date | null>(
    (max, at) => (max === null || at > max ? at : max),
    null,
  );
  return {
    branch: { id: branch.id, code: branch.code, name: branch.name },
    generatedAt: now.toISOString(),
    lastUpdatedAt: latest?.toISOString() ?? null,
    rows,
  };
}
