/**
 * Development and tests only (D-171; production refuses it, `config/env.ts`): a courier that
 * books at once and whose parcels move only when a test (or a developer) says so.
 */
import type { CourierProvider } from "@supershop/shared";
import type { CourierAdapter, CourierLocationRow, ParcelState, PhoneRecord } from "./types";

/** The fake courier's location list (INT-14): one city, two zones, an area in each. */
const FAKE_LOCATIONS: readonly CourierLocationRow[] = [
  { level: "city", externalId: "1", name: "Dhaka", parentId: null, postcode: null },
  { level: "zone", externalId: "11", name: "Gulshan", parentId: "1", postcode: null },
  { level: "zone", externalId: "12", name: "Mirpur", parentId: "1", postcode: null },
  { level: "area", externalId: "111", name: "Gulshan 1", parentId: "11", postcode: "1212" },
  { level: "area", externalId: "121", name: "Mirpur 10", parentId: "12", postcode: "1216" },
];
const phoneRecords = new Map<string, PhoneRecord>();
let fakeLocations: readonly CourierLocationRow[] = FAKE_LOCATIONS;

/**
 * End-to-end runs reach a risky record over HTTP by the number's last digits (D-227): ending
 * 9990 is 10 parcels with 2 delivered (high risk at the default threshold), ending 9991 is 10
 * with 8 delivered. Any other number has no history unless a test set one.
 */
const FIXED_RECORDS: Readonly<Record<string, PhoneRecord>> = {
  "9990": { parcels: 10, delivered: 2, returned: 8, note: "Fake record: mostly returned" },
  "9991": { parcels: 10, delivered: 8, returned: 2, note: "Fake record: some returns" },
};
const FIXED_SUFFIX_DIGITS = 4;
const NO_HISTORY: PhoneRecord = { parcels: 0, delivered: 0, returned: 0, note: null };

function fakePhoneRecord(phone: string): PhoneRecord {
  return phoneRecords.get(phone) ?? FIXED_RECORDS[phone.slice(-FIXED_SUFFIX_DIGITS)] ?? NO_HISTORY;
}

/** Tests: what the courier's phone check says about a number (default: no history). */
export function setFakePhoneRecord(phone: string, record: PhoneRecord): void {
  phoneRecords.set(phone, record);
}

/** Tests: the courier's location list from now on (null: the standard fake list). */
export function setFakeLocations(rows: readonly CourierLocationRow[] | null): void {
  fakeLocations = rows ?? FAKE_LOCATIONS;
}

const parcels = new Map<string, ParcelState>();
let refuseNext = false;
let sequence = 0;
const SEQUENCE_DIGITS = 6;

/** Tests: the next booking is refused as if the courier did not serve the address. */
export function refuseNextFakeParcel(): void {
  refuseNext = true;
}

/** Tests: what the courier says about a parcel from now on. */
export function setFakeParcel(consignmentId: string, state: Partial<ParcelState>): void {
  const current = parcels.get(consignmentId) ?? {
    status: "booked",
    collectedPaisa: null,
    chargePaisa: null,
    note: null,
  };
  parcels.set(consignmentId, { ...current, ...state });
}

export function fakeCourier(name: CourierProvider): CourierAdapter {
  return {
    name,
    mode: "fake",
    book(request) {
      if (refuseNext) {
        refuseNext = false;
        return Promise.reject(new Error("The courier does not serve this address"));
      }
      sequence += 1;
      const consignmentId = `${name.toUpperCase()}-${String(sequence).padStart(SEQUENCE_DIGITS, "0")}-${request.reference.slice(-4)}`;
      setFakeParcel(consignmentId, { status: "booked" });
      return Promise.resolve({ consignmentId, trackingCode: consignmentId, chargePaisa: null });
    },
    track(consignmentId) {
      return Promise.resolve(
        parcels.get(consignmentId) ?? {
          status: null,
          collectedPaisa: null,
          chargePaisa: null,
          note: null,
        },
      );
    },
    cancel(consignmentId) {
      setFakeParcel(consignmentId, { status: "cancelled" });
      return Promise.resolve();
    },
    trackingUrl: (code) => `https://courier.example/${name}/track/${code}`,
    locations: () => Promise.resolve(fakeLocations),
    phoneRecord: (phone) => Promise.resolve(fakePhoneRecord(phone)),
  };
}
