import { and, eq, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { auditLog, branches, business, receiptLinks } from "../../db/schema";

export async function businessProfile(database: DbOrTx) {
  const [row] = await database
    .select({
      name: business.name,
      address: business.address,
      phone: business.phone,
      bin: business.bin,
      tradeLicenceNo: business.tradeLicenceNo,
    })
    .from(business)
    .limit(1);
  return row;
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
