/** POS-33 (D-195): queries for receipt captures. */
import { eq } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { branches, receiptCaptures } from "../../db/schema";

export type CaptureRow = typeof receiptCaptures.$inferSelect;

export async function findCapture(database: DbOrTx, id: string): Promise<CaptureRow | undefined> {
  const [row] = await database.select().from(receiptCaptures).where(eq(receiptCaptures.id, id));
  return row;
}

export async function lockCapture(tx: Tx, id: string): Promise<CaptureRow | undefined> {
  const [row] = await tx
    .select()
    .from(receiptCaptures)
    .where(eq(receiptCaptures.id, id))
    .for("update");
  return row;
}

export async function lockCaptureByToken(
  tx: Tx,
  tokenHash: string,
): Promise<CaptureRow | undefined> {
  const [row] = await tx
    .select()
    .from(receiptCaptures)
    .where(eq(receiptCaptures.tokenHash, tokenHash))
    .for("update");
  return row;
}

export async function findCaptureByToken(database: DbOrTx, tokenHash: string) {
  const [row] = await database
    .select({ capture: receiptCaptures, branchName: branches.name })
    .from(receiptCaptures)
    .innerJoin(branches, eq(branches.id, receiptCaptures.branchId))
    .where(eq(receiptCaptures.tokenHash, tokenHash));
  return row;
}

export async function insertCapture(
  tx: Tx,
  row: typeof receiptCaptures.$inferInsert,
): Promise<void> {
  await tx.insert(receiptCaptures).values(row);
}

export async function updateCapture(
  tx: Tx,
  id: string,
  changes: Partial<typeof receiptCaptures.$inferInsert>,
): Promise<void> {
  await tx.update(receiptCaptures).set(changes).where(eq(receiptCaptures.id, id));
}
