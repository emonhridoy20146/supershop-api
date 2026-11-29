import { and, asc, desc, eq, ilike, inArray, ne, or, sql, type SQL } from "drizzle-orm";
import { union, type AnyPgColumn } from "drizzle-orm/pg-core";
import type { DbOrTx, Tx } from "../../db/client";
import {
  barcodes,
  productAliases,
  products,
  units,
  variantBranch,
  variants,
} from "../../db/schema";
import { likePattern } from "../../lib/pagination";

/**
 * Catalog lookups for the POS and the back office (CAT-14). Barcode and SKU lookups use their
 * unique indexes; name search uses the trigram GIN indexes on `products.name` and `variants.name`
 * (`ILIKE` for parts of a name, `<%` word similarity for misspellings).
 */

const hitColumns = {
  variantId: variants.id,
  productId: products.id,
  sku: variants.sku,
  productName: products.name,
  variantName: variants.name,
  saleType: products.saleType,
  unitCode: units.code,
  productStatus: products.status,
  variantStatus: variants.status,
  vatRateBp: products.vatRateBp,
  mrpPaisa: variants.mrpPaisa,
  basePricePaisa: variants.pricePaisa,
  branchPricePaisa: variantBranch.pricePaisa,
  isListed: variantBranch.isListed,
};

/** SKUs with their product, unit and (when a branch is given) branch price and listing. */
function hits(database: DbOrTx, branchId: string | null) {
  return database
    .select(hitColumns)
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .innerJoin(units, eq(units.id, products.baseUnitId))
    .leftJoin(
      variantBranch,
      branchId === null
        ? sql`false`
        : and(eq(variantBranch.variantId, variants.id), eq(variantBranch.branchId, branchId)),
    );
}

/** The SKU an active barcode belongs to (a code is unique among active barcodes). */
export async function findByBarcode(database: DbOrTx, branchId: string | null, code: string) {
  const [barcode] = await database
    .select({
      variantId: barcodes.variantId,
      barcode: barcodes.code,
      packQtyMilli: barcodes.packQtyMilli,
    })
    .from(barcodes)
    .where(and(eq(barcodes.code, code), eq(barcodes.isActive, true)))
    .limit(1);
  if (!barcode) return undefined;
  const [hit] = await hits(database, branchId).where(eq(variants.id, barcode.variantId)).limit(1);
  return hit ? { ...hit, barcode: barcode.barcode, packQtyMilli: barcode.packQtyMilli } : undefined;
}

export async function findBySku(database: DbOrTx, branchId: string | null, sku: string) {
  const [row] = await hits(database, branchId).where(eq(variants.sku, sku)).limit(1);
  return row;
}

/**
 * How alike a typed word and a word of a name must be (pg_trgm word similarity, 0–1). The index
 * operator `<%` reads its threshold from a setting, so name search runs in a transaction that
 * sets it; one wrong, missing or extra letter in a word of five letters or more still matches.
 */
const INDEX_WORD_SIMILARITY = 0.45;
/** For the words of a query after candidates are found: short words score lower per typo. */
const LABEL_WORD_SIMILARITY = 0.4;

export async function setTypoTolerance(tx: Tx): Promise<void> {
  await tx.execute(
    sql`select set_config('pg_trgm.word_similarity_threshold', ${String(INDEX_WORD_SIMILARITY)}, true)`,
  );
}

/** `column` contains the token or has a word that looks like it (both use the trigram index). */
function nameMatches(column: SQL | AnyPgColumn, token: string): SQL | undefined {
  return or(ilike(column, likePattern(token)), sql`${token} <% ${column}`);
}

/** The same for the full label of a candidate (no index involved). */
function labelMatches(label: SQL, token: string): SQL | undefined {
  return or(
    ilike(label, likePattern(token)),
    sql`word_similarity(${token}, ${label}) >= ${LABEL_WORD_SIMILARITY}`,
  );
}

/**
 * SKUs whose product and variant name together match every word of the query, best first.
 * Candidates are found through the trigram indexes (any word, either name); only they are
 * scored against the full label. Call `setTypoTolerance` in the same transaction first.
 */
export function searchByName(
  database: Tx,
  branchId: string | null,
  query: string,
  tokens: readonly string[],
  options: { limit: number; includeInactive: boolean },
) {
  const candidates = union(
    database
      .select({ id: variants.id })
      .from(variants)
      .where(or(...tokens.map((token) => nameMatches(variants.name, token)))),
    database
      .select({ id: variants.id })
      .from(variants)
      .innerJoin(products, eq(products.id, variants.productId))
      .where(or(...tokens.map((token) => nameMatches(products.name, token)))),
    // Search words of the product (CAT-26) find all of its SKUs.
    database
      .select({ id: variants.id })
      .from(variants)
      .innerJoin(productAliases, eq(productAliases.productId, variants.productId))
      .where(or(...tokens.map((token) => nameMatches(productAliases.alias, token)))),
  );
  const aliases = sql`coalesce((select string_agg(${productAliases.alias}, ' ') from ${productAliases} where ${productAliases.productId} = ${products.id}), '')`;
  const label = sql`(${products.name} || ' ' || ${variants.name} || ' ' || ${aliases})`;
  const score = sql<number>`greatest(word_similarity(${query}, ${label}), word_similarity(${query}, ${products.name}), word_similarity(${query}, ${variants.name}), word_similarity(${query}, ${aliases}))`;
  const prefix = `${likePattern(query).slice(1)}`;
  return hits(database, branchId)
    .where(
      and(
        inArray(variants.id, candidates),
        ...tokens.map((token) => labelMatches(label, token)),
        options.includeInactive
          ? undefined
          : and(
              ne(products.status, "blocked"),
              ne(variants.status, "blocked"),
              sql`coalesce(${variantBranch.isListed}, true)`,
            ),
      ),
    )
    .orderBy(
      // Names that start with what was typed come first, then the closest names.
      desc(sql`(${products.name} ilike ${prefix} or ${variants.name} ilike ${prefix})`),
      desc(score),
      asc(products.name),
      asc(variants.sortOrder),
      asc(variants.id),
    )
    .limit(options.limit);
}

/** The primary active barcode of each SKU, for display next to name and SKU matches. */
export async function primaryBarcodes(
  database: DbOrTx,
  variantIds: readonly string[],
): Promise<Map<string, string>> {
  if (variantIds.length === 0) return new Map();
  const rows = await database
    .select({ variantId: barcodes.variantId, code: barcodes.code })
    .from(barcodes)
    .where(
      and(
        inArray(barcodes.variantId, [...variantIds]),
        eq(barcodes.isPrimary, true),
        eq(barcodes.isActive, true),
      ),
    );
  return new Map(rows.map((row) => [row.variantId, row.code]));
}
