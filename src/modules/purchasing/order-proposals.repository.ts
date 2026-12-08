/** PUR-14 (D-193): queries for order proposals. */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { orderProposalLines, orderProposals, purchaseOrders } from "../../db/schema";
import { num, rowsOf } from "../reports/report-kit";

export type ProposalRow = typeof orderProposals.$inferSelect;
export type ProposalLineRow = typeof orderProposalLines.$inferSelect;

/** What waste and markdowns taught: per variant at the branch over the last `days`. */
export interface VariantFacts {
  readonly shelfLifeDays: number | null;
  readonly wholeUnits: boolean;
  readonly soldMilli: number;
  readonly wasteMilli: number;
  readonly markdowns: number;
}

export async function variantFacts(
  database: DbOrTx,
  branchId: string,
  variantIds: readonly string[],
  days: number,
): Promise<Map<string, VariantFacts>> {
  if (variantIds.length === 0) return new Map();
  const ids = sql.join(
    variantIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const since = sql`((now() at time zone 'Asia/Dhaka')::date - ${days}::int)`;
  const rows = await rowsOf(
    database,
    sql`
    select v.id as variant_id, p.shelf_life_days, not u.allows_fraction as whole_units,
      coalesce((select -sum(m.qty_milli) from stock_movements m
        where m.variant_id = v.id and m.branch_id = ${branchId}::uuid
          and m.type in ('sale', 'sale_return') and m.business_date > ${since}), 0)::text as sold,
      coalesce((select -sum(m.qty_milli) from stock_movements m
        left join adjustments a on m.ref_type = 'adjustment' and a.id = m.ref_id
        where m.variant_id = v.id and m.branch_id = ${branchId}::uuid and m.qty_milli < 0
          and m.business_date > ${since}
          and (m.type = 'destruction' or (m.type = 'adjustment' and a.reason in ('damage', 'expiry')))
      ), 0)::text as waste,
      (select count(*) from price_changes pc
        where pc.variant_id = v.id and pc.is_markdown and pc.status = 'applied'
          and (pc.branch_id = ${branchId}::uuid or pc.branch_id is null)
          and pc.applied_at > ${since}::timestamp)::int as markdowns
    from variants v join products p on p.id = v.product_id
    join units u on u.id = p.base_unit_id
    where v.id in (${ids})`,
  );
  return new Map(
    rows.map((row) => [
      String(row.variant_id),
      {
        shelfLifeDays: row.shelf_life_days === null ? null : num(row.shelf_life_days),
        wholeUnits: row.whole_units === true,
        soldMilli: Math.max(num(row.sold), 0),
        wasteMilli: Math.max(num(row.waste), 0),
        markdowns: num(row.markdowns),
      },
    ]),
  );
}

export async function findProposal(database: DbOrTx, id: string): Promise<ProposalRow | undefined> {
  const [row] = await database.select().from(orderProposals).where(eq(orderProposals.id, id));
  return row;
}

export async function lockProposal(tx: Tx, id: string): Promise<ProposalRow | undefined> {
  const [row] = await tx
    .select()
    .from(orderProposals)
    .where(eq(orderProposals.id, id))
    .for("update");
  return row;
}

export async function insertProposal(
  tx: Tx,
  row: typeof orderProposals.$inferInsert,
  lines: readonly (typeof orderProposalLines.$inferInsert)[],
): Promise<void> {
  await tx.insert(orderProposals).values(row);
  if (lines.length > 0) await tx.insert(orderProposalLines).values([...lines]);
}

export async function linesOf(database: DbOrTx, proposalIds: readonly string[]) {
  if (proposalIds.length === 0) return [];
  return database
    .select()
    .from(orderProposalLines)
    .where(inArray(orderProposalLines.proposalId, [...proposalIds]))
    .orderBy(asc(orderProposalLines.proposalId), asc(orderProposalLines.lineNo));
}

export async function lockLine(
  tx: Tx,
  proposalId: string,
  lineNo: number,
): Promise<ProposalLineRow | undefined> {
  const [row] = await tx
    .select()
    .from(orderProposalLines)
    .where(
      and(eq(orderProposalLines.proposalId, proposalId), eq(orderProposalLines.lineNo, lineNo)),
    )
    .for("update");
  return row;
}

export async function updateLine(
  tx: Tx,
  id: string,
  changes: Partial<typeof orderProposalLines.$inferInsert>,
): Promise<void> {
  await tx
    .update(orderProposalLines)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(orderProposalLines.id, id));
}

export async function updateProposal(
  tx: Tx,
  id: string,
  changes: Partial<typeof orderProposals.$inferInsert>,
): Promise<void> {
  await tx
    .update(orderProposals)
    .set({ ...changes, updatedAt: new Date() })
    .where(eq(orderProposals.id, id));
}

export async function orderNumbers(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, string | null>> {
  if (ids.length === 0) return new Map();
  const rows = await database
    .select({ id: purchaseOrders.id, number: purchaseOrders.number })
    .from(purchaseOrders)
    .where(inArray(purchaseOrders.id, [...ids]));
  return new Map(rows.map((row) => [row.id, row.number]));
}
