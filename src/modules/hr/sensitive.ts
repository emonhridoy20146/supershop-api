/**
 * Sensitive HR columns sealed at rest (06 §12a, D-232): bank account and wallet numbers, salary
 * component amounts and phone-clock positions. Repositories seal on write and open on read, so
 * services keep working with plain values; rows from before D-232 still read their plain column
 * until the migrator seals them.
 */
import { paisa, type Paisa } from "@supershop/shared";
import type { attendance, employees, salaryComponents } from "../../db/schema";
import { seal, unseal } from "../../lib/secret-box";

export const SEAL_PURPOSES = {
  bankAccount: "hr.bank-account",
  mfsNumber: "hr.mfs-number",
  salaryAmount: "hr.salary-amount",
  attendanceLocation: "hr.attendance-location",
} as const;

const COORDINATE_DECIMALS = 6;

type RawEmployee = typeof employees.$inferSelect;
type RawEmployeeInsert = typeof employees.$inferInsert;
type SealedEmployeeKeys =
  "bankAccountNoEnc" | "mfsNumberEnc" | "legacyBankAccountNo" | "legacyMfsNumber";

export type EmployeeRow = Omit<RawEmployee, SealedEmployeeKeys> & {
  bankAccountNo: string | null;
  mfsNumber: string | null;
};
export type EmployeeInsert = Omit<RawEmployeeInsert, SealedEmployeeKeys> & {
  bankAccountNo?: string | null | undefined;
  mfsNumber?: string | null | undefined;
};

function openOr(purpose: string, sealed: string | null, legacy: string | null): string | null {
  return sealed === null ? legacy : unseal(purpose, sealed);
}

/** `undefined` leaves the column alone, `null` clears it, a value is sealed. */
function sealField(purpose: string, value: string | null | undefined): string | null | undefined {
  if (value === undefined || value === null) return value;
  return seal(purpose, value);
}

export function openEmployee(row: RawEmployee): EmployeeRow {
  const { bankAccountNoEnc, mfsNumberEnc, legacyBankAccountNo, legacyMfsNumber, ...rest } = row;
  return {
    ...rest,
    bankAccountNo: openOr(SEAL_PURPOSES.bankAccount, bankAccountNoEnc, legacyBankAccountNo),
    mfsNumber: openOr(SEAL_PURPOSES.mfsNumber, mfsNumberEnc, legacyMfsNumber),
  };
}

/** A write sets the sealed column and empties the legacy one for each field it carries. */
export function sealEmployee<T extends Partial<EmployeeInsert>>(
  row: T,
): Omit<T, "bankAccountNo" | "mfsNumber"> & Partial<Pick<RawEmployeeInsert, SealedEmployeeKeys>> {
  const { bankAccountNo, mfsNumber, ...rest } = row;
  return {
    ...rest,
    ...(bankAccountNo === undefined
      ? {}
      : {
          bankAccountNoEnc: sealField(SEAL_PURPOSES.bankAccount, bankAccountNo),
          legacyBankAccountNo: null,
        }),
    ...(mfsNumber === undefined
      ? {}
      : { mfsNumberEnc: sealField(SEAL_PURPOSES.mfsNumber, mfsNumber), legacyMfsNumber: null }),
  };
}

type RawComponent = typeof salaryComponents.$inferSelect;
type RawComponentInsert = typeof salaryComponents.$inferInsert;
export type SalaryComponentRow = Omit<RawComponent, "amountEnc" | "legacyAmountPaisa"> & {
  amountPaisa: Paisa;
};
export type SalaryComponentInsert = Omit<RawComponentInsert, "amountEnc" | "legacyAmountPaisa"> & {
  amountPaisa: Paisa;
};

export function openComponent(row: RawComponent): SalaryComponentRow {
  const { amountEnc, legacyAmountPaisa, ...rest } = row;
  const amount =
    amountEnc === null ? legacyAmountPaisa : Number(unseal(SEAL_PURPOSES.salaryAmount, amountEnc));
  if (amount === null || !Number.isSafeInteger(amount)) {
    throw new Error(`salary component ${row.id} has no readable amount`);
  }
  return { ...rest, amountPaisa: paisa(amount) };
}

export function sealComponent(row: SalaryComponentInsert): RawComponentInsert {
  const { amountPaisa, ...rest } = row;
  return { ...rest, amountEnc: seal(SEAL_PURPOSES.salaryAmount, String(amountPaisa)) };
}

type AttendanceInsert = typeof attendance.$inferInsert;

/** The sealed position of a phone clock; empty when the clock sent none. */
export function sealLocation(
  lat: number | undefined,
  lng: number | undefined,
): Pick<AttendanceInsert, "locationEnc" | "legacyLat" | "legacyLng"> {
  if (lat === undefined || lng === undefined) return {};
  const point = `${lat.toFixed(COORDINATE_DECIMALS)},${lng.toFixed(COORDINATE_DECIMALS)}`;
  return {
    locationEnc: seal(SEAL_PURPOSES.attendanceLocation, point),
    legacyLat: null,
    legacyLng: null,
  };
}

/** The position of a clock as `{ lat, lng }`, or null. */
export function openLocation(row: {
  locationEnc: string | null;
  legacyLat: string | null;
  legacyLng: string | null;
}): { lat: number; lng: number } | null {
  if (row.locationEnc === null) {
    if (row.legacyLat === null || row.legacyLng === null) return null;
    return { lat: Number(row.legacyLat), lng: Number(row.legacyLng) };
  }
  const point = unseal(SEAL_PURPOSES.attendanceLocation, row.locationEnc);
  const [lat, lng] = point.split(",").map(Number);
  return lat === undefined || lng === undefined ? null : { lat, lng };
}
