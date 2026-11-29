import { MILLI, type CatalogSearchResultDto, type ProductStatus } from "@supershop/shared";
import { db } from "../../db/client";
import { notFound } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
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

function toDto(hit: Hit, match: Match, onHandMilli: number | undefined): CatalogSearchResultDto {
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
    pricePaisa: hit.branchPricePaisa ?? hit.basePricePaisa,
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

async function exact(
  context: AuthedContext,
  hit: Hit,
  match: Match,
): Promise<CatalogSearchResultDto> {
  const stock = await stockOf(context, [hit.variantId]);
  return toDto(hit, match, stock ? (stock.get(hit.variantId) ?? 0) : undefined);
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
  const [barcodes, stock] = await Promise.all([
    searchRepository.primaryBarcodes(db, ids),
    stockOf(context, ids),
  ]);
  return hits.map((hit) =>
    toDto(
      hit,
      { by: "name", barcode: barcodes.get(hit.variantId) ?? null },
      stock ? (stock.get(hit.variantId) ?? 0) : undefined,
    ),
  );
}

/** Exact barcode lookup (a scan): the SKU of an active barcode, or 404. */
export async function byBarcode(
  context: AuthedContext,
  code: string,
): Promise<CatalogSearchResultDto> {
  const match = await barcodeMatch(context, code);
  if (!match) throw notFound("Barcode");
  return match;
}
