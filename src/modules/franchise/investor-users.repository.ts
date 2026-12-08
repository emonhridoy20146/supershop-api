/** FRN-05 (D-222): an investor's portal sign-ins (users of type `investor`). */
import { and, asc, eq } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { roles, users } from "../../db/schema";

export type InvestorUserRow = typeof users.$inferSelect;

export function listInvestorUsers(
  database: DbOrTx,
  investorId: string,
): Promise<InvestorUserRow[]> {
  return database
    .select()
    .from(users)
    .where(and(eq(users.type, "investor"), eq(users.investorId, investorId)))
    .orderBy(asc(users.name), asc(users.id));
}

/** A portal user of this investor (another investor's user is "not found"). */
export async function findInvestorUser(
  database: DbOrTx,
  investorId: string,
  userId: string,
): Promise<InvestorUserRow | undefined> {
  const [row] = await database
    .select()
    .from(users)
    .where(and(eq(users.id, userId), eq(users.type, "investor"), eq(users.investorId, investorId)));
  return row;
}

export async function investorRoleId(database: DbOrTx): Promise<string | undefined> {
  const [row] = await database
    .select({ id: roles.id })
    .from(roles)
    .where(and(eq(roles.key, "investor"), eq(roles.audience, "investor")));
  return row?.id;
}
