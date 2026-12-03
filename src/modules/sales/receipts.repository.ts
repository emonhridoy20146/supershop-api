import { and, eq, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { auditLog, branches, business, receiptLinks } from "../../db/schema";
import { sellerIdentity } from "../org/seller-identity";

/**
 * The seller printed on a branch's receipts: its legal entity (ORG-13). Undefined while the main
 * entity's business profile is not filled in yet (ORG-01).
 */
export async function businessProfile(database: DbOrTx, branchId: string) {
  const identity = await sellerIdentity(database, branchId);
  if (identity.isDefault) {
    const [profile] = await database.select({ id: business.id }).from(business).limit(1);
    if (!profile) return undefined;
  }
  return {
    name: identity.name,
    address: identity.address,
    phone: identity.phone,
    bin: identity.bin,
    tradeLicenceNo: identity.tradeLicenceNo,
  };
}

export async function branchProfile(database: DbOrTx, id: string) {
  const [row] = await database
    .select({
      code: branches.code,
      name: branches.name,
      address: branches.address,
      phone: branches.phone,
      bin: branches.bin,
      vatRegistrationType: branches.vatRegistrationType,
      vatRegisteredAddress: branches.vatRegisteredAddress,
    })
    .from(branches)
    .where(eq(branches.id, id));
  return row;
}

/** How many times the receipt was reprinted (the audit log keeps every reprint). */
export async function reprintCount(database: DbOrTx, saleId: string): Promise<number> {
  const [row] = await database
    .select({ count: sql<number>`count(*)::int` })
    .from(auditLog)
    .where(and(eq(auditLog.action, "sale.reprinted"), eq(auditLog.entityId, saleId)));
  return row?.count ?? 0;
}

export async function insertLink(tx: Tx, row: typeof receiptLinks.$inferInsert): Promise<void> {
  await tx.insert(receiptLinks).values(row);
}

export async function findLink(database: DbOrTx, tokenHash: string) {
  const [row] = await database
    .select()
    .from(receiptLinks)
    .where(eq(receiptLinks.tokenHash, tokenHash));
  return row;
}
