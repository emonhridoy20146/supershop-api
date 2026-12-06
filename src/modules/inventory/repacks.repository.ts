import { and, asc, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { barcodes, products, repackItems, repacks, units, variants } from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";

export type RepackRow = typeof repacks.$inferSelect;
export type RepackItemRow = typeof repackItems.$inferSelect;
export type NewRepackItem = typeof repackItems.$inferInsert;

export async function findRepack(database: DbOrTx, id: string): Promise<RepackRow | undefined> {
  const [row] = await database.select().from(repacks).where(eq(repacks.id, id));
  return row;
}

export function itemsOf(database: DbOrTx, repackIds: readonly string[]): Promise<RepackItemRow[]> {
  if (repackIds.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(repackItems)
    .where(inArray(repackItems.repackId, [...repackIds]))
    .orderBy(asc(repackItems.repackId), asc(repackItems.lineNo));
}

export async function insertRepack(
  tx: Tx,
  row: typeof repacks.$inferInsert,
  items: readonly NewRepackItem[],
): Promise<void> {
  await tx.insert(repacks).values(row);
  await tx.insert(repackItems).values([...items]);
}

export interface RepackListFilters {
  readonly branchIds: readonly string[] | null;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly q?: string | undefined;
  readonly sort: { field: "createdAt" | "number"; direction: "asc" | "desc" };
  readonly page: number;
  readonly pageSize: number;
}

export async function listRepacks(
  database: DbOrTx,
  filters: RepackListFilters,
): Promise<{ rows: RepackRow[]; total: number }> {
  if (filters.branchIds?.length === 0) return { rows: [], total: 0 };
  const where = and(
    filters.branchIds ? inArray(repacks.branchId, [...filters.branchIds]) : undefined,
    filters.from ? sql`${repacks.businessDate} >= ${filters.from}` : undefined,
    filters.to ? sql`${repacks.businessDate} <= ${filters.to}` : undefined,
    filters.q
      ? or(
          ilike(repacks.number, likePattern(filters.q)),
          ilike(repacks.notes, likePattern(filters.q)),
        )
      : undefined,
  );
  const direction = filters.sort.direction === "asc" ? asc : desc;
  const column = { createdAt: repacks.createdAt, number: repacks.number }[filters.sort.field];
  const { limit, offset } = pageWindow(filters);
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(repacks)
      .where(where)
      .orderBy(direction(column), direction(repacks.id))
      .limit(limit)
      .offset(offset),
    database.$count(repacks, where),
  ]);
  return { rows, total };
}

export interface LabelFacts {
  readonly sku: string;
  readonly productName: string;
  readonly productNameBn: string | null;
  readonly variantName: string;
  readonly saleType: "piece" | "weight" | "volume";
  readonly unitCode: string;
  readonly mrpPaisa: number | null;
  readonly shelfLifeDays: number | null;
  readonly bfsaNo: string | null;
  readonly bfsaValidUntil: string | null;
  readonly barcode: string | null;
}

/** What a pack label needs of each SKU (CAT-25), with its primary unit barcode. */
export async function labelFacts(
  database: DbOrTx,
  variantIds: readonly string[],
): Promise<Map<string, LabelFacts>> {
  if (variantIds.length === 0) return new Map();
  const rows = await database
    .select({
      id: variants.id,
      sku: variants.sku,
      productName: products.name,
      productNameBn: products.nameBn,
      variantName: variants.name,
      saleType: products.saleType,
      unitCode: units.code,
      mrpPaisa: variants.mrpPaisa,
      shelfLifeDays: products.shelfLifeDays,
      bfsaNo: products.bfsaNo,
      bfsaValidUntil: products.bfsaValidUntil,
      barcode: barcodes.code,
    })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .innerJoin(units, eq(units.id, products.baseUnitId))
    .leftJoin(
      barcodes,
      and(
        eq(barcodes.variantId, variants.id),
        eq(barcodes.isPrimary, true),
        eq(barcodes.isActive, true),
      ),
    )
    .where(inArray(variants.id, [...new Set(variantIds)]));
  return new Map(rows.map(({ id, ...facts }) => [id, facts]));
}

/** Code and kind of units (the label's net quantity must be in a measure unit). */
export async function unitsByIds(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, { code: string; allowsFraction: boolean }>> {
  if (ids.length === 0) return new Map();
  const rows = await database
    .select({ id: units.id, code: units.code, allowsFraction: units.allowsFraction })
    .from(units)
    .where(and(inArray(units.id, [...new Set(ids)]), eq(units.isActive, true)));
  return new Map(rows.map(({ id, ...unit }) => [id, unit]));
}
