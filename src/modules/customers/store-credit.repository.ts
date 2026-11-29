import { eq } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { customerStoreCredit, storeCreditLedger } from "../../db/schema";

export async function balanceOf(database: DbOrTx, customerId: string): Promise<number> {
  const [row] = await database
    .select({ balance: customerStoreCredit.balancePaisa })
    .from(customerStoreCredit)
    .where(eq(customerStoreCredit.customerId, customerId));
  return row?.balance ?? 0;
}

/** Locks the customer's balance row, creating it on first use. */
export async function lockBalance(tx: Tx, customerId: string): Promise<number> {
  await tx
    .insert(customerStoreCredit)
    .values({ customerId, balancePaisa: 0 })
    .onConflictDoNothing();
  const [row] = await tx
    .select({ balance: customerStoreCredit.balancePaisa })
    .from(customerStoreCredit)
    .where(eq(customerStoreCredit.customerId, customerId))
    .for("update");
  return row?.balance ?? 0;
}

export async function insertEntry(
  tx: Tx,
  row: typeof storeCreditLedger.$inferInsert,
): Promise<void> {
  await tx.insert(storeCreditLedger).values(row);
}

export async function setBalance(tx: Tx, customerId: string, balancePaisa: number): Promise<void> {
  await tx
    .update(customerStoreCredit)
    .set({ balancePaisa, updatedAt: new Date() })
    .where(eq(customerStoreCredit.customerId, customerId));
}
