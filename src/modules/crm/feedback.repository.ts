/** Queries of feedback and its links (task 7.6, MKT-10, D-168). */
import { asc, desc, eq, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { branches, customers, feedback, feedbackRequests, users } from "../../db/schema";

export type FeedbackRequestRow = typeof feedbackRequests.$inferSelect;

export async function insertRequest(
  tx: Tx,
  values: typeof feedbackRequests.$inferInsert,
): Promise<void> {
  await tx.insert(feedbackRequests).values(values);
}

export async function requestByHash(
  database: DbOrTx,
  tokenHash: string,
): Promise<FeedbackRequestRow | undefined> {
  const [row] = await database
    .select()
    .from(feedbackRequests)
    .where(eq(feedbackRequests.tokenHash, tokenHash));
  return row;
}

export async function lockRequest(tx: Tx, id: string): Promise<FeedbackRequestRow | undefined> {
  const [row] = await tx
    .select()
    .from(feedbackRequests)
    .where(eq(feedbackRequests.id, id))
    .for("update");
  return row;
}

export async function markAnswered(tx: Tx, id: string, at: Date): Promise<void> {
  await tx.update(feedbackRequests).set({ answeredAt: at }).where(eq(feedbackRequests.id, id));
}

export async function insertFeedback(tx: Tx, values: typeof feedback.$inferInsert): Promise<void> {
  await tx.insert(feedback).values(values);
}

export async function findFeedback(database: DbOrTx, id: string) {
  const [row] = await database.select().from(feedback).where(eq(feedback.id, id));
  return row;
}

export async function branchAndCustomer(
  database: DbOrTx,
  branchId: string | null,
  customerId: string | null,
): Promise<{ branch: string | null; customer: string | null }> {
  const [branch] = branchId
    ? await database.select({ name: branches.name }).from(branches).where(eq(branches.id, branchId))
    : [];
  const [customer] = customerId
    ? await database
        .select({ name: customers.name })
        .from(customers)
        .where(eq(customers.id, customerId))
    : [];
  return { branch: branch?.name ?? null, customer: customer?.name ?? null };
}

export async function listFeedback(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: { limit: number; offset: number },
) {
  const [rows, total] = await Promise.all([
    database
      .select({
        feedback,
        branchCode: branches.code,
        branchName: branches.name,
        customerName: customers.name,
        recordedByName: users.name,
      })
      .from(feedback)
      .leftJoin(branches, eq(branches.id, feedback.branchId))
      .leftJoin(customers, eq(customers.id, feedback.customerId))
      .leftJoin(users, eq(users.id, feedback.recordedBy))
      .where(where)
      .orderBy(...orderBy, desc(feedback.id))
      .limit(window.limit)
      .offset(window.offset),
    database.$count(feedback, where),
  ]);
  return { rows, total };
}

/** NPS bands, star counts and link response, per branch (null branch: business-wide). */
export async function summary(
  database: DbOrTx,
  where: SQL | undefined,
  requestWhere: SQL | undefined,
) {
  const [rows, requests] = await Promise.all([
    database
      .select({
        branchId: feedback.branchId,
        branchCode: branches.code,
        branchName: branches.name,
        responses: sql<number>`count(*)::int`,
        npsResponses: sql<number>`count(${feedback.nps})::int`,
        promoters: sql<number>`count(*) filter (where ${feedback.nps} >= 9)::int`,
        passives: sql<number>`count(*) filter (where ${feedback.nps} between 7 and 8)::int`,
        detractors: sql<number>`count(*) filter (where ${feedback.nps} <= 6)::int`,
        r1: sql<number>`count(*) filter (where ${feedback.rating} = 1)::int`,
        r2: sql<number>`count(*) filter (where ${feedback.rating} = 2)::int`,
        r3: sql<number>`count(*) filter (where ${feedback.rating} = 3)::int`,
        r4: sql<number>`count(*) filter (where ${feedback.rating} = 4)::int`,
        r5: sql<number>`count(*) filter (where ${feedback.rating} = 5)::int`,
      })
      .from(feedback)
      .leftJoin(branches, eq(branches.id, feedback.branchId))
      .where(where)
      .groupBy(feedback.branchId, branches.code, branches.name)
      .orderBy(asc(branches.code)),
    database
      .select({
        sent: sql<number>`count(*)::int`,
        answered: sql<number>`count(${feedbackRequests.answeredAt})::int`,
      })
      .from(feedbackRequests)
      .where(requestWhere),
  ]);
  return { rows, requests: requests[0] ?? { sent: 0, answered: 0 } };
}
