/** Queries of the customer's own account screens in the app (APP-05, D-261). */
import { inArray } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { orders, saleReturns, sales } from "../../db/schema";

/** The bills behind points entries: invoice numbers, and the online order a bill came from. */
export async function saleNumbers(database: DbOrTx, saleIds: readonly string[]) {
  if (saleIds.length === 0) return new Map<string, { invoiceNo: string; orderNo: string | null }>();
  const billed = await database
    .select({ id: sales.id, invoiceNo: sales.invoiceNo })
    .from(sales)
    .where(inArray(sales.id, [...saleIds]));
  const ordered = await database
    .select({ saleId: orders.saleId, number: orders.number })
    .from(orders)
    .where(inArray(orders.saleId, [...saleIds]));
  const orderOf = new Map(ordered.map((row) => [row.saleId, row.number]));
  return new Map(
    billed.map((row) => [
      row.id,
      { invoiceNo: row.invoiceNo, orderNo: orderOf.get(row.id) ?? null },
    ]),
  );
}

export async function returnNumbers(database: DbOrTx, returnIds: readonly string[]) {
  if (returnIds.length === 0) return new Map<string, string>();
  const rows = await database
    .select({ id: saleReturns.id, number: saleReturns.number })
    .from(saleReturns)
    .where(inArray(saleReturns.id, [...returnIds]));
  return new Map(rows.map((row) => [row.id, row.number]));
}
