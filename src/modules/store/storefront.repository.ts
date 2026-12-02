import { and, asc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  banners,
  branches,
  business,
  creditAccounts,
  deliverySlots,
  deliveryZones,
  featuredProducts,
  files,
} from "../../db/schema";

export type ZoneRow = typeof deliveryZones.$inferSelect;
export type SlotRow = typeof deliverySlots.$inferSelect;
export type BannerRow = typeof banners.$inferSelect;

const OPEN_STATUSES = sql`('placed','confirmed','picking','packed','out_for_delivery')`;

// ---------------------------------------------------------------------------------------------
// Zones and slots

/** `branchIds` "all" for an owner; otherwise only those branches. */
function branchCondition(
  column: typeof deliveryZones.branchId | typeof deliverySlots.branchId,
  scope: readonly string[] | "all",
  branchId: string | undefined,
): SQL | undefined {
  if (branchId) return eq(column, branchId);
  if (scope === "all") return undefined;
  return scope.length === 0 ? sql`false` : inArray(column, [...scope]);
}

export function listZones(
  database: DbOrTx,
  filters: { scope: readonly string[] | "all"; branchId?: string; isActive?: boolean },
): Promise<ZoneRow[]> {
  return database
    .select()
    .from(deliveryZones)
    .where(
      and(
        branchCondition(deliveryZones.branchId, filters.scope, filters.branchId),
        filters.isActive === undefined ? undefined : eq(deliveryZones.isActive, filters.isActive),
      ),
    )
    .orderBy(asc(deliveryZones.branchId), asc(deliveryZones.sortOrder), asc(deliveryZones.name));
}

export async function findZone(database: DbOrTx, id: string): Promise<ZoneRow | undefined> {
  const [row] = await database.select().from(deliveryZones).where(eq(deliveryZones.id, id));
  return row;
}

export async function lockZone(tx: Tx, id: string): Promise<ZoneRow | undefined> {
  const [row] = await tx.select().from(deliveryZones).where(eq(deliveryZones.id, id)).for("update");
  return row;
}

export async function isZoneNameTaken(
  database: DbOrTx,
  branchId: string,
  name: string,
  excludeId?: string,
): Promise<boolean> {
  const result = await database.execute<{ id: string }>(sql`
    select id from delivery_zones
    where branch_id = ${branchId} and lower(name) = lower(${name})
      ${excludeId ? sql`and id <> ${excludeId}` : sql``}
    limit 1`);
  return result.rows.length > 0;
}

export async function insertZone(tx: Tx, row: typeof deliveryZones.$inferInsert): Promise<ZoneRow> {
  const [created] = await tx.insert(deliveryZones).values(row).returning();
  if (!created) throw new Error("delivery zone insert returned nothing");
  return created;
}

export async function updateZone(
  tx: Tx,
  id: string,
  changes: Partial<typeof deliveryZones.$inferInsert>,
): Promise<ZoneRow> {
  const [row] = await tx
    .update(deliveryZones)
    .set(changes)
    .where(eq(deliveryZones.id, id))
    .returning();
  if (!row) throw new Error("delivery zone update returned nothing");
  return row;
}

/** Open orders per zone. */
export async function openOrdersByZone(
  database: DbOrTx,
  zoneIds: readonly string[],
): Promise<Map<string, number>> {
  if (zoneIds.length === 0) return new Map();
  const result = await database.execute<{ zone_id: string; n: number }>(sql`
    select zone_id, count(*)::int as n from orders
    where zone_id in (${sql.join(
      zoneIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    )}) and status in ${OPEN_STATUSES}
    group by zone_id`);
  return new Map(result.rows.map((row) => [row.zone_id, row.n]));
}

export function listSlots(
  database: DbOrTx,
  filters: { scope: readonly string[] | "all"; branchId?: string; isActive?: boolean },
): Promise<SlotRow[]> {
  return database
    .select()
    .from(deliverySlots)
    .where(
      and(
        branchCondition(deliverySlots.branchId, filters.scope, filters.branchId),
        filters.isActive === undefined ? undefined : eq(deliverySlots.isActive, filters.isActive),
      ),
    )
    .orderBy(asc(deliverySlots.branchId), asc(deliverySlots.weekday), asc(deliverySlots.startTime));
}

export async function findSlot(database: DbOrTx, id: string): Promise<SlotRow | undefined> {
  const [row] = await database.select().from(deliverySlots).where(eq(deliverySlots.id, id));
  return row;
}

export async function lockSlot(tx: Tx, id: string): Promise<SlotRow | undefined> {
  const [row] = await tx.select().from(deliverySlots).where(eq(deliverySlots.id, id)).for("update");
  return row;
}

export async function isSlotWindowTaken(
  database: DbOrTx,
  branchId: string,
  weekday: number,
  startTime: string,
  excludeId?: string,
): Promise<boolean> {
  const result = await database.execute<{ id: string }>(sql`
    select id from delivery_slots
    where branch_id = ${branchId} and weekday = ${weekday} and start_time = ${startTime}::time
      ${excludeId ? sql`and id <> ${excludeId}` : sql``}
    limit 1`);
  return result.rows.length > 0;
}

export async function insertSlot(tx: Tx, row: typeof deliverySlots.$inferInsert): Promise<SlotRow> {
  const [created] = await tx.insert(deliverySlots).values(row).returning();
  if (!created) throw new Error("delivery slot insert returned nothing");
  return created;
}

export async function updateSlot(
  tx: Tx,
  id: string,
  changes: Partial<typeof deliverySlots.$inferInsert>,
): Promise<SlotRow> {
  const [row] = await tx
    .update(deliverySlots)
    .set(changes)
    .where(eq(deliverySlots.id, id))
    .returning();
  if (!row) throw new Error("delivery slot update returned nothing");
  return row;
}

/** Open orders booked into each slot on `fromDate` or later. */
export async function openOrdersBySlot(
  database: DbOrTx,
  slotIds: readonly string[],
  fromDate: string,
): Promise<Map<string, number>> {
  if (slotIds.length === 0) return new Map();
  const result = await database.execute<{ slot_id: string; n: number }>(sql`
    select slot_id, count(*)::int as n from orders
    where slot_id in (${sql.join(
      slotIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    )}) and slot_date >= ${fromDate}::date and status in ${OPEN_STATUSES}
    group by slot_id`);
  return new Map(result.rows.map((row) => [row.slot_id, row.n]));
}

export async function branchRows(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, { id: string; code: string; name: string }>> {
  if (ids.length === 0) return new Map();
  const rows = await database
    .select({ id: branches.id, code: branches.code, name: branches.name })
    .from(branches)
    .where(inArray(branches.id, [...new Set(ids)]));
  return new Map(rows.map((row) => [row.id, row]));
}

// ---------------------------------------------------------------------------------------------
// Banners

export function listBanners(
  database: DbOrTx,
  placement: BannerRow["placement"] | undefined,
): Promise<(BannerRow & { storageKey: string; visibility: "public" | "private" })[]> {
  return database
    .select({
      id: banners.id,
      title: banners.title,
      imageFileId: banners.imageFileId,
      link: banners.link,
      placement: banners.placement,
      sortOrder: banners.sortOrder,
      startsAt: banners.startsAt,
      endsAt: banners.endsAt,
      isActive: banners.isActive,
      createdAt: banners.createdAt,
      updatedAt: banners.updatedAt,
      createdBy: banners.createdBy,
      updatedBy: banners.updatedBy,
      storageKey: files.storageKey,
      visibility: files.visibility,
    })
    .from(banners)
    .innerJoin(files, eq(files.id, banners.imageFileId))
    .where(placement ? eq(banners.placement, placement) : undefined)
    .orderBy(asc(banners.placement), asc(banners.sortOrder), asc(banners.createdAt));
}

/** Banners shown now at a placement. */
export async function liveBanners(
  database: DbOrTx,
  placement: BannerRow["placement"],
  now: Date,
): Promise<{ id: string; title: string; link: string | null; storageKey: string }[]> {
  return database
    .select({
      id: banners.id,
      title: banners.title,
      link: banners.link,
      storageKey: files.storageKey,
    })
    .from(banners)
    .innerJoin(files, eq(files.id, banners.imageFileId))
    .where(
      and(
        eq(banners.placement, placement),
        eq(banners.isActive, true),
        eq(files.visibility, "public"),
        sql`(${banners.startsAt} is null or ${banners.startsAt} <= ${now.toISOString()}::timestamptz)`,
        sql`(${banners.endsAt} is null or ${banners.endsAt} > ${now.toISOString()}::timestamptz)`,
      ),
    )
    .orderBy(asc(banners.sortOrder), asc(banners.createdAt));
}

export async function findBanner(database: DbOrTx, id: string): Promise<BannerRow | undefined> {
  const [row] = await database.select().from(banners).where(eq(banners.id, id));
  return row;
}

export async function lockBanner(tx: Tx, id: string): Promise<BannerRow | undefined> {
  const [row] = await tx.select().from(banners).where(eq(banners.id, id)).for("update");
  return row;
}

export async function insertBanner(tx: Tx, row: typeof banners.$inferInsert): Promise<BannerRow> {
  const [created] = await tx.insert(banners).values(row).returning();
  if (!created) throw new Error("banner insert returned nothing");
  return created;
}

export async function updateBanner(
  tx: Tx,
  id: string,
  changes: Partial<typeof banners.$inferInsert>,
): Promise<BannerRow> {
  const [row] = await tx.update(banners).set(changes).where(eq(banners.id, id)).returning();
  if (!row) throw new Error("banner update returned nothing");
  return row;
}

export async function deleteBanner(tx: Tx, id: string): Promise<void> {
  await tx.delete(banners).where(eq(banners.id, id));
}

// ---------------------------------------------------------------------------------------------
// Featured products

export type FeaturedRow = {
  product_id: string;
  sort_order: number;
  name: string;
  slug: string;
  status: string;
  is_online: boolean;
  restricted_class: string | null;
  image_key: string | null;
};

export async function featured(database: DbOrTx): Promise<FeaturedRow[]> {
  const result = await database.execute<FeaturedRow>(sql`
    select f.product_id, f.sort_order, p.name, p.slug, p.status::text as status, p.is_online,
      p.restricted_class::text as restricted_class,
      (select fl.storage_key from product_images pi join files fl on fl.id = pi.file_id
        where pi.product_id = p.id and fl.visibility = 'public'
        order by pi.sort_order, pi.id limit 1) as image_key
    from featured_products f join products p on p.id = f.product_id
    order by f.sort_order, p.name`);
  return result.rows;
}

/** Of the given products, those active and sold online. */
export async function onlineProductIds(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const result = await database.execute<{ id: string }>(sql`
    select id from products where id in (${sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    )}) and status = 'active' and is_online`);
  return new Set(result.rows.map((row) => row.id));
}

export async function replaceFeatured(
  tx: Tx,
  productIds: readonly string[],
  actorId: string,
): Promise<void> {
  await tx.execute(sql`lock table featured_products in share row exclusive mode`);
  await tx.delete(featuredProducts);
  if (productIds.length === 0) return;
  await tx.insert(featuredProducts).values(
    productIds.map((productId, index) => ({
      productId,
      sortOrder: index + 1,
      createdBy: actorId,
    })),
  );
}

// ---------------------------------------------------------------------------------------------
// Shop details and the customer's account

export async function businessInfo(database: DbOrTx) {
  const [row] = await database
    .select({
      name: business.name,
      logoFileId: business.logoFileId,
      address: business.address,
      phone: business.phone,
      email: business.email,
      website: business.website,
      legalName: business.legalName,
      tradeLicenceNo: business.tradeLicenceNo,
      vatRegistered: business.vatRegistered,
      bin: business.bin,
      tin: business.tin,
      dbid: business.dbid,
    })
    .from(business);
  return row;
}

export async function creditAccountOf(database: DbOrTx, customerId: string) {
  const [row] = await database
    .select({
      limitPaisa: creditAccounts.limitPaisa,
      balancePaisa: creditAccounts.balancePaisa,
      status: creditAccounts.status,
      allowedChannels: creditAccounts.allowedChannels,
    })
    .from(creditAccounts)
    .where(eq(creditAccounts.customerId, customerId));
  return row;
}
