/**
 * D-232: seals the plain sensitive HR values written before migration 0168 (bank and wallet
 * numbers, salary component amounts, phone-clock positions) and empties their plain columns.
 * The migrator runs it after every migration; it touches only rows still holding a plain value.
 */
import { eq, isNotNull, or } from "drizzle-orm";
import {
  openComponent,
  openEmployee,
  sealComponent,
  sealEmployee,
  sealLocation,
} from "../modules/hr/sensitive";
import type { DbOrTx } from "./client";
import { attendance, employees, salaryComponents } from "./schema";

export type SealedCounts = { employees: number; salaryComponents: number; attendance: number };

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

export async function sealLegacyColumns(tx: DbOrTx): Promise<SealedCounts> {
  return {
    employees: await sealEmployees(tx),
    salaryComponents: await sealComponents(tx),
    attendance: await sealPositions(tx),
  };
}
