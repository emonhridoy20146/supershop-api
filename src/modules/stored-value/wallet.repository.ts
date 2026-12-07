import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { branches, customers, storeCreditLedger, users } from "../../db/schema";

export async function customerBrief(database: DbOrTx, id: string) {
  const [row] = await database
    .select({ id: customers.id, name: customers.name, isActive: customers.isActive })
    .from(customers)
    .where(eq(customers.id, id));
  return row ?? null;
}

export async function entriesOf(
  database: DbOrTx,
  customerId: string,
  ascending: boolean,
  page: { limit: number; offset: number },
) {
  const where = eq(storeCreditLedger.customerId, customerId);
  const rows = await database
    .select({
      entry: storeCreditLedger,
      branch: { id: branches.id, code: branches.code, name: branches.name },
      userName: users.name,
    })
    .from(storeCreditLedger)
    .leftJoin(branches, eq(branches.id, storeCreditLedger.branchId))
    .leftJoin(users, eq(users.id, storeCreditLedger.createdBy))
    .where(where)
    .orderBy(
      ascending ? asc(storeCreditLedger.createdAt) : desc(storeCreditLedger.createdAt),
      asc(storeCreditLedger.id),
    )
    .limit(page.limit)
    .offset(page.offset);
  const [count] = await database
    .select({ total: sql<number>`count(*)::int` })
    .from(storeCreditLedger)
    .where(where);
  return { rows, total: count?.total ?? 0 };
}

export async function entryExists(database: DbOrTx, refType: string, refId: string) {
  const [row] = await database
    .select({ id: storeCreditLedger.id })
    .from(storeCreditLedger)
    .where(and(eq(storeCreditLedger.refType, refType), eq(storeCreditLedger.refId, refId)))
    .limit(1);
  return row !== undefined;
}

/** The wallet balance right after a top-up or pay-out document. */
export async function balanceAfterOf(
  database: DbOrTx,
  kind: "wallet_topup" | "wallet_withdraw",
  id: string,
): Promise<number | null> {
  const [row] = await database
    .select({ balance: storeCreditLedger.balanceAfterPaisa })
    .from(storeCreditLedger)
    .where(
      and(
        eq(storeCreditLedger.refType, "stored_value"),
        eq(storeCreditLedger.refId, id),
        eq(storeCreditLedger.type, kind === "wallet_topup" ? "topup" : "withdraw"),
      ),
    )
    .limit(1);
  return row?.balance ?? null;
}
