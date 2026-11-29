import { and, asc, eq, inArray, isNotNull, ne, notInArray, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  branches,
  priceGroupPrices,
  priceGroupRegions,
  priceGroups,
  products,
  regions,
  variants,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";

export type PriceGroupRow = typeof priceGroups.$inferSelect;
export type PriceGroupPriceRow = typeof priceGroupPrices.$inferSelect;

export async function findGroup(database: DbOrTx, id: string): Promise<PriceGroupRow | undefined> {
  const [row] = await database.select().from(priceGroups).where(eq(priceGroups.id, id));
  return row;
}

export function findGroups(database: DbOrTx, ids: readonly string[]): Promise<PriceGroupRow[]> {
  if (ids.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(priceGroups)
    .where(inArray(priceGroups.id, [...new Set(ids)]));
}

export async function lockGroup(tx: Tx, id: string): Promise<PriceGroupRow | undefined> {
  const [row] = await tx.select().from(priceGroups).where(eq(priceGroups.id, id)).for("update");
  return row;
}

/** Reads the group and keeps it from being deactivated until the transaction ends. */
export async function findGroupShared(tx: Tx, id: string): Promise<PriceGroupRow | undefined> {
  const [row] = await tx.select().from(priceGroups).where(eq(priceGroups.id, id)).for("share");
  return row;
}

export async function isTaken(
  database: DbOrTx,
  field: { code: string } | { name: string },
  exceptId?: string,
): Promise<boolean> {
  const condition =
    "code" in field
      ? eq(priceGroups.code, field.code)
      : sql`lower(${priceGroups.name}) = lower(${field.name})`;
  const [row] = await database
    .select({ id: priceGroups.id })
    .from(priceGroups)
    .where(and(condition, exceptId ? ne(priceGroups.id, exceptId) : undefined));
  return row !== undefined;
}

export async function insertGroup(
  tx: Tx,
  row: typeof priceGroups.$inferInsert,
): Promise<PriceGroupRow> {
  const [group] = await tx.insert(priceGroups).values(row).returning();
  if (!group) throw new Error("price group insert returned nothing");
  return group;
}

export async function updateGroup(
  tx: Tx,
  id: string,
  values: Partial<typeof priceGroups.$inferInsert>,
): Promise<PriceGroupRow> {
  const [group] = await tx
    .update(priceGroups)
    .set(values)
    .where(eq(priceGroups.id, id))
    .returning();
  if (!group) throw new Error("price group update returned nothing");
  return group;
}

export async function listGroups(
  database: DbOrTx,
  filters: { status: "active" | "inactive" | "all"; q?: string | undefined },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "code" | "name"; direction: "asc" | "desc" };
  },
): Promise<{ rows: PriceGroupRow[]; total: number }> {
  const conditions: (SQL | undefined)[] = [
    filters.status === "all" ? undefined : eq(priceGroups.isActive, filters.status === "active"),
    filters.q
      ? sql`(${priceGroups.code} ilike ${`%${filters.q}%`} or ${priceGroups.name} ilike ${`%${filters.q}%`})`
      : undefined,
  ];
  const where = and(...conditions);
  const column = page.sort.field === "code" ? priceGroups.code : priceGroups.name;
  const order = page.sort.direction === "asc" ? sql`${column} asc` : sql`${column} desc`;
  const { limit, offset } = pageWindow(page);
  const [rows, [count]] = await Promise.all([
    database
      .select()
      .from(priceGroups)
      .where(where)
      .orderBy(order, asc(priceGroups.id))
      .limit(limit)
      .offset(offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(priceGroups)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

// ---------------------------------------------------------------------------------------------
// Regions

export function memberships(database: DbOrTx) {
  return database
    .select({
      priceGroupId: priceGroupRegions.priceGroupId,
      regionId: regions.id,
      regionCode: regions.code,
      regionName: regions.name,
    })
    .from(priceGroupRegions)
    .innerJoin(regions, eq(regions.id, priceGroupRegions.regionId))
    .orderBy(asc(regions.code));
}

/** Regions and branches of the whole company: few rows, read whole to resolve the tree. */
export function regionTree(database: DbOrTx) {
  return database.select({ id: regions.id, parentId: regions.parentId }).from(regions);
}

export function branchRegions(database: DbOrTx) {
  return database
    .select({ id: branches.id, regionId: branches.regionId })
    .from(branches)
    .where(isNotNull(branches.regionId));
}

export async function findRegions(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return [];
  return database
    .select({ id: regions.id, code: regions.code, isActive: regions.isActive })
    .from(regions)
    .where(inArray(regions.id, [...ids]));
}

/** Replaces the regions of a group: removes the others, adds the new ones. */
export async function setRegions(
  tx: Tx,
  groupId: string,
  regionIds: readonly string[],
  actorId: string,
): Promise<void> {
  await tx
    .delete(priceGroupRegions)
    .where(
      and(
        eq(priceGroupRegions.priceGroupId, groupId),
        regionIds.length === 0 ? undefined : notInArray(priceGroupRegions.regionId, [...regionIds]),
      ),
    );
  if (regionIds.length === 0) return;
  const existing = await tx
    .select({ regionId: priceGroupRegions.regionId })
    .from(priceGroupRegions)
    .where(eq(priceGroupRegions.priceGroupId, groupId));
  const have = new Set(existing.map((row) => row.regionId));
  const adding = regionIds.filter((id) => !have.has(id));
  if (adding.length === 0) return;
  await tx.insert(priceGroupRegions).values(
    adding.map((regionId) => ({
      id: newId(),
      priceGroupId: groupId,
      regionId,
      createdBy: actorId,
    })),
  );
}

// ---------------------------------------------------------------------------------------------
// Prices

export async function findPrice(
  database: DbOrTx,
  groupId: string,
  variantId: string,
): Promise<PriceGroupPriceRow | undefined> {
  const [row] = await database
    .select()
    .from(priceGroupPrices)
    .where(
      and(eq(priceGroupPrices.priceGroupId, groupId), eq(priceGroupPrices.variantId, variantId)),
    );
  return row;
}

export async function upsertPrice(
  tx: Tx,
  row: {
    id: string;
    priceGroupId: string;
    variantId: string;
    pricePaisa: number | null;
    updatedAt: Date;
    updatedBy: string | null;
  },
): Promise<void> {
  await tx
    .insert(priceGroupPrices)
    .values(row)
    .onConflictDoUpdate({
      target: [priceGroupPrices.priceGroupId, priceGroupPrices.variantId],
      set: { pricePaisa: row.pricePaisa, updatedAt: row.updatedAt, updatedBy: row.updatedBy },
    });
}

/** The group's prices of these SKUs (only those it has). */
export async function pricesOf(
  database: DbOrTx,
  groupId: string,
  variantIds: readonly string[],
): Promise<Map<string, number>> {
  if (variantIds.length === 0) return new Map();
  const rows = await database
    .select({ variantId: priceGroupPrices.variantId, pricePaisa: priceGroupPrices.pricePaisa })
    .from(priceGroupPrices)
    .where(
      and(
        eq(priceGroupPrices.priceGroupId, groupId),
        inArray(priceGroupPrices.variantId, [...new Set(variantIds)]),
        isNotNull(priceGroupPrices.pricePaisa),
      ),
    );
  return new Map(
    rows.flatMap((row) => (row.pricePaisa === null ? [] : [[row.variantId, row.pricePaisa]])),
  );
}

export async function priceCounts(
  database: DbOrTx,
  groupIds: readonly string[],
): Promise<Map<string, number>> {
  if (groupIds.length === 0) return new Map();
  const rows = await database
    .select({ groupId: priceGroupPrices.priceGroupId, count: sql<number>`count(*)::int` })
    .from(priceGroupPrices)
    .where(
      and(
        inArray(priceGroupPrices.priceGroupId, [...groupIds]),
        isNotNull(priceGroupPrices.pricePaisa),
      ),
    )
    .groupBy(priceGroupPrices.priceGroupId);
  return new Map(rows.map((row) => [row.groupId, row.count]));
}

export async function listPrices(
  database: DbOrTx,
  groupId: string,
  page: { page: number; pageSize: number; sort: { direction: "asc" | "desc" } },
) {
  const where = and(
    eq(priceGroupPrices.priceGroupId, groupId),
    isNotNull(priceGroupPrices.pricePaisa),
  );
  const { limit, offset } = pageWindow(page);
  const order =
    page.sort.direction === "asc" ? sql`${variants.sku} asc` : sql`${variants.sku} desc`;
  const [rows, [count]] = await Promise.all([
    database
      .select({
        price: priceGroupPrices,
        sku: variants.sku,
        variantName: variants.name,
        basePricePaisa: variants.pricePaisa,
        productName: products.name,
      })
      .from(priceGroupPrices)
      .innerJoin(variants, eq(variants.id, priceGroupPrices.variantId))
      .innerJoin(products, eq(products.id, variants.productId))
      .where(where)
      .orderBy(order, asc(priceGroupPrices.id))
      .limit(limit)
      .offset(offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(priceGroupPrices)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

/** A group price of the SKU above `mrpPaisa`, if any (the MRP guard, docs/07 §3.2). */
export async function priceAbove(
  database: DbOrTx,
  variantId: string,
  mrpPaisa: number,
): Promise<{ priceGroupId: string; pricePaisa: number } | undefined> {
  const [row] = await database
    .select({
      priceGroupId: priceGroupPrices.priceGroupId,
      pricePaisa: priceGroupPrices.pricePaisa,
    })
    .from(priceGroupPrices)
    .where(
      and(
        eq(priceGroupPrices.variantId, variantId),
        sql`${priceGroupPrices.pricePaisa} > ${mrpPaisa}`,
      ),
    )
    .limit(1);
  return row && row.pricePaisa !== null
    ? { priceGroupId: row.priceGroupId, pricePaisa: row.pricePaisa }
    : undefined;
}

/**
 * The active price group of a branch: that of its region, else of the nearest parent region with
 * one (regions nest at most three levels).
 */
export async function groupOfBranch(
  database: DbOrTx,
  branchId: string,
): Promise<PriceGroupRow | undefined> {
  const result = await database.execute<{ id: string }>(sql`
    with recursive chain as (
      select r.id, r.parent_id, 0 as depth
      from regions r join branches b on b.region_id = r.id
      where b.id = ${branchId}
      union all
      select p.id, p.parent_id, c.depth + 1
      from regions p join chain c on p.id = c.parent_id
      where c.depth < 5
    )
    select g.id
    from chain
    join price_group_regions m on m.region_id = chain.id
    join price_groups g on g.id = m.price_group_id
    where g.is_active
    order by chain.depth
    limit 1`);
  const id = result.rows[0]?.id;
  return id ? findGroup(database, id) : undefined;
}
