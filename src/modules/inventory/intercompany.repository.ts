import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { intercompanySettlements, products, transferItems, variants } from "../../db/schema";

export type IntercompanySettlementRow = typeof intercompanySettlements.$inferSelect;

/** The VAT facts of each SKU: its product's rate and whether it is exempt. */
export async function vatFactsOf(
  database: DbOrTx,
  variantIds: readonly string[],
): Promise<Map<string, { vatRateBp: number; vatExempt: boolean }>> {
  if (variantIds.length === 0) return new Map();
  const rows = await database
    .select({ id: variants.id, vatRateBp: products.vatRateBp, vatExempt: products.vatExempt })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .where(inArray(variants.id, [...new Set(variantIds)]));
  return new Map(rows.map((row) => [row.id, row]));
}

export async function setItemSale(
  tx: Tx,
  id: string,
  values: {
    unitPricePaisa: number;
    vatRateBp: number;
    netPaisa: number;
    vatPaisa: number;
    buyerValuePaisa: number;
  },
): Promise<void> {
  await tx
    .update(transferItems)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(transferItems.id, id));
}

export async function findSettlement(database: DbOrTx, id: string) {
  const [row] = await database
    .select()
    .from(intercompanySettlements)
    .where(eq(intercompanySettlements.id, id));
  return row;
}

export function settlementsOf(database: DbOrTx, transferIds: readonly string[]) {
  if (transferIds.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(intercompanySettlements)
    .where(inArray(intercompanySettlements.transferId, [...transferIds]))
    .orderBy(asc(intercompanySettlements.createdAt));
}

export async function settledOf(tx: Tx, transferId: string): Promise<number> {
  const [row] = await tx
    .select({ total: sql<string>`coalesce(sum(${intercompanySettlements.amountPaisa}), 0)::text` })
    .from(intercompanySettlements)
    .where(and(eq(intercompanySettlements.transferId, transferId)));
  return Number(row?.total ?? 0);
}

export async function insertSettlement(
  tx: Tx,
  row: typeof intercompanySettlements.$inferInsert,
): Promise<void> {
  await tx.insert(intercompanySettlements).values(row);
}
