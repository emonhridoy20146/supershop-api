/**
 * The map service behind one adapter (INT-11, D-171): Google Places (new) and Geocoding, or
 * Barikoi (Bangladesh-specific). The key stays on the server: browsers ask our public endpoints.
 * Answers are read defensively; a service that does not answer is `GatewayUnavailableError`.
 */
import type { GeoPoint, MapPlaceDto, MapSuggestionDto } from "@supershop/shared";
import { readJson, text, type GatewayUnavailableError } from "../payments/types";

export type { GatewayUnavailableError };

export interface MapsAdapter {
  readonly name: "google" | "barikoi" | "fake";
  autocomplete(query: string, near: GeoPoint | null): Promise<MapSuggestionDto[]>;
  place(placeId: string): Promise<MapPlaceDto | null>;
  reverse(point: GeoPoint): Promise<MapPlaceDto | null>;
}

const SUGGESTIONS_MAX = 8;
const BIAS_RADIUS_M = 30_000;
const COORDINATE_DECIMALS = 6;

const number = (value: unknown): number | null => {
  const parsed = typeof value === "string" ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : null;
};

const pointOf = (lat: unknown, lng: unknown): GeoPoint | null => {
  const latitude = number(lat);
  const longitude = number(lng);
  return latitude === null || longitude === null ? null : { lat: latitude, lng: longitude };
};

// Google -----------------------------------------------------------------------------------------

type GoogleComponent = { longText?: string; long_name?: string; types?: string[] };

function googleParts(components: readonly GoogleComponent[]) {
  const of = (...types: string[]) =>
    components.find((component) => types.some((type) => component.types?.includes(type)));
  const name = (component: GoogleComponent | undefined) =>
    component ? (component.longText ?? component.long_name ?? null) : null;
  return {
    area: name(of("sublocality_level_1", "sublocality", "neighborhood")),
    upazila: name(of("administrative_area_level_3", "locality")),
    district: name(of("administrative_area_level_2"))?.replace(/ District$/, "") ?? null,
    postcode: name(of("postal_code")),
  };
}

export function googleMaps(key: string): MapsAdapter {
  const headers = { "X-Goog-Api-Key": key, "content-type": "application/json" };
  return {
    name: "google",
    async autocomplete(query, near) {
      const answer = await readJson(
        "Google Maps",
        "https://places.googleapis.com/v1/places:autocomplete",
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            input: query,
            includedRegionCodes: ["bd"],
            ...(near
              ? {
                  locationBias: {
                    circle: {
                      center: { latitude: near.lat, longitude: near.lng },
                      radius: BIAS_RADIUS_M,
                    },
                  },
                }
              : {}),
          }),
        },
      );
      const suggestions = Array.isArray(answer.suggestions)
        ? (answer.suggestions as Record<string, unknown>[])
        : [];
      return suggestions.slice(0, SUGGESTIONS_MAX).flatMap((suggestion) => {
        const prediction = suggestion.placePrediction as Record<string, unknown> | undefined;
        const format = prediction?.structuredFormat as
          Record<string, Record<string, unknown>> | undefined;
        const placeId = text(prediction?.placeId);
        if (!placeId) return [];
        return [
          {
            placeId,
            text:
              text(format?.mainText?.text) ||
              text((prediction?.text as Record<string, unknown> | undefined)?.text),
            secondary: text(format?.secondaryText?.text) || null,
          },
        ];
      });
    },
    async place(placeId) {
      const answer = await readJson(
        "Google Maps",
        `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`,
        {
          method: "GET",
          headers: {
            ...headers,
            "X-Goog-FieldMask": "id,formattedAddress,location,addressComponents",
          },
        },
      );
      const location = answer.location as Record<string, unknown> | undefined;
      const point = pointOf(location?.latitude, location?.longitude);
      if (!point) return null;
      const components = Array.isArray(answer.addressComponents)
        ? (answer.addressComponents as GoogleComponent[])
        : [];
      return {
        placeId,
        text: text(answer.formattedAddress),
        location: point,
        ...googleParts(components),
      };
    },
    async reverse(point) {
      const url = new URL("https://maps.googleapis.com/maps/api/geocode/json");
      url.searchParams.set(
        "latlng",
        `${point.lat.toFixed(COORDINATE_DECIMALS)},${point.lng.toFixed(COORDINATE_DECIMALS)}`,
      );
      url.searchParams.set("key", key);
      const answer = await readJson("Google Maps", url.toString(), {
        method: "GET",
        headers: { accept: "application/json" },
      });
      const [first] = Array.isArray(answer.results)
        ? (answer.results as Record<string, unknown>[])
        : [];
      if (!first) return null;
      const components = Array.isArray(first.address_components)
        ? (first.address_components as GoogleComponent[])
        : [];
      return {
        placeId: text(first.place_id),
        text: text(first.formatted_address),
        location: point,
        ...googleParts(components),
      };
    },
  };
}

// Barikoi ----------------------------------------------------------------------------------------

const BARIKOI = "https://barikoi.xyz/v2/api";

function barikoiPlace(row: Record<string, unknown>, fallback: GeoPoint | null): MapPlaceDto | null {
  const point = pointOf(row.latitude, row.longitude) ?? fallback;
  if (!point) return null;
  return {
    // Barikoi has no place lookup by id: the id carries the point, read back by `reverse`.
    placeId: `${String(point.lat)},${String(point.lng)}`,
    text: text(row.address) || text(row.Address),
    location: point,
    area: text(row.area) || text(row.Area) || null,
    upazila: text(row.thana) || text(row.sub_district) || null,
    district: text(row.district) || text(row.city) || null,
    postcode: text(row.postCode) || text(row.postcode) || text(row.post_code) || null,
  };
}

export function barikoiMaps(key: string): MapsAdapter {
  const get = (path: string, params: Record<string, string>) => {
    const url = new URL(`${BARIKOI}${path}`);
    url.searchParams.set("api_key", key);
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
    return readJson("Barikoi", url.toString(), {
      method: "GET",
      headers: { accept: "application/json" },
    });
  };
  const reverse = async (point: GeoPoint) => {
    const answer = await get("/search/reverse/geocode", {
      latitude: String(point.lat),
      longitude: String(point.lng),
      district: "true",
      post_code: "true",
      thana: "true",
      area: "true",
      address: "true",
    });
    const place = answer.place as Record<string, unknown> | undefined;
    return place ? barikoiPlace(place, point) : null;
  };
  return {
    name: "barikoi",
    async autocomplete(query) {
      const answer = await get("/search/autocomplete/place", {
        q: query,
        city: "",
        bangla: "false",
      });
      const places = Array.isArray(answer.places)
        ? (answer.places as Record<string, unknown>[])
        : [];
      return places.slice(0, SUGGESTIONS_MAX).flatMap((row) => {
        const place = barikoiPlace(row, null);
        if (!place) return [];
        const secondary = [place.area, place.district].filter(Boolean).join(", ");
        return [{ placeId: place.placeId, text: place.text, secondary: secondary || null }];
      });
    },
    async place(placeId) {
      const [lat, lng] = placeId.split(",");
      const point = pointOf(lat, lng);
      return point ? reverse(point) : null;
    },
    reverse,
  };
}

// Fake (development and tests) --------------------------------------------------------------------

export function fakeMaps(): MapsAdapter {
  const satmatha: MapPlaceDto = {
    placeId: "fake-satmatha",
    text: "Satmatha, Bogura",
    location: { lat: 24.8465, lng: 89.3773 },
    area: "Sadar",
    upazila: "Bogura Sadar",
    district: "Bogura",
    postcode: "5800",
  };
  return {
    name: "fake",
    autocomplete: (query) =>
      Promise.resolve(
        query.toLowerCase().startsWith("sat")
          ? [{ placeId: satmatha.placeId, text: satmatha.text, secondary: "Bogura" }]
          : [],
      ),
    place: (placeId) => Promise.resolve(placeId === satmatha.placeId ? satmatha : null),
    reverse: (point) => Promise.resolve({ ...satmatha, location: point }),
  };
}
