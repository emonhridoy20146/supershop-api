import { eq } from "drizzle-orm";
import type { Tx } from "../../db/client";
import { auditChainHead, auditLog } from "../../db/schema";

/** Locks the single chain-head row until the transaction ends (D-029). */
export async function lockChainHead(tx: Tx) {
  const [head] = await tx
    .select()
    .from(auditChainHead)
    .where(eq(auditChainHead.id, 1))
    .for("update");
  if (!head) throw new Error("audit_chain_head row is missing (see migrations/0001)");
  return head;
}

export async function insertEntry(tx: Tx, row: typeof auditLog.$inferInsert): Promise<void> {
  await tx.insert(auditLog).values(row);
}

export async function advanceChainHead(tx: Tx, seq: number, hash: string, at: Date): Promise<void> {
  await tx
    .update(auditChainHead)
    .set({ lastSeq: seq, lastHash: hash, updatedAt: at })
    .where(eq(auditChainHead.id, 1));
}
