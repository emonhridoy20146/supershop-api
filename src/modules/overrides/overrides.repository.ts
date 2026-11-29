import { and, eq, isNotNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbOrTx, Tx } from "../../db/client";
import { overrides, users } from "../../db/schema";

export type OverrideRow = typeof overrides.$inferSelect;

const approvers = alias(users, "approvers");

export async function findApprover(database: DbOrTx, id: string) {
  const [row] = await database
    .select({
      id: users.id,
      name: users.name,
      type: users.type,
      isActive: users.isActive,
      pinHash: users.pinHash,
      syncVersion: users.syncVersion,
    })
    .from(users)
    .where(eq(users.id, id));
  return row;
}

/** Active staff who have a PIN; the caller keeps those who may approve at the branch. */
export function staffWithPin(database: DbOrTx) {
  return database
    .select({ id: users.id, name: users.name, type: users.type, syncVersion: users.syncVersion })
    .from(users)
    .where(and(eq(users.type, "staff"), eq(users.isActive, true), isNotNull(users.pinHash)))
    .orderBy(users.name);
}

export async function insertOverride(tx: Tx, row: typeof overrides.$inferInsert): Promise<void> {
  await tx.insert(overrides).values(row);
}

export async function findOverride(database: DbOrTx, id: string) {
  const [row] = await database
    .select({ override: overrides, requesterName: users.name, approverName: approvers.name })
    .from(overrides)
    .innerJoin(users, eq(users.id, overrides.requestedBy))
    .innerJoin(approvers, eq(approvers.id, overrides.approvedBy))
    .where(eq(overrides.id, id));
  return row;
}

export async function lockOverride(tx: Tx, id: string): Promise<OverrideRow | undefined> {
  const [row] = await tx.select().from(overrides).where(eq(overrides.id, id)).for("update");
  return row;
}

export async function markUsed(
  tx: Tx,
  id: string,
  values: { usedAt: Date; refType: string; refId: string },
): Promise<void> {
  await tx.update(overrides).set(values).where(eq(overrides.id, id));
}
