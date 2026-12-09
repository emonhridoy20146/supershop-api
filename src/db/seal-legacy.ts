/**
 * D-232: seals the plain sensitive HR values written before migration 0168 (bank and wallet
 * numbers, salary component amounts, phone-clock positions) and empties their plain columns.
 * D-244 (CUS-12): the same for customers' mobile numbers, addresses and transfer-claim bank
 * details written before migration 0175. The migrator runs it after every migration, before the
 * API starts; it touches only rows still holding a plain value.
 */
import { eq, isNotNull, or } from "drizzle-orm";
import {
  openComponent,
  openEmployee,
  sealComponent,
  sealEmployee,
  sealLocation,
} from "../modules/hr/sensitive";
import {
  openAddress,
  openClaim,
  openCustomer,
  sealAddress,
  sealClaim,
  sealPhone,
} from "../modules/customers/sealed";
import type { DbOrTx } from "./client";
import {
  attendance,
  creditTransferClaims,
  customerAddresses,
  customers,
  employees,
  salaryComponents,
} from "./schema";

export type SealedCounts = {
  employees: number;
  salaryComponents: number;
  attendance: number;
  customers: number;
  customerAddresses: number;
  transferClaims: number;
};

async function sealEmployees(tx: DbOrTx): Promise<number> {
  const rows = await tx
    .select()
    .from(employees)
    .where(or(isNotNull(employees.legacyBankAccountNo), isNotNull(employees.legacyMfsNumber)));
  await Promise.all(
    rows.map(async (raw) => {
      const row = openEmployee(raw);
      const sealed = sealEmployee({ bankAccountNo: row.bankAccountNo, mfsNumber: row.mfsNumber });
      await tx.update(employees).set(sealed).where(eq(employees.id, row.id));
    }),
  );
  return rows.length;
}

async function sealComponents(tx: DbOrTx): Promise<number> {
  const rows = await tx
    .select()
    .from(salaryComponents)
    .where(isNotNull(salaryComponents.legacyAmountPaisa));
  await Promise.all(
    rows.map(async (raw) => {
      const { amountEnc } = sealComponent(openComponent(raw));
      await tx
        .update(salaryComponents)
        .set({ amountEnc, legacyAmountPaisa: null })
        .where(eq(salaryComponents.id, raw.id));
    }),
  );
  return rows.length;
}

async function sealPositions(tx: DbOrTx): Promise<number> {
  const rows = await tx
    .select({ id: attendance.id, lat: attendance.legacyLat, lng: attendance.legacyLng })
    .from(attendance)
    .where(or(isNotNull(attendance.legacyLat), isNotNull(attendance.legacyLng)));
  await Promise.all(
    rows.map(async (row) => {
      const position =
        row.lat === null || row.lng === null
          ? { legacyLat: null, legacyLng: null }
          : sealLocation(Number(row.lat), Number(row.lng));
      await tx.update(attendance).set(position).where(eq(attendance.id, row.id));
    }),
  );
  return rows.length;
}

/** One row at a time: inside the transaction every update shares one connection. */
async function inTurn<T>(rows: readonly T[], write: (row: T) => Promise<unknown>): Promise<void> {
  await rows.reduce(async (previous, row) => {
    await previous;
    await write(row);
  }, Promise.resolve());
}

async function sealCustomerPhones(tx: DbOrTx): Promise<number> {
  const rows = await tx.select().from(customers).where(isNotNull(customers.legacyPhone));
  await inTurn(rows, (raw) =>
    tx
      .update(customers)
      .set(sealPhone(openCustomer(raw).phone))
      .where(eq(customers.id, raw.id)),
  );
  return rows.length;
}

async function sealAddresses(tx: DbOrTx): Promise<number> {
  const rows = await tx
    .select()
    .from(customerAddresses)
    .where(
      or(
        isNotNull(customerAddresses.legacyLine),
        isNotNull(customerAddresses.legacyArea),
        isNotNull(customerAddresses.legacyLat),
        isNotNull(customerAddresses.legacyLng),
      ),
    );
  await inTurn(rows, (raw) => {
    const { line, area, lat, lng } = openAddress(raw);
    const sealed = sealAddress({ line, area, lat, lng });
    return tx
      .update(customerAddresses)
      .set({ ...sealed, legacyLat: null, legacyLng: null })
      .where(eq(customerAddresses.id, raw.id));
  });
  return rows.length;
}

async function sealClaims(tx: DbOrTx): Promise<number> {
  const rows = await tx
    .select()
    .from(creditTransferClaims)
    .where(
      or(
        isNotNull(creditTransferClaims.legacyBankName),
        isNotNull(creditTransferClaims.legacyReference),
      ),
    );
  await inTurn(rows, (raw) => {
    const { bankName, reference } = openClaim(raw);
    const { bankNameEnc, referenceEnc, referenceHash } = sealClaim({ ...raw, bankName, reference });
    return tx
      .update(creditTransferClaims)
      .set({
        bankNameEnc,
        referenceEnc,
        referenceHash,
        legacyBankName: null,
        legacyReference: null,
      })
      .where(eq(creditTransferClaims.id, raw.id));
  });
  return rows.length;
}

export async function sealLegacyColumns(tx: DbOrTx): Promise<SealedCounts> {
  return {
    employees: await sealEmployees(tx),
    salaryComponents: await sealComponents(tx),
    attendance: await sealPositions(tx),
    customers: await sealCustomerPhones(tx),
    customerAddresses: await sealAddresses(tx),
    transferClaims: await sealClaims(tx),
  };
}
