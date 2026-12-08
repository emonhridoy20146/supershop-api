/**
 * INT-15 (D-216): addresses already read by the geocoder, so each one costs one paid lookup in
 * `GEOCODE_REUSE_DAYS`. Keyed by a hash of the address as normalised; holds no customer link.
 */
import { GEOCODERS, type GeocodedAddressDto } from "@supershop/shared";
import { index, jsonb, pgEnum, pgTable, text } from "drizzle-orm/pg-core";
import { createdAt } from "./columns";

export const geocoderName = pgEnum("geocoder", GEOCODERS);

export const geocodeCache = pgTable(
  "geocode_cache",
  {
    /** sha256 (hex) of the lower-cased address with runs of spaces and commas folded. */
    addressKey: text().primaryKey(),
    provider: geocoderName().notNull(),
    /** Null: the service could not read the address. */
    result: jsonb().$type<GeocodedAddressDto>(),
    createdAt: createdAt(),
  },
  (t) => [index("geocode_cache_created_idx").on(t.createdAt)],
);
