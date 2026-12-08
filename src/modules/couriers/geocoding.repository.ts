/** Queries of the geocode cache and of orders waiting to be geocoded (INT-15, D-216). */
import type { GeocodedAddressDto, Geocoder } from "@supershop/shared";
import { and, asc, eq, gte, inArray, isNotNull, isNull } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { geocodeCache, orders } from "../../db/schema";

export async function cached(database: DbOrTx, addressKey: string, since: Date) {
  const [row] = await database
    .select()
    .from(geocodeCache)
    .where(and(eq(geocodeCache.addressKey, addressKey), gte(geocodeCache.createdAt, since)));
  return row ?? null;
}

export async function remember(
  database: DbOrTx,
  row: { addressKey: string; provider: Geocoder; result: GeocodedAddressDto | null; at: Date },
): Promise<void> {
  const values = { provider: row.provider, result: row.result, createdAt: row.at };
  await database
    .insert(geocodeCache)
    .values({ addressKey: row.addressKey, ...values })
    .onConflictDoUpdate({ target: geocodeCache.addressKey, set: values });
}

/** Delivery and courier orders placed since `since` that were never sent to the geocoder. */
export async function ordersToGeocode(database: DbOrTx, since: Date, limit: number) {
  return database
    .select({ id: orders.id, address: orders.address })
    .from(orders)
    .where(
      and(
        isNotNull(orders.address),
        isNull(orders.geocodeAttemptedAt),
        inArray(orders.fulfilment, ["delivery", "courier"]),
        gte(orders.createdAt, since),
      ),
    )
    .orderBy(asc(orders.createdAt))
    .limit(limit);
}

export async function saveGeocoded(
  database: DbOrTx,
  id: string,
  geocoded: GeocodedAddressDto | null,
  at: Date,
): Promise<void> {
  await database.update(orders).set({ geocoded, geocodeAttemptedAt: at }).where(eq(orders.id, id));
}
