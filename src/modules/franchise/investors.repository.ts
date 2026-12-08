/**
 * Investor stores (FRN-01…04; task 7.E19, D-220): queries only.
 */
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { investorCharges, investorLedger, investors, investorStores } from "../../db/schema";
import { inBranches, rowsOf, type SqlRow } from "../reports/report-kit";

export type InvestorRow = typeof investors.$inferSelect;
export type InvestorStoreRow = typeof investorStores.$inferSelect;
export type InvestorChargeRow = typeof investorCharges.$inferSelect;
type Branches = readonly string[] | "all";
type Page = { sort: { field: string; direction: "asc" | "desc" }; limit: number; offset: number };

const direction = (page: Page) => (page.sort.direction === "asc" ? sql`asc` : sql`desc`);

// Investors -----------------------------------------------------------------------------------

export async function insertInvestor(tx: Tx, row: typeof investors.$inferInsert): Promise<void> {
  await tx.insert(investors).values(row);
}

export async function findInvestorRow(
  database: DbOrTx,
  id: string,
): Promise<InvestorRow | undefined> {
  const [row] = await database.select().from(investors).where(eq(investors.id, id));
  return row;
}

export async function lockInvestor(tx: Tx, id: string): Promise<InvestorRow | undefined> {
  const [row] = await tx.select().from(investors).where(eq(investors.id, id)).for("update");
  return row;
}

export async function investorByCode(database: DbOrTx, code: string): Promise<string | null> {
  const [row] = await database
    .select({ id: investors.id })
    .from(investors)
    .where(eq(investors.code, code));
  return row?.id ?? null;
}

export async function updateInvestor(
  tx: Tx,
  id: string,
  set: Partial<typeof investors.$inferInsert>,
): Promise<void> {
  await tx
    .update(investors)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(investors.id, id));
}

const INVESTOR_SELECT = (today: string) => sql`
  select i.*,
    (select count(*)::int from investor_stores s where s.investor_id = i.id
      and s.starts_on <= ${today}::date and (s.ends_on is null or s.ends_on >= ${today}::date))
      as active_stores,
    coalesce((select sum(l.amount_paisa) from investor_ledger l where l.investor_id = i.id), 0)::text
      as balance
  from investors i`;

export async function findInvestor(
  database: DbOrTx,
  id: string,
  today: string,
): Promise<SqlRow | undefined> {
  const rows = await rowsOf(database, sql`${INVESTOR_SELECT(today)} where i.id = ${id}::uuid`);
  return rows[0];
}

const INVESTOR_SORT: Record<string, SQL> = {
  code: sql`i.code`,
  name: sql`i.name`,
  createdAt: sql`i.created_at`,
};

export async function listInvestors(
  database: DbOrTx,
  filter: { isActive?: boolean | undefined; search?: string | undefined; today: string },
  page: Page,
): Promise<{ rows: SqlRow[]; total: number }> {
  const where = sql`${filter.isActive === undefined ? sql`true` : sql`i.is_active = ${filter.isActive}`}
    and ${
      filter.search
        ? sql`(i.code ilike ${filter.search} or i.name ilike ${filter.search}
            or i.phone ilike ${filter.search})`
        : sql`true`
    }`;
  const order = INVESTOR_SORT[page.sort.field] ?? sql`i.code`;
  const [rows, counted] = await Promise.all([
    rowsOf(
      database,
      sql`${INVESTOR_SELECT(filter.today)} where ${where}
        order by ${order} ${direction(page)}, i.id limit ${page.limit} offset ${page.offset}`,
    ),
    rowsOf(database, sql`select count(*)::int as total from investors i where ${where}`),
  ]);
  return { rows, total: Number(counted[0]?.total ?? 0) };
}

// Store agreements ----------------------------------------------------------------------------

export async function insertStore(tx: Tx, row: typeof investorStores.$inferInsert): Promise<void> {
  await tx.insert(investorStores).values(row);
}

export async function findStoreRow(
  database: DbOrTx,
  id: string,
): Promise<InvestorStoreRow | undefined> {
  const [row] = await database.select().from(investorStores).where(eq(investorStores.id, id));
  return row;
}

export async function lockStore(tx: Tx, id: string): Promise<InvestorStoreRow | undefined> {
  const [row] = await tx
    .select()
    .from(investorStores)
    .where(eq(investorStores.id, id))
    .for("update");
  return row;
}

export async function updateStore(
  tx: Tx,
  id: string,
  set: Partial<typeof investorStores.$inferInsert>,
): Promise<void> {
  await tx
    .update(investorStores)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(investorStores.id, id));
}

/** Serialises agreement changes of one branch. */
export async function lockBranch(tx: Tx, branchId: string): Promise<boolean> {
  const rows = await rowsOf(
    tx,
    sql`select id from branches where id = ${branchId}::uuid for update`,
  );
  return rows.length > 0;
}

/** Another agreement of the branch whose dates meet `[startsOn, endsOn]`. */
export async function overlapping(
  database: DbOrTx,
  input: { branchId: string; startsOn: string; endsOn: string | null; exceptId?: string },
): Promise<SqlRow | undefined> {
  const rows = await rowsOf(
    database,
    sql`select s.id::text, s.starts_on::text, s.ends_on::text from investor_stores s
      where s.branch_id = ${input.branchId}::uuid
        and s.id <> ${input.exceptId ?? "00000000-0000-0000-0000-000000000000"}::uuid
        and s.starts_on <= coalesce(${input.endsOn}::date, 'infinity'::date)
        and coalesce(s.ends_on, 'infinity'::date) >= ${input.startsOn}::date
      limit 1`,
  );
  return rows[0];
}

const STORE_SELECT = sql`
  select s.*, i.code as investor_code, i.name as investor_name,
    b.code as branch_code, b.name as branch_name
  from investor_stores s
  join investors i on i.id = s.investor_id
  join branches b on b.id = s.branch_id`;

export async function findStore(database: DbOrTx, id: string): Promise<SqlRow | undefined> {
  const rows = await rowsOf(database, sql`${STORE_SELECT} where s.id = ${id}::uuid`);
  return rows[0];
}

const STORE_SORT: Record<string, SQL> = {
  startsOn: sql`s.starts_on`,
  branch: sql`b.name`,
};

export async function listStores(
  database: DbOrTx,
  filter: {
    branchIds: Branches;
    investorId?: string | undefined;
    branchId?: string | undefined;
    current?: boolean | undefined;
    today: string;
  },
  page: Page,
): Promise<{ rows: SqlRow[]; total: number }> {
  const inForce = sql`s.starts_on <= ${filter.today}::date
    and (s.ends_on is null or s.ends_on >= ${filter.today}::date)`;
  const currentFilter: Record<"true" | "false" | "any", SQL> = {
    true: inForce,
    false: sql`not (${inForce})`,
    any: sql`true`,
  };
  const currentKey = filter.current === undefined ? "any" : String(filter.current);
  const where = sql`${inBranches(sql`s.branch_id`, filter.branchIds)}
    and ${filter.investorId ? sql`s.investor_id = ${filter.investorId}::uuid` : sql`true`}
    and ${filter.branchId ? sql`s.branch_id = ${filter.branchId}::uuid` : sql`true`}
    and ${currentFilter[currentKey as "true" | "false" | "any"]}`;
  const order = STORE_SORT[page.sort.field] ?? sql`s.starts_on`;
  const [rows, counted] = await Promise.all([
    rowsOf(
      database,
      sql`${STORE_SELECT} where ${where}
        order by ${order} ${direction(page)}, s.id limit ${page.limit} offset ${page.offset}`,
    ),
    rowsOf(
      database,
      sql`select count(*)::int as total from investor_stores s join branches b on b.id = s.branch_id
        where ${where}`,
    ),
  ]);
  return { rows, total: Number(counted[0]?.total ?? 0) };
}

/** Agreements with a monthly rent in force on `day` whose investor is active. */
export async function rentDue(database: DbOrTx, day: string): Promise<InvestorStoreRow[]> {
  const rows = await database
    .select({ store: investorStores })
    .from(investorStores)
    .innerJoin(investors, eq(investors.id, investorStores.investorId))
    .where(
      and(
        eq(investors.isActive, true),
        sql`${investorStores.monthlyRentPaisa} is not null`,
        sql`${investorStores.startsOn} <= ${day}::date`,
        sql`(${investorStores.endsOn} is null or ${investorStores.endsOn} >= date_trunc('month', ${day}::date)::date)`,
      ),
    );
  return rows.map((row) => row.store);
}

// Store P&L -----------------------------------------------------------------------------------

/** Journal totals of the branch by month and system account, for the gross-margin lines. */
export async function pnlLines(
  database: DbOrTx,
  input: { branchId: string; from: string; to: string },
): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`select to_char(l.business_date, 'YYYY-MM') as month, a.system_key,
        sum(l.debit_paisa)::text as debit, sum(l.credit_paisa)::text as credit
      from journal_lines l join accounts a on a.id = l.account_id
      where l.branch_id = ${input.branchId}::uuid
        and l.business_date between ${input.from}::date and ${input.to}::date
        and a.system_key in ('sales', 'sales_returns', 'cogs', 'purchase_rebates')
      group by 1, 2`,
  );
}

export async function chargesByMonth(
  database: DbOrTx,
  input: { storeId: string; from: string; to: string },
): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`select to_char(c.charged_on, 'YYYY-MM') as month, sum(c.amount_paisa)::text as amount
      from investor_charges c
      where c.investor_store_id = ${input.storeId}::uuid and c.voided_at is null
        and c.charged_on between ${input.from}::date and ${input.to}::date
      group by 1`,
  );
}

// Charges -------------------------------------------------------------------------------------

export async function insertCharge(
  tx: Tx,
  row: typeof investorCharges.$inferInsert,
): Promise<void> {
  await tx.insert(investorCharges).values(row);
}

export async function findChargeRow(
  database: DbOrTx,
  id: string,
): Promise<InvestorChargeRow | undefined> {
  const [row] = await database.select().from(investorCharges).where(eq(investorCharges.id, id));
  return row;
}

export async function lockCharge(tx: Tx, id: string): Promise<InvestorChargeRow | undefined> {
  const [row] = await tx
    .select()
    .from(investorCharges)
    .where(eq(investorCharges.id, id))
    .for("update");
  return row;
}

export async function updateCharge(
  tx: Tx,
  id: string,
  set: Partial<typeof investorCharges.$inferInsert>,
): Promise<void> {
  await tx.update(investorCharges).set(set).where(eq(investorCharges.id, id));
}

/** Whether the month's rent was charged (a cancelled rent is waived, not charged again). */
export async function rentCharged(database: DbOrTx, storeId: string, period: string) {
  const rows = await rowsOf(
    database,
    sql`select id from investor_charges where investor_store_id = ${storeId}::uuid
      and source = 'monthly_rent' and period = ${period}`,
  );
  return rows.length > 0;
}

/** The latest live charge of an agreement, to stop an agreement ending before it. */
export async function lastChargeOn(database: DbOrTx, storeId: string): Promise<string | null> {
  const rows = await rowsOf(
    database,
    sql`select max(charged_on)::text as last from investor_charges
      where investor_store_id = ${storeId}::uuid and voided_at is null`,
  );
  return rows[0]?.last === null || rows[0]?.last === undefined ? null : String(rows[0].last);
}

export const CHARGE_SELECT = sql`
  select c.*, b.name as branch_name, i.name as investor_name, u.name as created_name
  from investor_charges c
  join branches b on b.id = c.branch_id
  join investors i on i.id = c.investor_id
  left join users u on u.id = c.created_by`;

export async function findCharge(database: DbOrTx, id: string): Promise<SqlRow | undefined> {
  const rows = await rowsOf(database, sql`${CHARGE_SELECT} where c.id = ${id}::uuid`);
  return rows[0];
}

const CHARGE_SORT: Record<string, SQL> = {
  chargedOn: sql`c.charged_on`,
  amountPaisa: sql`c.amount_paisa`,
};

export async function listCharges(
  database: DbOrTx,
  filter: {
    branchIds: Branches;
    investorId?: string | undefined;
    investorStoreId?: string | undefined;
    kind?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
    voided?: boolean | undefined;
  },
  page: Page,
): Promise<{ rows: SqlRow[]; total: number }> {
  const voidedFilter: Record<"true" | "false" | "any", SQL> = {
    true: sql`c.voided_at is not null`,
    false: sql`c.voided_at is null`,
    any: sql`true`,
  };
  const voidedKey = filter.voided === undefined ? "any" : String(filter.voided);
  const where = sql`${inBranches(sql`c.branch_id`, filter.branchIds)}
    and ${filter.investorId ? sql`c.investor_id = ${filter.investorId}::uuid` : sql`true`}
    and ${filter.investorStoreId ? sql`c.investor_store_id = ${filter.investorStoreId}::uuid` : sql`true`}
    and ${filter.kind ? sql`c.kind = ${filter.kind}::investor_charge_kind` : sql`true`}
    and ${filter.from ? sql`c.charged_on >= ${filter.from}::date` : sql`true`}
    and ${filter.to ? sql`c.charged_on <= ${filter.to}::date` : sql`true`}
    and ${voidedFilter[voidedKey as "true" | "false" | "any"]}`;
  const order = CHARGE_SORT[page.sort.field] ?? sql`c.charged_on`;
  const [rows, counted] = await Promise.all([
    rowsOf(
      database,
      sql`${CHARGE_SELECT} where ${where}
        order by ${order} ${direction(page)}, c.id limit ${page.limit} offset ${page.offset}`,
    ),
    rowsOf(database, sql`select count(*)::int as total from investor_charges c where ${where}`),
  ]);
  return { rows, total: Number(counted[0]?.total ?? 0) };
}

export async function expenseBranch(database: DbOrTx, expenseId: string): Promise<string | null> {
  const rows = await rowsOf(
    database,
    sql`select branch_id::text from expenses where id = ${expenseId}::uuid`,
  );
  return rows[0] ? String(rows[0].branch_id) : null;
}

// The investor's account ----------------------------------------------------------------------

export async function insertLedger(tx: Tx, row: typeof investorLedger.$inferInsert): Promise<void> {
  await tx.insert(investorLedger).values(row);
}

export async function ledgerOpening(
  database: DbOrTx,
  investorId: string,
  before: string | undefined,
): Promise<number> {
  if (before === undefined) return 0;
  const rows = await rowsOf(
    database,
    sql`select coalesce(sum(amount_paisa), 0)::text as total from investor_ledger
      where investor_id = ${investorId}::uuid and business_date < ${before}::date`,
  );
  return Number(rows[0]?.total ?? 0);
}

export async function ledgerEntries(
  database: DbOrTx,
  input: { investorId: string; from?: string | undefined; to?: string | undefined },
): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`select l.*, b.name as branch_name from investor_ledger l
      left join branches b on b.id = l.branch_id
      where l.investor_id = ${input.investorId}::uuid
        and ${input.from ? sql`l.business_date >= ${input.from}::date` : sql`true`}
        and ${input.to ? sql`l.business_date <= ${input.to}::date` : sql`true`}
      order by l.business_date, l.created_at, l.id`,
  );
}
