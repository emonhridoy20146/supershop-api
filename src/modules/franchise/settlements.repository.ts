/**
 * Investor store settlements (FRN-03; task 7.E19, D-221): queries only.
 */
import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { investorCharges, investorSettlements } from "../../db/schema";
import { inBranches, rowsOf, type SqlRow } from "../reports/report-kit";
import { CHARGE_SELECT } from "./investors.repository";

export type SettlementRow = typeof investorSettlements.$inferSelect;
type Branches = readonly string[] | "all";
type Page = { sort: { field: string; direction: "asc" | "desc" }; limit: number; offset: number };

export async function insertSettlement(
  tx: Tx,
  row: typeof investorSettlements.$inferInsert,
): Promise<void> {
  await tx.insert(investorSettlements).values(row);
}

export async function findSettlementRow(
  database: DbOrTx,
  id: string,
): Promise<SettlementRow | undefined> {
  const [row] = await database
    .select()
    .from(investorSettlements)
    .where(eq(investorSettlements.id, id));
  return row;
}

export async function lockSettlement(tx: Tx, id: string): Promise<SettlementRow | undefined> {
  const [row] = await tx
    .select()
    .from(investorSettlements)
    .where(eq(investorSettlements.id, id))
    .for("update");
  return row;
}

export async function updateSettlement(
  tx: Tx,
  id: string,
  set: Partial<typeof investorSettlements.$inferInsert>,
): Promise<void> {
  await tx
    .update(investorSettlements)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(investorSettlements.id, id));
}

/** The agreement's latest settlement that is not cancelled. */
export async function lastLive(
  database: DbOrTx,
  storeId: string,
): Promise<SettlementRow | undefined> {
  const [row] = await database
    .select()
    .from(investorSettlements)
    .where(
      and(
        eq(investorSettlements.investorStoreId, storeId),
        sql`${investorSettlements.status} <> 'cancelled'`,
      ),
    )
    .orderBy(sql`${investorSettlements.periodTo} desc`)
    .limit(1);
  return row;
}

/** Live charges of the agreement not yet in a settlement, up to a day; locked. */
export async function openCharges(
  tx: Tx,
  storeId: string,
  upTo: string,
): Promise<{ id: string; amountPaisa: number }[]> {
  return tx
    .select({ id: investorCharges.id, amountPaisa: investorCharges.amountPaisa })
    .from(investorCharges)
    .where(
      and(
        eq(investorCharges.investorStoreId, storeId),
        isNull(investorCharges.voidedAt),
        isNull(investorCharges.settlementId),
        sql`${investorCharges.chargedOn} <= ${upTo}::date`,
      ),
    )
    .for("update");
}

/** The settled (approved or paid) settlements of an agreement before a day: their totals. */
export async function settledBefore(
  database: DbOrTx,
  storeId: string,
  before: string,
): Promise<{ count: number; grossPaisa: number; lossCarriedPaisa: number }> {
  const rows = await rowsOf(
    database,
    sql`select count(*)::int as count,
        coalesce(sum(gross_profit_paisa + prior_adjustment_paisa), 0)::text as gross,
        (array_agg(loss_carried_paisa order by period_to desc))[1]::text as loss
      from investor_settlements
      where investor_store_id = ${storeId}::uuid and status in ('approved', 'paid')
        and period_to < ${before}::date`,
  );
  const row = rows[0];
  return {
    count: Number(row?.count ?? 0),
    grossPaisa: Number(row?.gross ?? 0),
    lossCarriedPaisa: Number(row?.loss ?? 0),
  };
}

/** A live settlement of the agreement after a day (only the latest may be cancelled). */
export async function liveAfter(
  database: DbOrTx,
  storeId: string,
  after: string,
): Promise<boolean> {
  const rows = await rowsOf(
    database,
    sql`select 1 from investor_settlements
      where investor_store_id = ${storeId}::uuid and status <> 'cancelled'
        and period_from > ${after}::date limit 1`,
  );
  return rows.length > 0;
}

/** The charges a settlement takes: linked ones, or for a draft the open ones up to its end. */
export async function settlementCharges(
  database: DbOrTx,
  settlement: { id: string; investorStoreId: string; periodTo: string; status: string },
): Promise<SqlRow[]> {
  const where =
    settlement.status === "draft"
      ? sql`c.investor_store_id = ${settlement.investorStoreId}::uuid and c.voided_at is null
          and c.settlement_id is null and c.charged_on <= ${settlement.periodTo}::date`
      : sql`c.settlement_id = ${settlement.id}::uuid`;
  return rowsOf(database, sql`${CHARGE_SELECT} where ${where} order by c.charged_on, c.id`);
}

export async function linkCharges(
  tx: Tx,
  ids: readonly string[],
  settlementId: string,
): Promise<void> {
  if (ids.length === 0) return;
  await tx
    .update(investorCharges)
    .set({ settlementId })
    .where(inArray(investorCharges.id, [...ids]));
}

export async function unlinkCharges(tx: Tx, settlementId: string): Promise<void> {
  await tx
    .update(investorCharges)
    .set({ settlementId: null })
    .where(eq(investorCharges.settlementId, settlementId));
}

export async function bySettlementPayment(
  database: DbOrTx,
  paymentId: string,
): Promise<string | null> {
  const [row] = await database
    .select({ id: investorSettlements.id })
    .from(investorSettlements)
    .where(eq(investorSettlements.paymentId, paymentId));
  return row?.id ?? null;
}

const SETTLEMENT_SELECT = sql`
  select st.*, i.code as investor_code, i.name as investor_name, b.name as branch_name,
    cu.name as created_name, au.name as approved_name, pu.name as paid_name,
    ca.name as cash_account_name
  from investor_settlements st
  join investors i on i.id = st.investor_id
  join branches b on b.id = st.branch_id
  join users cu on cu.id = st.created_by
  left join users au on au.id = st.approved_by
  left join users pu on pu.id = st.paid_by
  left join cash_accounts ca on ca.id = st.cash_account_id`;

export async function findSettlement(database: DbOrTx, id: string): Promise<SqlRow | undefined> {
  const rows = await rowsOf(database, sql`${SETTLEMENT_SELECT} where st.id = ${id}::uuid`);
  return rows[0];
}

const SETTLEMENT_SORT: Record<string, SQL> = {
  periodTo: sql`st.period_to`,
  createdAt: sql`st.created_at`,
};

export async function listSettlements(
  database: DbOrTx,
  filter: {
    branchIds: Branches;
    investorId?: string | undefined;
    investorStoreId?: string | undefined;
    status?: string | undefined;
  },
  page: Page,
): Promise<{ rows: SqlRow[]; total: number }> {
  const where = sql`${inBranches(sql`st.branch_id`, filter.branchIds)}
    and ${filter.investorId ? sql`st.investor_id = ${filter.investorId}::uuid` : sql`true`}
    and ${filter.investorStoreId ? sql`st.investor_store_id = ${filter.investorStoreId}::uuid` : sql`true`}
    and ${filter.status ? sql`st.status = ${filter.status}::investor_settlement_status` : sql`true`}`;
  const order = SETTLEMENT_SORT[page.sort.field] ?? sql`st.period_to`;
  const direction = page.sort.direction === "asc" ? sql`asc` : sql`desc`;
  const [rows, counted] = await Promise.all([
    rowsOf(
      database,
      sql`${SETTLEMENT_SELECT} where ${where}
        order by ${order} ${direction}, st.id limit ${page.limit} offset ${page.offset}`,
    ),
    rowsOf(
      database,
      sql`select count(*)::int as total from investor_settlements st where ${where}`,
    ),
  ]);
  return { rows, total: Number(counted[0]?.total ?? 0) };
}
