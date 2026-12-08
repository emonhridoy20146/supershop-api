/** Queries of courier location lists, their mappings (INT-14) and phone checks (INT-13), D-215. */
import type { CourierLocationLevel, CourierProvider } from "@supershop/shared";
import { and, asc, desc, eq, gte, ilike, inArray, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { courierLocationMaps, courierLocations, courierRiskChecks } from "../../db/schema";
import { rowsOf } from "../reports/report-kit";

export type CourierLocationRecord = typeof courierLocations.$inferSelect;
export type CourierLocationMapRow = typeof courierLocationMaps.$inferSelect;
export type CourierRiskCheckRow = typeof courierRiskChecks.$inferSelect;

export async function listLocations(
  database: DbOrTx,
  filter: {
    courier: CourierProvider;
    level: CourierLocationLevel | undefined;
    parentId: string | undefined;
    q: string | undefined;
    direction: "asc" | "desc";
    limit: number;
    offset: number;
  },
) {
  const where = and(
    eq(courierLocations.courier, filter.courier),
    filter.level ? eq(courierLocations.level, filter.level) : undefined,
    filter.parentId ? eq(courierLocations.parentId, filter.parentId) : undefined,
    filter.q ? ilike(courierLocations.name, filter.q) : undefined,
  );
  const order = filter.direction === "asc" ? asc : desc;
  const rows = await database
    .select()
    .from(courierLocations)
    .where(where)
    .orderBy(order(sql`lower(${courierLocations.name})`), asc(courierLocations.externalId))
    .limit(filter.limit)
    .offset(filter.offset);
  return { rows, total: await database.$count(courierLocations, where) };
}

export async function allLocations(
  database: DbOrTx,
  courier: CourierProvider,
): Promise<CourierLocationRecord[]> {
  return database.select().from(courierLocations).where(eq(courierLocations.courier, courier));
}

/** The named locations of a courier, keyed `level|externalId`. */
export async function locationsByKey(
  database: DbOrTx,
  courier: CourierProvider,
  ids: readonly string[],
): Promise<Map<string, CourierLocationRecord>> {
  if (ids.length === 0) return new Map();
  const rows = await database
    .select()
    .from(courierLocations)
    .where(
      and(eq(courierLocations.courier, courier), inArray(courierLocations.externalId, [...ids])),
    );
  return new Map(rows.map((row) => [`${row.level}|${row.externalId}`, row]));
}

export async function upsertLocations(
  database: DbOrTx,
  rows: readonly (typeof courierLocations.$inferInsert)[],
): Promise<void> {
  const CHUNK = 1000;
  const chunks = Array.from({ length: Math.ceil(rows.length / CHUNK) }, (_, index) =>
    rows.slice(index * CHUNK, (index + 1) * CHUNK),
  );
  await chunks.reduce<Promise<void>>(async (previous, chunk) => {
    await previous;
    await database
      .insert(courierLocations)
      .values([...chunk])
      .onConflictDoUpdate({
        target: [courierLocations.courier, courierLocations.level, courierLocations.externalId],
        set: {
          name: sql`excluded.name`,
          parentId: sql`excluded.parent_id`,
          postcode: sql`excluded.postcode`,
          isActive: true,
          syncedAt: sql`excluded.synced_at`,
        },
      });
  }, Promise.resolve());
}

/** Switches off the courier's rows not refreshed at `syncedAt`; returns how many. */
export async function deactivateStale(
  database: DbOrTx,
  courier: CourierProvider,
  syncedAt: Date,
): Promise<number> {
  const rows = await database
    .update(courierLocations)
    .set({ isActive: false })
    .where(
      and(
        eq(courierLocations.courier, courier),
        eq(courierLocations.isActive, true),
        sql`${courierLocations.syncedAt} < ${syncedAt.toISOString()}::timestamptz`,
      ),
    )
    .returning({ id: courierLocations.externalId });
  return rows.length;
}

// Mappings ----------------------------------------------------------------------------------

export async function listMaps(
  database: DbOrTx,
  filter: {
    courier: CourierProvider | undefined;
    q: string | undefined;
    order: SQL;
    limit: number;
    offset: number;
  },
) {
  const where = and(
    filter.courier ? eq(courierLocationMaps.courier, filter.courier) : undefined,
    filter.q
      ? sql`concat_ws(' ', ${courierLocationMaps.district}, ${courierLocationMaps.upazila}, ${courierLocationMaps.area}) ilike ${filter.q}`
      : undefined,
  );
  const rows = await database
    .select()
    .from(courierLocationMaps)
    .where(where)
    .orderBy(filter.order, asc(courierLocationMaps.id))
    .limit(filter.limit)
    .offset(filter.offset);
  return { rows, total: await database.$count(courierLocationMaps, where) };
}

export const MAP_SORT: Readonly<Record<"district" | "updatedAt", SQL>> = {
  district: sql`lower(${courierLocationMaps.district}), lower(coalesce(${courierLocationMaps.upazila}, '')), lower(coalesce(${courierLocationMaps.area}, ''))`,
  updatedAt: sql`${courierLocationMaps.updatedAt}`,
};

export async function findMap(database: DbOrTx, id: string) {
  const [row] = await database
    .select()
    .from(courierLocationMaps)
    .where(eq(courierLocationMaps.id, id));
  return row ?? null;
}

const placeKey = (value: string | null) => sql`lower(coalesce(${value}::text, ''))`;

/** The mapping of exactly this place, if any. */
export async function findMapOfPlace(
  database: DbOrTx,
  place: {
    courier: CourierProvider;
    district: string;
    upazila: string | null;
    area: string | null;
  },
) {
  const [row] = await database
    .select()
    .from(courierLocationMaps)
    .where(
      and(
        eq(courierLocationMaps.courier, place.courier),
        sql`lower(${courierLocationMaps.district}) = lower(${place.district.trim()})`,
        sql`lower(coalesce(${courierLocationMaps.upazila}, '')) = ${placeKey(place.upazila?.trim() ?? null)}`,
        sql`lower(coalesce(${courierLocationMaps.area}, '')) = ${placeKey(place.area?.trim() ?? null)}`,
      ),
    );
  return row ?? null;
}

/** Mappings that cover the place: the district's, the upazila's and the area's. */
export async function mapsCovering(
  database: DbOrTx,
  place: {
    courier: CourierProvider;
    district: string;
    upazila: string | null;
    area: string | null;
  },
): Promise<CourierLocationMapRow[]> {
  return database
    .select()
    .from(courierLocationMaps)
    .where(
      and(
        eq(courierLocationMaps.courier, place.courier),
        sql`lower(${courierLocationMaps.district}) = lower(${place.district.trim()})`,
        sql`(${courierLocationMaps.upazila} is null or lower(${courierLocationMaps.upazila}) = ${placeKey(place.upazila?.trim() ?? null)})`,
        sql`(${courierLocationMaps.area} is null or lower(${courierLocationMaps.area}) = ${placeKey(place.area?.trim() ?? null)})`,
      ),
    );
}

export async function insertMap(
  database: DbOrTx,
  row: typeof courierLocationMaps.$inferInsert,
): Promise<void> {
  await database.insert(courierLocationMaps).values(row);
}

export async function updateMap(
  database: DbOrTx,
  id: string,
  values: Partial<typeof courierLocationMaps.$inferInsert>,
): Promise<void> {
  await database
    .update(courierLocationMaps)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(courierLocationMaps.id, id));
}

export async function deleteMap(database: DbOrTx, id: string): Promise<void> {
  await database.delete(courierLocationMaps).where(eq(courierLocationMaps.id, id));
}

/** Places courier orders went to since `since`, with how many orders (busiest first). */
export async function recentPlaces(database: DbOrTx, since: Date) {
  const rows = await rowsOf(
    database,
    sql`
    select o.address->>'district' as district,
      coalesce(nullif(o.address->>'upazila', ''), nullif(o.geocoded->>'upazila', '')) as upazila,
      coalesce(nullif(o.address->>'area', ''), nullif(o.geocoded->>'area', '')) as area,
      count(*)::int as orders
    from orders o
    where o.fulfilment = 'courier' and o.created_at >= ${since.toISOString()}::timestamptz
      and coalesce(o.address->>'district', '') <> ''
    group by 1, 2, 3
    order by 4 desc, 1, 2, 3
    limit 500`,
  );
  return rows.map((row) => ({
    district: String(row.district),
    upazila: row.upazila === null ? null : String(row.upazila),
    area: row.area === null ? null : String(row.area),
    orders: Number(row.orders),
  }));
}

// Phone checks ------------------------------------------------------------------------------

export async function latestCheck(
  database: DbOrTx,
  phone: string,
  since: Date,
): Promise<CourierRiskCheckRow | null> {
  const [row] = await database
    .select()
    .from(courierRiskChecks)
    .where(and(eq(courierRiskChecks.phone, phone), gte(courierRiskChecks.checkedAt, since)))
    .orderBy(desc(courierRiskChecks.checkedAt))
    .limit(1);
  return row ?? null;
}

export async function findCheck(database: DbOrTx, id: string) {
  const [row] = await database.select().from(courierRiskChecks).where(eq(courierRiskChecks.id, id));
  return row ?? null;
}

export async function insertCheck(
  database: DbOrTx,
  row: typeof courierRiskChecks.$inferInsert,
): Promise<void> {
  await database.insert(courierRiskChecks).values(row);
}
