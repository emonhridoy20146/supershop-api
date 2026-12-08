/** ONL-24 (D-207): queries for order problem reports. */
import { and, count, eq, inArray, ne, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbOrTx, Tx } from "../../db/client";
import {
  branches,
  customers,
  orderItems,
  orderProblemLines,
  orderProblems,
  orders,
  paymentRefunds,
  saleReturnRefunds,
  users,
  variants,
} from "../../db/schema";

export type ProblemRow = typeof orderProblems.$inferSelect;

const resolver = alias(users, "problem_resolver");
const replacement = alias(orders, "replacement_order");

function listed(database: DbOrTx) {
  return database
    .select({
      problem: orderProblems,
      orderNumber: orders.number,
      branchCode: branches.code,
      branchName: branches.name,
      customerName: customers.name,
      resolvedByName: resolver.name,
      replacementNumber: replacement.number,
    })
    .from(orderProblems)
    .innerJoin(orders, eq(orders.id, orderProblems.orderId))
    .innerJoin(branches, eq(branches.id, orderProblems.branchId))
    .innerJoin(customers, eq(customers.id, orderProblems.customerId))
    .leftJoin(resolver, eq(resolver.id, orderProblems.resolvedBy))
    .leftJoin(replacement, eq(replacement.id, orderProblems.replacementOrderId));
}

export type ProblemListed = Awaited<ReturnType<typeof findListed>> & {};

export async function findListed(database: DbOrTx, id: string) {
  const [row] = await listed(database).where(eq(orderProblems.id, id));
  return row;
}

export async function list(
  database: DbOrTx,
  where: SQL | undefined,
  order: SQL,
  window: { readonly limit: number; readonly offset: number },
) {
  const rows = await listed(database)
    .where(where)
    .orderBy(order)
    .limit(window.limit)
    .offset(window.offset);
  const [total] = await database.select({ n: count() }).from(orderProblems).where(where);
  return { rows, total: total?.n ?? 0 };
}

export async function lockProblem(tx: Tx, id: string): Promise<ProblemRow | undefined> {
  const [row] = await tx.select().from(orderProblems).where(eq(orderProblems.id, id)).for("update");
  return row;
}

export async function insertProblem(
  tx: Tx,
  values: typeof orderProblems.$inferInsert,
  lines: readonly (typeof orderProblemLines.$inferInsert)[],
): Promise<void> {
  await tx.insert(orderProblems).values(values);
  await tx.insert(orderProblemLines).values([...lines]);
}

export async function updateProblem(
  tx: Tx,
  id: string,
  set: Partial<typeof orderProblems.$inferInsert>,
): Promise<void> {
  await tx
    .update(orderProblems)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(orderProblems.id, id));
}

export async function approveLine(
  tx: Tx,
  problemId: string,
  itemId: string,
  approvedQtyMilli: number,
): Promise<void> {
  await tx
    .update(orderProblemLines)
    .set({ approvedQtyMilli })
    .where(and(eq(orderProblemLines.problemId, problemId), eq(orderProblemLines.itemId, itemId)));
}

/** The lines of some problems, with what was ordered. */
export async function linesOf(database: DbOrTx, problemIds: readonly string[]) {
  if (problemIds.length === 0) return [];
  return database
    .select({
      problemId: orderProblemLines.problemId,
      itemId: orderProblemLines.itemId,
      kind: orderProblemLines.kind,
      qtyMilli: orderProblemLines.qtyMilli,
      approvedQtyMilli: orderProblemLines.approvedQtyMilli,
      unitPricePaisa: orderItems.unitPricePaisa,
      variantId: sql<string>`coalesce(${orderItems.substituteVariantId}, ${orderItems.variantId})`,
      sku: variants.sku,
      name: variants.name,
    })
    .from(orderProblemLines)
    .innerJoin(orderItems, eq(orderItems.id, orderProblemLines.itemId))
    .innerJoin(
      variants,
      eq(variants.id, sql`coalesce(${orderItems.substituteVariantId}, ${orderItems.variantId})`),
    )
    .where(inArray(orderProblemLines.problemId, [...problemIds]));
}

/** Units of each order item already claimed by (other) reports that are not rejected. */
export async function claimedOf(database: DbOrTx, orderId: string, exceptId: string | null) {
  const rows = await database
    .select({
      itemId: orderProblemLines.itemId,
      claimed: sql<string>`sum(coalesce(${orderProblemLines.approvedQtyMilli}, ${orderProblemLines.qtyMilli}))::text`,
    })
    .from(orderProblemLines)
    .innerJoin(orderProblems, eq(orderProblems.id, orderProblemLines.problemId))
    .where(
      and(
        eq(orderProblems.orderId, orderId),
        ne(orderProblems.status, "rejected"),
        exceptId === null ? undefined : ne(orderProblems.id, exceptId),
      ),
    )
    .groupBy(orderProblemLines.itemId);
  return new Map(rows.map((row) => [row.itemId, Number(row.claimed)]));
}

/** Where the money of a sale return went, by channel. */
export async function returnRefunds(database: DbOrTx, saleReturnId: string) {
  return database
    .select({ refundTo: saleReturnRefunds.refundTo, amountPaisa: saleReturnRefunds.amountPaisa })
    .from(saleReturnRefunds)
    .where(eq(saleReturnRefunds.saleReturnId, saleReturnId));
}

/** Gateway refunds a sale return asked for. */
export async function gatewayRefunds(database: DbOrTx, saleReturnId: string) {
  return database
    .select({ status: paymentRefunds.status })
    .from(paymentRefunds)
    .where(eq(paymentRefunds.saleReturnId, saleReturnId));
}
