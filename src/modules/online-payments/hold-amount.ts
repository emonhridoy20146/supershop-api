/**
 * ONL-23 (D-206): how much to hold for an order paid online — its total, plus a margin on the
 * weighed lines (a unit that allows fractions), so a heavier pick is still covered.
 */
import { addPaisa, paisa, percentOf } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { orderItems, products, units, variants } from "../../db/schema";
import type { OrderRow } from "../orders/orders.repository";
import { getSetting } from "../org/settings.service";

export async function holdAmountOf(database: DbOrTx, order: OrderRow): Promise<number> {
  const marginBp = await getSetting("payments.preAuthMarginBp", order.branchId, database);
  if (marginBp === 0) return order.totalPaisa;
  const weighed = await database
    .select({ lineTotalPaisa: orderItems.lineTotalPaisa })
    .from(orderItems)
    .innerJoin(variants, eq(variants.id, orderItems.variantId))
    .innerJoin(products, eq(products.id, variants.productId))
    .innerJoin(units, eq(units.id, products.baseUnitId))
    .where(and(eq(orderItems.orderId, order.id), eq(units.allowsFraction, true)));
  const weighedPaisa = addPaisa(...weighed.map((row) => paisa(row.lineTotalPaisa)));
  return addPaisa(paisa(order.totalPaisa), percentOf(weighedPaisa, marginBp));
}
