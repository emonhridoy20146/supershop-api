/**
 * Queries of desktop gift card and wallet holds (D-254). A hold changes no balance; spending
 * elsewhere subtracts the open holds that are younger than `STORED_VALUE_HOLD_HOURS`.
 */
import { STORED_VALUE_HOLD_HOURS } from "@supershop/shared";
import { and, eq, gt, notInArray, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { storedValueHolds } from "../../db/schema";

export type HoldRow = typeof storedValueHolds.$inferSelect;
export type NewHold = typeof storedValueHolds.$inferInsert;

export async function lockHold(tx: Tx, id: string): Promise<HoldRow | null> {
  const [row] = await tx
    .select()
    .from(storedValueHolds)
    .where(eq(storedValueHolds.id, id))
    .for("update");
  return row ?? null;
}

export async function findHold(database: DbOrTx, id: string): Promise<HoldRow | null> {
  const [row] = await database.select().from(storedValueHolds).where(eq(storedValueHolds.id, id));
  return row ?? null;
}

/** Inserts the hold; false when a row with its id already exists (a retry or a release). */
export async function insertHold(tx: Tx, row: NewHold): Promise<boolean> {
  const inserted = await tx
    .insert(storedValueHolds)
    .values(row)
    .onConflictDoNothing({ target: storedValueHolds.id })
    .returning({ id: storedValueHolds.id });
  return inserted.length > 0;
}

export async function updateHold(
  tx: Tx,
  id: string,
  patch: Pick<Partial<NewHold>, "status" | "usedAt" | "releasedAt">,
): Promise<void> {
  await tx.update(storedValueHolds).set(patch).where(eq(storedValueHolds.id, id));
}

async function heldSum(database: DbOrTx, where: SQL | undefined, at: Date): Promise<number> {
  const since = new Date(at.getTime() - STORED_VALUE_HOLD_HOURS * 3_600_000);
  const [row] = await database
    .select({ total: sql<string>`coalesce(sum(${storedValueHolds.amountPaisa}), 0)` })
    .from(storedValueHolds)
    .where(and(where, eq(storedValueHolds.status, "held"), gt(storedValueHolds.createdAt, since)));
  return Number(row?.total ?? 0);
}

/** What open holds keep off a gift card's balance (the caller holds the card's lock). */
export function heldOnGiftCard(
  database: DbOrTx,
  giftCardId: string,
  at: Date,
  except: readonly string[] = [],
): Promise<number> {
  return heldSum(
    database,
    and(
      eq(storedValueHolds.giftCardId, giftCardId),
      except.length > 0 ? notInArray(storedValueHolds.id, [...except]) : undefined,
    ),
    at,
  );
}

/** What open holds keep off a customer's wallet (the caller holds the balance's lock). */
export function heldOnWallet(
  database: DbOrTx,
  customerId: string,
  at: Date,
  except: readonly string[] = [],
): Promise<number> {
  return heldSum(
    database,
    and(
      eq(storedValueHolds.customerId, customerId),
      except.length > 0 ? notInArray(storedValueHolds.id, [...except]) : undefined,
    ),
    at,
  );
}
