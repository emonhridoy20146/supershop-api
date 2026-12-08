/** PAY-11 (D-203): queries for payment disputes (chargebacks). */
import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbOrTx, Tx } from "../../db/client";
import { branches, paymentDisputes, paymentIntents, users } from "../../db/schema";

export type DisputeRow = typeof paymentDisputes.$inferSelect;

/** Disputes that hold money back from a refund: live ones, and lost ones (taken back). */
const HOLDING = ["open", "responded", "lost"] as const;

const creator = alias(users, "dispute_creator");
const responder = alias(users, "dispute_responder");
const resolver = alias(users, "dispute_resolver");

export interface DisputeListed {
  readonly dispute: DisputeRow;
  readonly branchCode: string;
  readonly branchName: string;
  readonly intentReference: string;
  readonly intentTransactionId: string | null;
  readonly intentAmountPaisa: number;
  readonly intentPaidAt: Date | null;
  readonly createdByName: string;
  readonly respondedByName: string | null;
  readonly resolvedByName: string | null;
}

function listed(database: DbOrTx) {
  return database
    .select({
      dispute: paymentDisputes,
      branchCode: branches.code,
      branchName: branches.name,
      intentReference: paymentIntents.reference,
      intentTransactionId: paymentIntents.transactionId,
      intentAmountPaisa: paymentIntents.amountPaisa,
      intentPaidAt: paymentIntents.paidAt,
      createdByName: creator.name,
      respondedByName: responder.name,
      resolvedByName: resolver.name,
    })
    .from(paymentDisputes)
    .innerJoin(branches, eq(branches.id, paymentDisputes.branchId))
    .innerJoin(paymentIntents, eq(paymentIntents.id, paymentDisputes.intentId))
    .innerJoin(creator, eq(creator.id, paymentDisputes.createdBy))
    .leftJoin(responder, eq(responder.id, paymentDisputes.respondedBy))
    .leftJoin(resolver, eq(resolver.id, paymentDisputes.resolvedBy));
}

export async function findListed(database: DbOrTx, id: string): Promise<DisputeListed | undefined> {
  const [row] = await listed(database).where(eq(paymentDisputes.id, id));
  return row;
}

export async function listDisputes(
  database: DbOrTx,
  where: SQL | undefined,
  order: SQL,
  window: { readonly limit: number; readonly offset: number },
): Promise<{ rows: DisputeListed[]; total: number }> {
  const [rows, totals] = await Promise.all([
    listed(database)
      .where(where)
      .orderBy(order, paymentDisputes.id)
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ count: sql<number>`count(*)::int` })
      .from(paymentDisputes)
      .where(where),
  ]);
  return { rows, total: totals[0]?.count ?? 0 };
}

export async function findDispute(database: DbOrTx, id: string): Promise<DisputeRow | undefined> {
  const [row] = await database.select().from(paymentDisputes).where(eq(paymentDisputes.id, id));
  return row;
}

export async function findByCase(
  database: DbOrTx,
  provider: DisputeRow["provider"],
  caseReference: string,
): Promise<DisputeRow | undefined> {
  const [row] = await database
    .select()
    .from(paymentDisputes)
    .where(
      and(
        eq(paymentDisputes.provider, provider),
        sql`lower(${paymentDisputes.caseReference}) = lower(${caseReference})`,
      ),
    );
  return row;
}

export async function lockDispute(tx: Tx, id: string): Promise<DisputeRow | undefined> {
  const [row] = await tx
    .select()
    .from(paymentDisputes)
    .where(eq(paymentDisputes.id, id))
    .for("update");
  return row;
}

export async function insertDispute(
  tx: Tx,
  row: typeof paymentDisputes.$inferInsert,
): Promise<void> {
  await tx.insert(paymentDisputes).values(row);
}

export async function updateDispute(
  tx: Tx,
  id: string,
  patch: Partial<typeof paymentDisputes.$inferInsert>,
): Promise<void> {
  await tx
    .update(paymentDisputes)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(paymentDisputes.id, id));
}

/** What disputes hold of a payment: the disputed amount of live ones, what lost ones took. */
export async function heldOn(database: DbOrTx, intentId: string, exceptId?: string) {
  const [row] = await database
    .select({
      held: sql<string>`coalesce(sum(case when ${paymentDisputes.status} = 'lost' then ${paymentDisputes.lostPaisa} else ${paymentDisputes.amountPaisa} end), 0)::text`,
    })
    .from(paymentDisputes)
    .where(
      and(
        eq(paymentDisputes.intentId, intentId),
        inArray(paymentDisputes.status, [...HOLDING]),
        exceptId ? sql`${paymentDisputes.id} <> ${exceptId}` : undefined,
      ),
    );
  return Number(row?.held ?? 0);
}

/** Lost disputes of the provider by case reference (a settlement's debit lines). */
export async function lostByCase(
  database: DbOrTx,
  provider: DisputeRow["provider"],
  caseReferences: readonly string[],
): Promise<DisputeRow[]> {
  if (caseReferences.length === 0) return [];
  return database
    .select()
    .from(paymentDisputes)
    .where(
      and(
        eq(paymentDisputes.provider, provider),
        eq(paymentDisputes.status, "lost"),
        inArray(sql`upper(${paymentDisputes.caseReference})`, [...caseReferences]),
      ),
    );
}

export async function markSettled(
  tx: Tx,
  settlementId: string,
  disputeIds: readonly string[],
): Promise<void> {
  if (disputeIds.length === 0) return;
  await tx
    .update(paymentDisputes)
    .set({ settlementId, updatedAt: new Date() })
    .where(and(inArray(paymentDisputes.id, [...disputeIds]), isNull(paymentDisputes.settlementId)));
}
