/**
 * Customer personal data sealed at rest (CUS-12, D-244): the mobile number, the address line,
 * area and map position, and the bank details of a transfer claim. Repositories seal on write and
 * open on read, so services and DTOs keep working with plain values. A sealed value is found by
 * its blind index: the whole mobile number, its last four digits, the area, the claim reference.
 */
import { normalizeBdPhone } from "@supershop/shared";
import { sql, type SQL } from "drizzle-orm";
import type { creditTransferClaims, customerAddresses, customers } from "../../db/schema";
import { blindIndex, seal, unseal } from "../../lib/secret-box";

export const CUSTOMER_SEAL_PURPOSES = {
  phone: "customer.phone",
  phoneTail: "customer.phone-tail",
  addressLine: "customer.address-line",
  addressArea: "customer.address-area",
  addressLocation: "customer.address-location",
  bankName: "customer.transfer-bank",
  transferReference: "customer.transfer-reference",
} as const;

/** Digits a search must carry before it is tried against the end of mobile numbers. */
export const PHONE_TAIL_DIGITS = 4;
const COORDINATE_DECIMALS = 6;

/** The row without its blind-index columns (they never leave the repository). */
function withoutIndexes<T extends object, K extends keyof T>(
  row: T,
  keys: readonly K[],
): Omit<T, K> {
  const hidden = new Set<PropertyKey>(keys);
  return Object.fromEntries(Object.entries(row).filter(([key]) => !hidden.has(key))) as Omit<T, K>;
}

function openNullable(purpose: string, sealed: string | null): string | null {
  return sealed === null ? null : unseal(purpose, sealed);
}

/* ---------------------------------------------------------------- mobile number */

type RawCustomer = typeof customers.$inferSelect;
type RawCustomerInsert = typeof customers.$inferInsert;
type SealedCustomerKeys = "legacyPhone" | "phoneEnc" | "phoneHash" | "phoneTail";

export type CustomerRow = Omit<RawCustomer, SealedCustomerKeys> & { phone: string | null };
export type CustomerInsert = Omit<RawCustomerInsert, SealedCustomerKeys> & {
  phone?: string | null | undefined;
};
type SealedPhone = Pick<RawCustomerInsert, SealedCustomerKeys>;

export function phoneHash(phone: string): string {
  return blindIndex(CUSTOMER_SEAL_PURPOSES.phone, phone);
}

export function phoneTailHash(digits: string): string {
  return blindIndex(CUSTOMER_SEAL_PURPOSES.phoneTail, digits.slice(-PHONE_TAIL_DIGITS));
}

/** The sealed columns for a normalised number; `null` clears them. */
export function sealPhone(phone: string | null): SealedPhone {
  if (phone === null) {
    return { phoneEnc: null, phoneHash: null, phoneTail: null, legacyPhone: null };
  }
  return {
    phoneEnc: seal(CUSTOMER_SEAL_PURPOSES.phone, phone),
    phoneHash: phoneHash(phone),
    phoneTail: phoneTailHash(phone),
    legacyPhone: null,
  };
}

export function openPhone(sealed: string | null): string | null {
  return openNullable(CUSTOMER_SEAL_PURPOSES.phone, sealed);
}

/** A selected row with `phoneEnc` turned into the opened `phone`. */
export function withPhone<T extends { phoneEnc: string | null }>(
  row: T,
): Omit<T, "phoneEnc"> & { phone: string | null } {
  const { phoneEnc, ...rest } = row;
  return { ...rest, phone: openPhone(phoneEnc) };
}

/** A raw SQL row with a sealed number under `sealedKey`, given back opened under `plainKey`. */
export function openPhoneIn(
  row: Record<string, unknown>,
  sealedKey: string,
  plainKey: string,
): Record<string, unknown> {
  const { [sealedKey]: sealed, ...rest } = row;
  return { ...rest, [plainKey]: openPhone(typeof sealed === "string" ? sealed : null) };
}

export function openCustomer(row: RawCustomer): CustomerRow {
  const { legacyPhone, phoneEnc, ...rest } = row;
  return {
    ...withoutIndexes(rest, ["phoneHash", "phoneTail"]),
    phone: phoneEnc === null ? legacyPhone : openPhone(phoneEnc),
  };
}

/** A write seals the number it carries; `undefined` leaves the number alone. */
export function sealCustomer<T extends Partial<CustomerInsert>>(
  row: T,
): Omit<T, "phone"> & Partial<SealedPhone> {
  const { phone, ...rest } = row;
  return phone === undefined ? rest : { ...rest, ...sealPhone(phone) };
}

/** `customers.phone_hash = …` for a normalised number, on any alias of `customers`. */
export function phoneIs(column: SQL, phone: string): SQL {
  return sql`${column} = ${phoneHash(phone)}`;
}

/**
 * How a free-text search reaches mobile numbers: a whole number by its blind index; four to ten
 * digits by the index of the last four, then the opened numbers must end with every digit typed.
 * `null` when the text is not a number search.
 */
export type PhoneSearch =
  | { readonly kind: "whole"; readonly hash: string }
  | { readonly kind: "tail"; readonly tail: string; readonly digits: string };

export function phoneSearchOf(text: string): PhoneSearch | null {
  const whole = normalizeBdPhone(text);
  if (whole) return { kind: "whole", hash: phoneHash(whole) };
  const digits = text.trim();
  const allDigits = [...digits].every((char) => char >= "0" && char <= "9");
  if (!allDigits || digits.length < PHONE_TAIL_DIGITS) return null;
  return { kind: "tail", tail: phoneTailHash(digits), digits };
}

/* ---------------------------------------------------------------- addresses */

type RawAddress = typeof customerAddresses.$inferSelect;
type RawAddressInsert = typeof customerAddresses.$inferInsert;
type SealedAddressKeys =
  | "legacyLine"
  | "legacyArea"
  | "legacyLat"
  | "legacyLng"
  | "lineEnc"
  | "areaEnc"
  | "areaHash"
  | "locationEnc"
  | "landmarkEnc";

export interface AddressParts {
  line: string;
  area: string | null;
  /** Six decimals, as text (the numeric column's shape before D-244). */
  lat: string | null;
  lng: string | null;
  /** APP-03 (D-260): sealed like the line. */
  landmark: string | null;
}
export type CustomerAddressRow = Omit<RawAddress, SealedAddressKeys> & AddressParts;
export type CustomerAddressInsert = Omit<RawAddressInsert, SealedAddressKeys> &
  Partial<AddressParts> & { line: string };

export function areaHash(area: string): string {
  return blindIndex(CUSTOMER_SEAL_PURPOSES.addressArea, area.trim().toLowerCase());
}

export function sealAddressLine(line: string): string {
  return seal(CUSTOMER_SEAL_PURPOSES.addressLine, line);
}

function sealArea(area: string | null): Pick<RawAddressInsert, "areaEnc" | "areaHash"> {
  if (area === null) return { areaEnc: null, areaHash: null };
  return { areaEnc: seal(CUSTOMER_SEAL_PURPOSES.addressArea, area), areaHash: areaHash(area) };
}

function sealPosition(lat: string | null, lng: string | null): string | null {
  if (lat === null || lng === null) return null;
  const point = `${Number(lat).toFixed(COORDINATE_DECIMALS)},${Number(lng).toFixed(COORDINATE_DECIMALS)}`;
  return seal(CUSTOMER_SEAL_PURPOSES.addressLocation, point);
}

function openPosition(sealed: string | null): Pick<AddressParts, "lat" | "lng"> {
  const point = openNullable(CUSTOMER_SEAL_PURPOSES.addressLocation, sealed);
  const [lat, lng] = point === null ? [] : point.split(",");
  return lat === undefined || lng === undefined ? { lat: null, lng: null } : { lat, lng };
}

/** The address line of a sealed or plain row, for SQL that selected `line_enc` and `line`. */
export function openAddressLine(sealed: string | null, legacy: string | null): string | null {
  return sealed === null ? legacy : unseal(CUSTOMER_SEAL_PURPOSES.addressLine, sealed);
}

export function openAddress(row: RawAddress): CustomerAddressRow {
  const {
    legacyLine,
    legacyArea,
    legacyLat,
    legacyLng,
    lineEnc,
    areaEnc,
    locationEnc,
    landmarkEnc,
    ...rest
  } = row;
  const position =
    locationEnc === null ? { lat: legacyLat, lng: legacyLng } : openPosition(locationEnc);
  return {
    ...withoutIndexes(rest, ["areaHash"]),
    line: openAddressLine(lineEnc, legacyLine) ?? "",
    area: areaEnc === null ? legacyArea : openNullable(CUSTOMER_SEAL_PURPOSES.addressArea, areaEnc),
    landmark: openNullable(CUSTOMER_SEAL_PURPOSES.addressLine, landmarkEnc),
    ...position,
  };
}

/**
 * A write seals the parts it carries; `undefined` leaves a part alone. The position is written
 * whole: send both coordinates (or both null) together.
 */
export function sealAddress<T extends Partial<CustomerAddressInsert>>(
  row: T,
): Omit<T, keyof AddressParts> & Partial<Pick<RawAddressInsert, SealedAddressKeys>> {
  const { line, area, lat, lng, landmark, ...rest } = row;
  return {
    ...rest,
    ...(landmark === undefined
      ? {}
      : {
          landmarkEnc:
            landmark === null ? null : seal(CUSTOMER_SEAL_PURPOSES.addressLine, landmark),
        }),
    ...(line === undefined ? {} : { lineEnc: sealAddressLine(line), legacyLine: null }),
    ...(area === undefined ? {} : { ...sealArea(area), legacyArea: null }),
    ...(lat === undefined || lng === undefined
      ? {}
      : { locationEnc: sealPosition(lat, lng), legacyLat: null, legacyLng: null }),
  };
}

/* ---------------------------------------------------------------- transfer claims */

type RawClaim = typeof creditTransferClaims.$inferSelect;
type RawClaimInsert = typeof creditTransferClaims.$inferInsert;
type SealedClaimKeys =
  "legacyBankName" | "legacyReference" | "bankNameEnc" | "referenceEnc" | "referenceHash";

export type ClaimRow = Omit<RawClaim, SealedClaimKeys> & { bankName: string; reference: string };
export type ClaimInsert = Omit<RawClaimInsert, SealedClaimKeys> & {
  bankName: string;
  reference: string;
};

const REFERENCE_SHOWN = 4;

/** `…7788`: the end of a transfer reference, for audit rows and other people's screens. */
export function maskReference(reference: string): string {
  return `…${reference.trim().slice(-REFERENCE_SHOWN)}`;
}

export function referenceHash(reference: string): string {
  return blindIndex(CUSTOMER_SEAL_PURPOSES.transferReference, reference.trim().toLowerCase());
}

export function sealClaim(row: ClaimInsert): RawClaimInsert {
  const { bankName, reference, ...rest } = row;
  return {
    ...rest,
    bankNameEnc: seal(CUSTOMER_SEAL_PURPOSES.bankName, bankName),
    referenceEnc: seal(CUSTOMER_SEAL_PURPOSES.transferReference, reference),
    referenceHash: referenceHash(reference),
    legacyBankName: null,
    legacyReference: null,
  };
}

export function openClaim(row: RawClaim): ClaimRow {
  const { legacyBankName, legacyReference, bankNameEnc, referenceEnc, ...rest } = row;
  return {
    ...withoutIndexes(rest, ["referenceHash"]),
    bankName: openNullable(CUSTOMER_SEAL_PURPOSES.bankName, bankNameEnc) ?? legacyBankName ?? "",
    reference:
      openNullable(CUSTOMER_SEAL_PURPOSES.transferReference, referenceEnc) ?? legacyReference ?? "",
  };
}
