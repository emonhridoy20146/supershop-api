import { desc, eq, sql } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { creditProvisions, users } from "../../db/schema";
import { num, rowsOf } from "../reports/report-kit";

export type CreditProvisionRow = typeof creditProvisions.$inferSelect;

/** What the provision account holds now, by branch (credits less debits). */
export async function provisionBalances(database: DbOrTx): Promise<Map<string | null, number>> {
  const rows = await rowsOf(
    database,
    sql`
    select l.branch_id, coalesce(sum(l.credit_paisa - l.debit_paisa), 0)::text as balance
    from journal_lines l join accounts a on a.id = l.account_id
    where a.system_key = 'doubtful_debt_provision'
    group by l.branch_id`,
  );
  return new Map(
    rows.map((row) => [row.branch_id === null ? null : String(row.branch_id), num(row.balance)]),
  );
}

export async function latestAsOf(database: DbOrTx): Promise<string | null> {
  const [row] = await database
    .select({ asOf: sql<string | null>`max(${creditProvisions.asOf})::text` })
    .from(creditProvisions);
  return row?.asOf ?? null;
}

export async function insert(database: DbOrTx, values: typeof creditProvisions.$inferInsert) {
  await database.insert(creditProvisions).values(values);
}

const select = (database: DbOrTx) =>
  database
    .select({ provision: creditProvisions, userName: users.name })
    .from(creditProvisions)
    .leftJoin(users, eq(users.id, creditProvisions.createdBy));

export type CreditProvisionView = Awaited<ReturnType<typeof select>>[number];

export async function find(database: DbOrTx, id: string): Promise<CreditProvisionView | undefined> {
  const [row] = await select(database).where(eq(creditProvisions.id, id));
  return row;
}

export async function list(database: DbOrTx, page: { limit: number; offset: number }) {
  const rows = await select(database)
    .orderBy(desc(creditProvisions.asOf), desc(creditProvisions.createdAt))
    .limit(page.limit)
    .offset(page.offset);
  const [count] = await database.select({ n: sql<number>`count(*)::int` }).from(creditProvisions);
  return { rows, total: count?.n ?? 0 };
}

/** Serialises provision postings (a transaction-scoped advisory lock). */
export async function lockProvisions(database: DbOrTx): Promise<void> {
  await database.execute(sql`select pg_advisory_xact_lock(hashtext('credit_provisions'))`);
}
