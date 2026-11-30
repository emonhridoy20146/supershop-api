import {
  gtinCandidates,
  MILLI,
  parseGs1,
  type CatalogSearchResultDto,
  type ProductStatus,
  type ResolvedScanDto,
} from "@supershop/shared";
import { db } from "../../db/client";
import { notFound } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import { branchGroupPrices } from "../pricing/price-groups.service";
import * as searchRepository from "./search.repository";
import * as variantsRepository from "./variants.repository";

/**
 * One search box for the POS and the back office (CAT-14): an exact barcode wins, then an exact
 * SKU, then names with typo tolerance. Prices are the effective price in the acting branch
 * (branch override, else base price); stock is added only for callers with `stock.view`.
 */

type Hit = NonNullable<Awaited<ReturnType<typeof searchRepository.findBySku>>>;
type Match =
  | { by: "barcode"; barcode: string; packQtyMilli: number }
  | { by: "sku" | "name"; barcode: string | null };

/** The stricter of the product's and the SKU's status. */
function effectiveStatus(hit: Hit): ProductStatus {
  if (hit.productStatus === "blocked" || hit.variantStatus === "blocked") return "blocked";
  if (hit.productStatus === "discontinued" || hit.variantStatus === "discontinued") {
    return "discontinued";
  }
  return "active";
}

function toDto(
  hit: Hit,
  match: Match,
  onHandMilli: number | undefined,
  groupPricePaisa: number | undefined,
): CatalogSearchResultDto {
  const status = effectiveStatus(hit);
  return {
    variantId: hit.variantId,
    productId: hit.productId,
    sku: hit.sku,
    productName: hit.productName,
    variantName: hit.variantName,
    matchedBy: match.by,
    barcode: match.barcode,
    packQtyMilli: match.by === "barcode" ? match.packQtyMilli : MILLI,
    saleType: hit.saleType,
    unitCode: hit.unitCode,
    status,
    // Discontinued goods are sold until they run out; blocked or unlisted ones are not sold.
    sellable: status !== "blocked" && (hit.isListed ?? true),
    vatRateBp: hit.vatRateBp,
    mrpPaisa: hit.mrpPaisa,
    // Branch override, else the branch's price group (PRC-12), else the base price.
    pricePaisa: hit.branchPricePaisa ?? groupPricePaisa ?? hit.basePricePaisa,
    ...(onHandMilli === undefined ? {} : { onHandMilli }),
  };
}

/** On-hand stock of the hits in the acting branch, for callers who may see stock. */
async function stockOf(
  context: AuthedContext,
  variantIds: readonly string[],
): Promise<Map<string, number> | null> {
  if (!context.branchId || !context.actor.permissions.has("stock.view")) return null;
  const rows = await variantsRepository.costRows(db, variantIds, context.branchId);
  return new Map(rows.map((row) => [row.variantId, row.onHandMilli]));
}

/** The acting branch's group prices of the hits (none without a branch). */
async function groupPricesOf(
  context: AuthedContext,
  variantIds: readonly string[],
): Promise<ReadonlyMap<string, number>> {
  if (!context.branchId) return new Map();
  return (await branchGroupPrices(db, context.branchId, variantIds)).prices;
}

async function exact(
  context: AuthedContext,
  hit: Hit,
  match: Match,
): Promise<CatalogSearchResultDto> {
  const [stock, groupPrices] = await Promise.all([
    stockOf(context, [hit.variantId]),
    groupPricesOf(context, [hit.variantId]),
  ]);
  return toDto(
    hit,
    match,
    stock ? (stock.get(hit.variantId) ?? 0) : undefined,
    groupPrices.get(hit.variantId),
  );
}

async function barcodeMatch(
  context: AuthedContext,
  code: string,
): Promise<CatalogSearchResultDto | null> {
  const hit = await searchRepository.findByBarcode(db, context.branchId, code);
  if (!hit) return null;
  return exact(context, hit, {
    by: "barcode",
    barcode: hit.barcode,
    packQtyMilli: hit.packQtyMilli,
  });
}

const BARCODE_SHAPE = /^[0-9A-Za-z.-]{4,40}$/;
const SKU_SHAPE = /^[A-Z0-9][A-Z0-9._-]{1,39}$/;
const MAX_TOKENS = 6;

export async function search(
  context: AuthedContext,
  query: { q: string; limit: number; includeInactive: boolean },
): Promise<CatalogSearchResultDto[]> {
  const q = query.q;
  // A scan or a typed code identifies one SKU: it is returned whatever its status, with
  // `sellable` telling the POS whether it may be sold.
  if (BARCODE_SHAPE.test(q)) {
    const byBarcode = await barcodeMatch(context, q);
    if (byBarcode) return [byBarcode];
  }
  const sku = q.toUpperCase();
  if (SKU_SHAPE.test(sku)) {
    const hit = await searchRepository.findBySku(db, context.branchId, sku);
    if (hit) {
      const barcodes = await searchRepository.primaryBarcodes(db, [hit.variantId]);
      return [
        await exact(context, hit, { by: "sku", barcode: barcodes.get(hit.variantId) ?? null }),
      ];
    }
  }
  const tokens = [...new Set(q.toLowerCase().split(/\s+/).filter(Boolean))].slice(0, MAX_TOKENS);
  if (tokens.length === 0) return [];
  const hits = await db.transaction(async (tx) => {
    await searchRepository.setTypoTolerance(tx);
    return searchRepository.searchByName(tx, context.branchId, q, tokens, query);
  });
  const ids = hits.map((hit) => hit.variantId);
  const [barcodes, stock, groupPrices] = await Promise.all([
    searchRepository.primaryBarcodes(db, ids),
    stockOf(context, ids),
    groupPricesOf(context, ids),
  ]);
  return hits.map((hit) =>
    toDto(
      hit,
      { by: "name", barcode: barcodes.get(hit.variantId) ?? null },
      stock ? (stock.get(hit.variantId) ?? 0) : undefined,
      groupPrices.get(hit.variantId),
    ),
  );
}

/** Exact barcode lookup (a scan): the SKU of an active barcode, or 404. */
/**
 * CAT-24: reads a scan on the server, for receiving and other back-office screens. A GS1 code
 * (DataMatrix, QR, GS1-128 or a Digital Link URL) gives its batch, expiry and serial, and its
 * GTIN is looked up in each of its shorter forms; anything else is looked up as a barcode.
 */
export async function resolveScan(context: AuthedContext, code: string): Promise<ResolvedScanDto> {
  const gs1 = parseGs1(code);
  if (!gs1) return { match: await barcodeMatch(context, code.trim()), gs1: null };
  let match: CatalogSearchResultDto | null = null;
  for (const candidate of gs1.gtin ? gtinCandidates(gs1.gtin) : []) {
    match = await barcodeMatch(context, candidate);
    if (match) break;
  }
  return {
    match,
    gs1: {
      gtin: gs1.gtin,
      batch: gs1.batch,
      expiryDate: gs1.expiryDate,
      bestBeforeDate: gs1.bestBeforeDate,
      productionDate: gs1.productionDate,
      serial: gs1.serial,
      netWeightMilli: gs1.netWeightMilli,
      pricePaisa: gs1.pricePaisa,
      count: gs1.count,
    },
  };
}

export async function byBarcode(
  context: AuthedContext,
  code: string,
): Promise<CatalogSearchResultDto> {
  const match = await barcodeMatch(context, code);
  if (!match) throw notFound("Barcode");
  return match;
}
