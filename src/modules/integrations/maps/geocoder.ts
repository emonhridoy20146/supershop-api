/**
 * Address geocoder (INT-15, D-216): Barikoi's Rupantor geocoder reads a typed Bangladeshi
 * address into a point and its administrative levels. District and division spellings are mapped
 * to the official names; anything the service does not say stays null. The key stays on the
 * server and is never logged.
 */
import {
  canonicalDistrict,
  canonicalDivision,
  type GeoPoint,
  type GeocodedAddressDto,
  type Geocoder,
} from "@supershop/shared";
import { env } from "../../../config/env";
import { GatewayUnavailableError, text } from "../payments/types";

export interface GeocoderAdapter {
  readonly name: Geocoder;
  /** Null when the service cannot read the address. */
  geocode(address: string, now: Date): Promise<GeocodedAddressDto | null>;
}

const RUPANTOR_URL = "https://barikoi.xyz/v2/api/search/rupantor/geocode";
const TIMEOUT_MS = 15_000;
const PERCENT_TO_BP = 100;
const MAX_BP = 10_000;

const number = (value: unknown): number | null => {
  const parsed = typeof value === "string" ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : null;
};

const words = (value: unknown): string | null => {
  const found = text(value).trim();
  return found === "" ? null : found;
};

function pointOf(row: Record<string, unknown>): GeoPoint | null {
  const lat = number(row.latitude);
  const lng = number(row.longitude);
  return lat === null || lng === null ? null : { lat, lng };
}

/** Barikoi's answer → ours; null when it carries no place. */
export function readRupantor(
  answer: Record<string, unknown>,
  now: Date,
): GeocodedAddressDto | null {
  const place = answer.geocoded_address as Record<string, unknown> | undefined;
  if (!place || typeof place !== "object") return null;
  const percent = number(answer.confidence_score_percentage);
  const confidenceBp =
    percent === null ? null : Math.min(Math.max(Math.round(percent * PERCENT_TO_BP), 0), MAX_BP);
  const result = {
    provider: "barikoi" as const,
    formatted: words(answer.fixed_address) ?? words(place.Address) ?? words(place.address),
    location: pointOf(place),
    division: canonicalDivision(words(place.division)),
    district: canonicalDistrict(words(place.district) ?? words(place.city)),
    upazila: words(place.sub_district) ?? words(place.thana),
    union: words(place.union),
    area: words(place.area),
    postcode: words(place.postCode) ?? words(place.postcode),
    confidenceBp,
    complete: text(answer.address_status).toLowerCase() === "complete",
    geocodedAt: now.toISOString(),
  };
  return result.location === null && result.district === null ? null : result;
}

export function barikoiGeocoder(key: string): GeocoderAdapter {
  return {
    name: "barikoi",
    async geocode(address, now) {
      const url = new URL(RUPANTOR_URL);
      url.searchParams.set("api_key", key);
      const form = new URLSearchParams({ q: address, thana: "yes", district: "yes", bangla: "no" });
      let response: Response;
      try {
        response = await fetch(url, {
          method: "POST",
          headers: { accept: "application/json" },
          body: form,
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (error) {
        const reason = error instanceof Error ? error.name : "error";
        throw new GatewayUnavailableError("Barikoi", `unreachable (${reason})`);
      }
      let answer: unknown;
      try {
        answer = await response.json();
      } catch {
        throw new GatewayUnavailableError(
          "Barikoi",
          `answered ${String(response.status)} without JSON`,
        );
      }
      if (typeof answer !== "object" || answer === null || Array.isArray(answer)) {
        throw new GatewayUnavailableError("Barikoi", "answered oddly");
      }
      return readRupantor(answer as Record<string, unknown>, now);
    },
  };
}

/** The fake geocoder's one known place: Mirpur 10, Dhaka, read with 90 % confidence. */
const MIRPUR_10: GeoPoint = { lat: 23.8069, lng: 90.3687 };
const FAKE_CONFIDENCE_BP = 9000;

/** Development and tests: reads any address mentioning Mirpur; others are not found. */
export function fakeGeocoder(): GeocoderAdapter {
  return {
    name: "fake",
    geocode: (address, now) =>
      Promise.resolve(
        address.toLowerCase().includes("mirpur")
          ? {
              provider: "fake",
              formatted: "Mirpur 10, Mirpur, Dhaka",
              location: MIRPUR_10,
              division: "Dhaka",
              district: "Dhaka",
              upazila: "Mirpur",
              union: null,
              area: "Mirpur 10",
              postcode: "1216",
              confidenceBp: FAKE_CONFIDENCE_BP,
              complete: true,
              geocodedAt: now.toISOString(),
            }
          : null,
      ),
  };
}

let built: GeocoderAdapter | null | undefined;

/** The geocoder this server is set up for, or null. */
export function geocoderAdapter(): GeocoderAdapter | null {
  if (built === undefined) {
    const modes: Readonly<Record<typeof env.GEOCODER_MODE, () => GeocoderAdapter | null>> = {
      none: () => null,
      fake: fakeGeocoder,
      barikoi: () => barikoiGeocoder(env.BARIKOI_API_KEY ?? ""),
    };
    built = modes[env.GEOCODER_MODE]();
  }
  return built;
}
