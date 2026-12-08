/** Queries of label-printing scales, their loads and PLU details (INT-12, D-217). */
import type { LabelScaleLoadStatus, LabelScaleVendor } from "@supershop/shared";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import {
  categories,
  labelScaleLoads,
  labelScales,
  products,
  scalePluAttributes,
  users,
  variants,
  weighingScales,
} from "../../db/schema";

export type LabelScaleRow = typeof labelScales.$inferSelect;
export type LabelScaleLoadRow = typeof labelScaleLoads.$inferSelect;
export type ScalePluAttributesRow = typeof scalePluAttributes.$inferSelect;
export type WeighingScaleRow = typeof weighingScales.$inferSelect;

export async function findScale(database: DbOrTx, id: string): Promise<LabelScaleRow | null> {
  const [row] = await database.select().from(labelScales).where(eq(labelScales.id, id));
  return row ?? null;
}

export async function lockScale(database: DbOrTx, id: string): Promise<LabelScaleRow | null> {
  const [row] = await database
    .select()
    .from(labelScales)
    .where(eq(labelScales.id, id))
    .for("update");
  return row ?? null;
}

export async function listScales(
  database: DbOrTx,
  filter: {
    branchIds: readonly string[] | "all";
    branchId: string | undefined;
    vendor: LabelScaleVendor | undefined;
    isActive: boolean | undefined;
    search: string | undefined;
  },
): Promise<LabelScaleRow[]> {
  if (filter.branchIds !== "all" && filter.branchIds.length === 0) return [];
  return database
    .select()
    .from(labelScales)
    .where(
      and(
        filter.branchIds === "all"
          ? undefined
          : inArray(labelScales.branchId, [...filter.branchIds]),
        filter.branchId ? eq(labelScales.branchId, filter.branchId) : undefined,
        filter.vendor ? eq(labelScales.vendor, filter.vendor) : undefined,
        filter.isActive === undefined ? undefined : eq(labelScales.isActive, filter.isActive),
        filter.search
          ? sql`concat_ws(' ', ${labelScales.code}, ${labelScales.name}, ${labelScales.host}) ilike ${filter.search}`
          : undefined,
      ),
    )
    .orderBy(asc(labelScales.code), asc(labelScales.id));
}

export async function activeScales(database: DbOrTx): Promise<LabelScaleRow[]> {
  return database
    .select()
    .from(labelScales)
    .where(eq(labelScales.isActive, true))
    .orderBy(asc(labelScales.branchId), asc(labelScales.code));
}

export async function codeTaken(
  database: DbOrTx,
  branchId: string,
  code: string,
  exceptId: string | null,
): Promise<boolean> {
  const [row] = await database
    .select({ id: labelScales.id })
    .from(labelScales)
    .where(
      and(
        eq(labelScales.branchId, branchId),
        eq(labelScales.code, code),
        exceptId ? ne(labelScales.id, exceptId) : undefined,
      ),
    );
  return row !== undefined;
}

export async function insertScale(
  database: DbOrTx,
  row: typeof labelScales.$inferInsert,
): Promise<void> {
  await database.insert(labelScales).values(row);
}

export async function updateScale(
  database: DbOrTx,
  id: string,
  values: Partial<typeof labelScales.$inferInsert>,
): Promise<void> {
  await database.update(labelScales).set(values).where(eq(labelScales.id, id));
}

/** Keeps the scale's current list; `since` moves only when the checksum changes. */
export async function saveCurrent(
  database: DbOrTx,
  id: string,
  current: { checksum: string; pluCount: number; at: Date },
): Promise<void> {
  await database
    .update(labelScales)
    .set({
      currentChecksum: current.checksum,
      currentPluCount: current.pluCount,
      currentSince: sql`case when ${labelScales.currentChecksum} is distinct from ${current.checksum} then ${current.at.toISOString()}::timestamptz else ${labelScales.currentSince} end`,
    })
    .where(eq(labelScales.id, id));
}

export async function markAlerted(database: DbOrTx, id: string, checksum: string): Promise<void> {
  await database
    .update(labelScales)
    .set({ alertedChecksum: checksum })
    .where(eq(labelScales.id, id));
}

export async function weighingScalesByIds(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, WeighingScaleRow>> {
  if (ids.length === 0) return new Map();
  const rows = await database
    .select()
    .from(weighingScales)
    .where(inArray(weighingScales.id, [...ids]));
  return new Map(rows.map((row) => [row.id, row]));
}

// Loads -------------------------------------------------------------------------------------

/** The latest load of each scale, and the latest that succeeded. */
export async function lastLoads(
  database: DbOrTx,
  scaleIds: readonly string[],
): Promise<{ last: Map<string, LabelScaleLoadRow>; good: Map<string, LabelScaleLoadRow> }> {
  if (scaleIds.length === 0) return { last: new Map(), good: new Map() };
  const latest = (status: LabelScaleLoadStatus | null) =>
    database
      .selectDistinctOn([labelScaleLoads.scaleId])
      .from(labelScaleLoads)
      .where(
        and(
          inArray(labelScaleLoads.scaleId, [...scaleIds]),
          status ? eq(labelScaleLoads.status, status) : undefined,
        ),
      )
      .orderBy(labelScaleLoads.scaleId, desc(labelScaleLoads.reportedAt), desc(labelScaleLoads.id));
  const last = await latest(null);
  const good = await latest("loaded");
  return {
    last: new Map(last.map((row) => [row.scaleId, row])),
    good: new Map(good.map((row) => [row.scaleId, row])),
  };
}

export async function findLoad(database: DbOrTx, id: string): Promise<LabelScaleLoadRow | null> {
  const [row] = await database.select().from(labelScaleLoads).where(eq(labelScaleLoads.id, id));
  return row ?? null;
}

export async function insertLoad(
  database: DbOrTx,
  row: typeof labelScaleLoads.$inferInsert,
): Promise<void> {
  await database.insert(labelScaleLoads).values(row);
}

export async function listLoads(
  database: DbOrTx,
  scaleId: string,
  filter: { status: LabelScaleLoadStatus | undefined; ascending: boolean },
  window: { limit: number; offset: number },
) {
  const where = and(
    eq(labelScaleLoads.scaleId, scaleId),
    filter.status ? eq(labelScaleLoads.status, filter.status) : undefined,
  );
  const order = filter.ascending ? asc : desc;
  const rows = await database
    .select({ load: labelScaleLoads, reporterName: users.name })
    .from(labelScaleLoads)
    .leftJoin(users, eq(users.id, labelScaleLoads.reportedBy))
    .where(where)
    .orderBy(order(labelScaleLoads.reportedAt), order(labelScaleLoads.id))
    .limit(window.limit)
    .offset(window.offset);
  return { rows, total: await database.$count(labelScaleLoads, where) };
}

// PLU details -------------------------------------------------------------------------------

export async function attributesOf(
  database: DbOrTx,
  variantIds: readonly string[],
): Promise<Map<string, ScalePluAttributesRow>> {
  if (variantIds.length === 0) return new Map();
  const rows = await database
    .select()
    .from(scalePluAttributes)
    .where(inArray(scalePluAttributes.variantId, [...variantIds]));
  return new Map(rows.map((row) => [row.variantId, row]));
}

export async function upsertAttributes(
  database: DbOrTx,
  row: typeof scalePluAttributes.$inferInsert,
): Promise<void> {
  const updated = {
    labelName: row.labelName ?? null,
    tareMilli: row.tareMilli ?? 0,
    useByDays: row.useByDays ?? null,
    labelText: row.labelText ?? null,
    updatedBy: row.updatedBy,
    updatedAt: new Date(),
  };
  await database
    .insert(scalePluAttributes)
    .values(row)
    .onConflictDoUpdate({ target: scalePluAttributes.variantId, set: updated });
}

/** The variant's scale code and its product's shelf life, or null when there is no variant. */
export async function variantForScale(
  database: DbOrTx,
  variantId: string,
): Promise<{ id: string; scaleCode: string | null } | null> {
  const [row] = await database
    .select({ id: variants.id, scaleCode: variants.scaleCode })
    .from(variants)
    .where(eq(variants.id, variantId));
  return row ?? null;
}

/** Shelf life in days of each variant's product (CAT-04), when set. */
export async function shelfLives(
  database: DbOrTx,
  variantIds: readonly string[],
): Promise<Map<string, number>> {
  if (variantIds.length === 0) return new Map();
  const rows = await database
    .select({ id: variants.id, days: products.shelfLifeDays })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .where(inArray(variants.id, [...variantIds]));
  return new Map(rows.flatMap((row) => (row.days === null ? [] : [[row.id, row.days] as const])));
}

/** Which of the ids are categories. */
export async function existingCategories(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await database
    .select({ id: categories.id })
    .from(categories)
    .where(inArray(categories.id, [...ids]));
  return new Set(rows.map((row) => row.id));
}
