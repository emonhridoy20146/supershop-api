/**
 * Address geocoding (INT-15, D-216): typed addresses read by Barikoi into a point and admin
 * levels. Each address is looked up once per `GEOCODE_REUSE_DAYS`; orders are read in the
 * background and the result kept beside (never over) the typed address, so the price and zone
 * the customer saw never change. Courier location mapping falls back on it.
 */
import { createHash } from "node:crypto";
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  type GeocodeResultDto,
  type GeocodedAddressDto,
} from "@supershop/shared";
import { db } from "../../db/client";
import { conflictError, ruleError } from "../../lib/errors";
import { logger } from "../../lib/logger";
import { geocoderAdapter, type GeocoderAdapter } from "../integrations/maps/geocoder";
import { GatewayUnavailableError } from "../integrations/payments/types";
import * as repo from "./geocoding.repository";

const MS_PER_DAY = 86_400_000;
/** A stored answer is reused this long (Barikoi lookups are paid). */
const GEOCODE_REUSE_DAYS = 90;
/** Orders older than this are not read any more. */
const ORDER_WINDOW_DAYS = 7;
const BATCH = 25;

/** The address as compared: lower case, commas and runs of spaces folded to one space. */
export function addressKey(address: string): string {
  // Folds commas and whitespace: "Road 3,  Mirpur" → "road 3 mirpur"; letters stay.
  // https://regex101.com/?regex=%5B%5Cs%2C%5D%2B&testString=Road%203%2C%20%20Mirpur
  const folded = address
    .toLowerCase()
    .replace(/[\s,]+/g, " ")
    .trim();
  return createHash("sha256").update(folded).digest("hex");
}

async function lookUp(
  adapter: GeocoderAdapter,
  address: string,
  fresh: boolean,
  now: Date,
): Promise<GeocodeResultDto> {
  const key = addressKey(address);
  if (!fresh) {
    const stored = await repo.cached(
      db,
      key,
      new Date(now.getTime() - GEOCODE_REUSE_DAYS * MS_PER_DAY),
    );
    if (stored) return { result: stored.result, cached: true };
  }
  const result = await adapter.geocode(address, now);
  await repo.remember(db, { addressKey: key, provider: adapter.name, result, at: now });
  return { result, cached: false };
}

/** `POST /couriers/geocode`: reads one address now (staff checking or fixing an address). */
export async function geocode(
  body: { address: string; fresh: boolean },
  now = new Date(),
): Promise<GeocodeResultDto> {
  const adapter = geocoderAdapter();
  if (!adapter) {
    throw conflictError(CONFLICT_REASONS.INVALID_STATE, "No geocoder is set up on this server");
  }
  try {
    return await lookUp(adapter, body.address, body.fresh, now);
  } catch (error) {
    if (!(error instanceof GatewayUnavailableError)) throw error;
    throw ruleError(BUSINESS_RULES.COURIER_UNAVAILABLE, "The geocoder did not answer");
  }
}

const part = (address: Record<string, unknown>, key: string) =>
  typeof address[key] === "string" ? (address[key] as string) : null;

/** The typed address as one line for the geocoder. */
function lineOf(address: Record<string, unknown>): string {
  return ["line", "area", "upazila", "district", "postcode"]
    .map((key) => part(address, key))
    .filter(Boolean)
    .join(", ");
}

/**
 * Job `address-geocode`: reads recent delivery and courier orders once each. When the service
 * is down the batch stops and the orders wait for the next run; an address it cannot read is
 * recorded as tried, with no result.
 */
export async function geocodeDue(now = new Date()): Promise<{ read: number; unread: number }> {
  const adapter = geocoderAdapter();
  if (!adapter) return { read: 0, unread: 0 };
  const due = await repo.ordersToGeocode(
    db,
    new Date(now.getTime() - ORDER_WINDOW_DAYS * MS_PER_DAY),
    BATCH,
  );
  const totals = await due.reduce<Promise<{ read: number; unread: number; stopped: boolean }>>(
    async (previous, order) => {
      const totals = await previous;
      if (totals.stopped) return totals;
      const address = (order.address ?? {}) as Record<string, unknown>;
      let result: GeocodedAddressDto | null;
      try {
        result = (await lookUp(adapter, lineOf(address), false, now)).result;
      } catch (error) {
        logger.warn(
          { orderId: order.id, reason: error instanceof Error ? error.message : "unknown" },
          "geocoder did not answer; orders wait for the next run",
        );
        return { ...totals, stopped: true };
      }
      await repo.saveGeocoded(db, order.id, result, now);
      return result
        ? { ...totals, read: totals.read + 1 }
        : { ...totals, unread: totals.unread + 1 };
    },
    Promise.resolve({ read: 0, unread: 0, stopped: false }),
  );
  return { read: totals.read, unread: totals.unread };
}
