/** CRD-19 (D-201): queries for bank transfer claims of credit customers. */
import { and, eq, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbOrTx, Tx } from "../../db/client";
import {
  branches,
  creditTransferClaims,
  customerPayments,
  customers,
  users,
} from "../../db/schema";
import {
  openClaim,
  sealClaim,
  withPhone,
  type ClaimInsert,
  type ClaimRow,
} from "../customers/sealed";

export type { ClaimRow } from "../customers/sealed";

const decider = alias(users, "decider");

const listedColumns = {
  claim: creditTransferClaims,
  customerCode: customers.code,
  customerName: customers.name,
  branchName: branches.name,
  decidedByName: decider.name,
  paymentNumber: customerPayments.number,
};

export type ClaimListed = {
  readonly claim: ClaimRow;
  readonly customerCode: string;
  readonly customerName: string;
  readonly branchName: string;
  readonly decidedByName: string | null;
  readonly paymentNumber: string | null;
};

function listed(database: DbOrTx) {
  return database
    .select(listedColumns)
    .from(creditTransferClaims)
    .innerJoin(customers, eq(customers.id, creditTransferClaims.customerId))
    .innerJoin(branches, eq(branches.id, creditTransferClaims.branchId))
    .leftJoin(decider, eq(decider.id, creditTransferClaims.decidedBy))
    .leftJoin(customerPayments, eq(customerPayments.id, creditTransferClaims.customerPaymentId));
}

type RawListed = Omit<ClaimListed, "claim"> & { claim: typeof creditTransferClaims.$inferSelect };

/** The claim's sealed bank and reference opened (CUS-12). */
function opened(row: RawListed): ClaimListed {
  return { ...row, claim: openClaim(row.claim) };
}

export async function findClaim(database: DbOrTx, id: string): Promise<ClaimListed | undefined> {
  const [row] = await listed(database).where(eq(creditTransferClaims.id, id));
  return row && opened(row);
}

export async function lockClaim(tx: Tx, id: string): Promise<ClaimRow | undefined> {
  const [row] = await tx
    .select()
    .from(creditTransferClaims)
    .where(eq(creditTransferClaims.id, id))
    .for("update");
  return row && openClaim(row);
}

export async function listClaims(
  database: DbOrTx,
  where: SQL | undefined,
  order: SQL,
  window: { readonly limit: number; readonly offset: number },
): Promise<{ rows: ClaimListed[]; total: number }> {
  const [rows, totals] = await Promise.all([
    listed(database)
      .where(where)
      .orderBy(order, creditTransferClaims.id)
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ count: sql<number>`count(*)::int` })
      .from(creditTransferClaims)
      .where(where),
  ]);
  return { rows: rows.map(opened), total: totals[0]?.count ?? 0 };
}

/** The customer's latest claims, newest first. */
export async function claimsOf(
  database: DbOrTx,
  customerId: string,
  limit: number,
): Promise<ClaimListed[]> {
  const rows = await listed(database)
    .where(eq(creditTransferClaims.customerId, customerId))
    .orderBy(sql`${creditTransferClaims.createdAt} desc`, creditTransferClaims.id)
    .limit(limit);
  return rows.map(opened);
}

export async function insertClaim(tx: Tx, row: ClaimInsert): Promise<void> {
  await tx.insert(creditTransferClaims).values(sealClaim(row));
}

export async function decideClaim(
  tx: Tx,
  id: string,
  patch: Pick<
    typeof creditTransferClaims.$inferInsert,
    "status" | "decidedBy" | "decidedAt" | "decisionNote" | "customerPaymentId"
  >,
): Promise<void> {
  await tx
    .update(creditTransferClaims)
    .set({ ...patch, updatedAt: new Date() })
    .where(and(eq(creditTransferClaims.id, id), eq(creditTransferClaims.status, "pending")));
}

/** The customer's name, code and phone, for the pay page and the gateway. */
export async function customerFacts(database: DbOrTx, customerId: string) {
  const [row] = await database
    .select({
      code: customers.code,
      name: customers.name,
      phoneEnc: customers.phoneEnc,
      isActive: customers.isActive,
    })
    .from(customers)
    .where(eq(customers.id, customerId));
  return row && withPhone(row);
}
