import { CASH_ACCOUNT_LEDGER } from "@supershop/shared";
import { eq } from "drizzle-orm";
import type { Tx } from "../../db/client";
import { accounts, cashAccounts } from "../../db/schema";
import { newId } from "../../lib/ids";
import { ensureSystemAccounts } from "./posting.repository";

/** The cash accounts every branch has from its first day: the counter tills and the safe. */
export const DEFAULT_BRANCH_CASH_ACCOUNTS = [
  { type: "till", name: "Counter tills" },
  { type: "safe", name: "Branch safe" },
] as const;

/**
 * Creates the default chart of accounts if missing, then the branch's till and safe cash
 * accounts (idempotent: an existing account of the same name is left alone).
 */
export async function createDefaultCashAccounts(
  tx: Tx,
  branchId: string,
  actorId: string | null,
): Promise<number> {
  await ensureSystemAccounts(tx);
  let created = 0;
  for (const account of DEFAULT_BRANCH_CASH_ACCOUNTS) {
    const [ledger] = await tx
      .select({ id: accounts.id })
      .from(accounts)
      .where(eq(accounts.systemKey, CASH_ACCOUNT_LEDGER[account.type]));
    if (!ledger) throw new Error(`System account ${CASH_ACCOUNT_LEDGER[account.type]} is missing`);
    const rows = await tx
      .insert(cashAccounts)
      .values({
        id: newId(),
        branchId,
        type: account.type,
        name: account.name,
        ledgerAccountId: ledger.id,
        createdBy: actorId,
        updatedBy: actorId,
      })
      .onConflictDoNothing()
      .returning({ id: cashAccounts.id });
    created += rows.length;
  }
  return created;
}
