import { and, asc, eq } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { heldCarts, terminals, users } from "../../db/schema";

const columns = {
  cart: heldCarts,
  terminalCode: terminals.code,
  cashierName: users.name,
};

function select(database: DbOrTx) {
  return database
    .select(columns)
    .from(heldCarts)
    .innerJoin(terminals, eq(terminals.id, heldCarts.terminalId))
    .innerJoin(users, eq(users.id, heldCarts.cashierId));
}

export async function find(database: DbOrTx, id: string) {
  const [row] = await select(database).where(eq(heldCarts.id, id));
  return row;
}

export function ofTerminal(database: DbOrTx, terminalId: string) {
  return select(database)
    .where(eq(heldCarts.terminalId, terminalId))
    .orderBy(asc(heldCarts.createdAt), asc(heldCarts.id));
}

export function ofCashier(database: DbOrTx, cashierId: string) {
  return select(database)
    .where(eq(heldCarts.cashierId, cashierId))
    .orderBy(asc(heldCarts.createdAt), asc(heldCarts.id));
}

export async function insert(tx: Tx, row: typeof heldCarts.$inferInsert): Promise<void> {
  await tx.insert(heldCarts).values(row);
}

export async function remove(tx: Tx, id: string, terminalId: string): Promise<boolean> {
  const rows = await tx
    .delete(heldCarts)
    .where(and(eq(heldCarts.id, id), eq(heldCarts.terminalId, terminalId)))
    .returning({ id: heldCarts.id });
  return rows.length > 0;
}
