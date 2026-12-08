/**
 * Courier adapters (INT-03, D-171): one interface per courier, vendor code stays inside its file.
 * Every answer is read defensively; a courier that does not answer is `CourierUnavailableError`,
 * never a guessed status. Keys are never logged.
 */
import type {
  CourierBookingStatus,
  CourierLocationLevel,
  CourierProvider,
} from "@supershop/shared";

/** A courier location: its id and name (some couriers take ids, some names). */
export interface CourierPlace {
  readonly id: string;
  readonly name: string;
}

export interface ParcelRequest {
  /** Our booking id: the courier's merchant order / invoice reference. */
  readonly reference: string;
  readonly orderNumber: string;
  readonly recipient: {
    readonly name: string;
    readonly phone: string;
    /** One line: house/road, area, upazila, district, postcode. */
    readonly address: string;
    readonly area: string | null;
    readonly upazila: string | null;
    readonly district: string | null;
    readonly postcode: string | null;
  };
  /** INT-14 (D-215): the courier's own ids for the address, from the location mapping. */
  readonly location: {
    readonly city: CourierPlace | null;
    readonly zone: CourierPlace | null;
    readonly area: CourierPlace | null;
  };
  /** The shop the parcel is picked up from. */
  readonly pickup: {
    readonly name: string;
    readonly phone: string | null;
    readonly address: string | null;
  };
  readonly codPaisa: number;
  readonly declaredValuePaisa: number;
  readonly weightGrams: number;
  readonly itemCount: number;
  readonly instructions: string | null;
}

export interface ParcelBooked {
  readonly consignmentId: string;
  readonly trackingCode: string;
  readonly chargePaisa: number | null;
}

export interface ParcelState {
  /** Null when the courier's word is not one we act on (e.g. "hold", "in review"). */
  readonly status: Exclude<CourierBookingStatus, "requested" | "failed"> | null;
  readonly collectedPaisa: number | null;
  readonly chargePaisa: number | null;
  readonly note: string | null;
}

/** One row of a courier's location list (INT-14). */
export interface CourierLocationRow {
  readonly level: CourierLocationLevel;
  readonly externalId: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly postcode: string | null;
}

/** A customer's delivery record with the courier network (INT-13). */
export interface PhoneRecord {
  readonly parcels: number;
  readonly delivered: number;
  readonly returned: number;
  readonly note: string | null;
}

export interface CourierAdapter {
  readonly name: CourierProvider;
  readonly mode: "fake" | "sandbox" | "live";
  book(request: ParcelRequest): Promise<ParcelBooked>;
  track(consignmentId: string): Promise<ParcelState>;
  cancel(consignmentId: string): Promise<void>;
  trackingUrl(trackingCode: string): string;
  /** The courier's whole location list, when its API offers one (INT-14). */
  locations?(): Promise<readonly CourierLocationRow[]>;
  /** The phone's delivery record across the courier's merchants, when offered (INT-13). */
  phoneRecord?(phone: string): Promise<PhoneRecord>;
}

export class CourierUnavailableError extends Error {
  constructor(courier: string, what: string) {
    super(`${courier} ${what}`);
    this.name = "CourierUnavailableError";
  }
}

const PAISA_PER_TAKA = 100;
const GRAMS_PER_KG = 1000;

/** Taka with decimals from a courier's JSON → paisa; null when absent or not a number. */
export function paisaOfTaka(value: unknown): number | null {
  const number = typeof value === "string" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isFinite(number) || number < 0) return null;
  return Math.round(number * PAISA_PER_TAKA);
}

/** Whole taka for a courier's "amount to collect" (always whole taka; never more than owed). */
export const takaOf = (paisaAmount: number): number => Math.floor(paisaAmount / PAISA_PER_TAKA);

/** Kilograms with one decimal for couriers that take weight in kg. */
export const kgOf = (grams: number): number => Math.ceil(grams / (GRAMS_PER_KG / 10)) / 10;
