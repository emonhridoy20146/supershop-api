/**
 * Address search (INT-11, D-171) for the checkout and the back office, through the configured
 * map service. Without one the endpoints answer empty (typing the address still works).
 */
import type { GeoPoint, MapPlaceDto, MapSuggestionDto } from "@supershop/shared";
import { notFound } from "../../lib/errors";
import { logger } from "../../lib/logger";
import { mapsAdapter } from "../integrations/maps";

export async function autocomplete(query: {
  q: string;
  lat?: number | undefined;
  lng?: number | undefined;
}): Promise<MapSuggestionDto[]> {
  const adapter = mapsAdapter();
  if (!adapter) return [];
  const near: GeoPoint | null =
    query.lat !== undefined && query.lng !== undefined ? { lat: query.lat, lng: query.lng } : null;
  try {
    return await adapter.autocomplete(query.q, near);
  } catch (error) {
    logger.warn(
      { reason: error instanceof Error ? error.message : "unknown" },
      "map search failed",
    );
    return [];
  }
}

export async function place(placeId: string): Promise<MapPlaceDto> {
  const adapter = mapsAdapter();
  const found = adapter ? await adapter.place(placeId) : null;
  if (!found) throw notFound("Place");
  return found;
}

export async function reverse(point: GeoPoint): Promise<MapPlaceDto> {
  const adapter = mapsAdapter();
  const found = adapter ? await adapter.reverse(point) : null;
  if (!found) throw notFound("Place");
  return found;
}
