/**
 * Development and tests only (D-171; production refuses it, `config/env.ts`): a courier that
 * books at once and whose parcels move only when a test (or a developer) says so.
 */
import type { CourierProvider } from "@supershop/shared";
import type { CourierAdapter, ParcelState } from "./types";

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
  };
}
