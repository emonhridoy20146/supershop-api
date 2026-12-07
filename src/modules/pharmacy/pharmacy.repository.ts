import { and, asc, eq, gte, inArray, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  customers,
  dispenseEntries,
  licences,
  prescriptionItems,
  prescriptions,
  products,
  saleInvoices,
  suppliers,
  units,
  variants,
} from "../../db/schema";

export type PrescriptionRow = typeof prescriptions.$inferSelect;
export type PrescriptionItemRow = typeof prescriptionItems.$inferSelect;
export type DispenseRow = typeof dispenseEntries.$inferSelect;

/** The branch's drug licence in force on `day` (latest expiry first). */
export async function drugLicenceOf(database: DbOrTx, branchId: string, day: string) {
  const [row] = await database
    .select({ id: licences.id, number: licences.number, expiresOn: licences.expiresOn })
    .from(licences)
    .where(
      and(
        eq(licences.kind, "drug_licence"),
        eq(licences.branchId, branchId),
        eq(licences.isActive, true),
        or(isNull(licences.issuedOn), lte(licences.issuedOn, day)),
        or(isNull(licences.expiresOn), gte(licences.expiresOn, day)),
      ),
    )
    .orderBy(sql`${licences.expiresOn} desc nulls first`, asc(licences.id))
    .limit(1);
  return row ?? null;
}

/** Medicine details of SKUs (only those that are drugs). */
export function drugVariants(database: DbOrTx, variantIds: readonly string[]) {
  if (variantIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      variantId: variants.id,
      sku: variants.sku,
      name: variants.name,
      drugClass: products.drugClass,
      genericName: products.genericName,
      drugStrength: products.drugStrength,
      dosageForm: products.dosageForm,
      dgdaRegNo: products.dgdaRegNo,
      unitCode: units.code,
    })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .innerJoin(units, eq(units.id, products.baseUnitId))
    .where(and(inArray(variants.id, [...new Set(variantIds)])));
}

export function supplierDrugLicence(database: DbOrTx, supplierId: string) {
  return database
    .select({
      code: suppliers.code,
      name: suppliers.name,
      drugLicenceNo: suppliers.drugLicenceNo,
      drugLicenceExpiresOn: suppliers.drugLicenceExpiresOn,
    })
    .from(suppliers)
    .where(eq(suppliers.id, supplierId))
    .then((rows) => rows[0] ?? null);
}

export async function findPrescription(database: DbOrTx, id: string) {
  const [row] = await database.select().from(prescriptions).where(eq(prescriptions.id, id));
  return row ?? null;
}

export async function lockPrescription(tx: Tx, id: string) {
  const [row] = await tx.select().from(prescriptions).where(eq(prescriptions.id, id)).for("update");
  return row ?? null;
}

export async function insertPrescription(
  tx: Tx,
  row: typeof prescriptions.$inferInsert,
  items: (typeof prescriptionItems.$inferInsert)[],
) {
  await tx.insert(prescriptions).values(row);
  await tx.insert(prescriptionItems).values(items);
}

export async function cancelPrescription(
  tx: Tx,
  id: string,
  changes: Pick<PrescriptionRow, "cancelledAt" | "cancelledBy" | "cancelReason">,
) {
  await tx.update(prescriptions).set(changes).where(eq(prescriptions.id, id));
}

export function itemsOf(database: DbOrTx, prescriptionIds: readonly string[]) {
  if (prescriptionIds.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(prescriptionItems)
    .where(inArray(prescriptionItems.prescriptionId, [...prescriptionIds]))
    .orderBy(asc(prescriptionItems.prescriptionId), asc(prescriptionItems.lineNo));
}

/** Net quantity dispensed per prescription and SKU (returns subtract). */
export function dispensedOf(database: DbOrTx, prescriptionIds: readonly string[]) {
  if (prescriptionIds.length === 0) return Promise.resolve([]);
  return database
    .select({
      prescriptionId: dispenseEntries.prescriptionId,
      variantId: dispenseEntries.variantId,
      qtyMilli: sql<string>`sum(${dispenseEntries.qtyMilli})`,
    })
    .from(dispenseEntries)
    .where(inArray(dispenseEntries.prescriptionId, [...prescriptionIds]))
    .groupBy(dispenseEntries.prescriptionId, dispenseEntries.variantId);
}

export function listPrescriptions(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: { limit: number; offset: number },
) {
  return Promise.all([
    database
      .select()
      .from(prescriptions)
      .where(where)
      .orderBy(...orderBy)
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(prescriptions)
      .where(where)
      .then((rows) => rows[0]?.total ?? 0),
  ]).then(([rows, total]) => ({ rows, total }));
}

export function customerNames(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return Promise.resolve([]);
  return database
    .select({ id: customers.id, name: customers.name })
    .from(customers)
    .where(inArray(customers.id, [...new Set(ids)]));
}

export async function insertDispenses(tx: Tx, rows: (typeof dispenseEntries.$inferInsert)[]) {
  if (rows.length > 0) await tx.insert(dispenseEntries).values(rows);
}

/** The register rows a sale wrote (to link its returns to the same prescription). */
export function saleDispenses(database: DbOrTx, saleId: string) {
  return database
    .select()
    .from(dispenseEntries)
    .where(and(eq(dispenseEntries.saleId, saleId), eq(dispenseEntries.kind, "sale")));
}

export function listDispenses(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: { limit: number; offset: number },
) {
  return Promise.all([
    database
      .select({ entry: dispenseEntries, invoiceNo: saleInvoices.invoiceNo })
      .from(dispenseEntries)
      .leftJoin(saleInvoices, eq(saleInvoices.saleId, dispenseEntries.saleId))
      .where(where)
      .orderBy(...orderBy)
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(dispenseEntries)
      .where(where)
      .then((rows) => rows[0]?.total ?? 0),
  ]).then(([rows, total]) => ({ rows, total }));
}
