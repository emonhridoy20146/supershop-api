/** Queries of customer segments (task 7.6, MKT-02, MKT-08, D-168). */
import type { SegmentCondition, SegmentRules } from "@supershop/shared";
import { and, asc, desc, eq, ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { coupons, customers, segmentMembers, segments, users } from "../../db/schema";
import { phoneCondition } from "../customers/customers.repository";
import { areaHash, withPhone } from "../customers/sealed";

export type SegmentRow = typeof segments.$inferSelect;

export async function findSegment(database: DbOrTx, id: string): Promise<SegmentRow | undefined> {
  const [row] = await database.select().from(segments).where(eq(segments.id, id));
  return row;
}

export async function lockSegment(tx: Tx, id: string): Promise<SegmentRow | undefined> {
  const [row] = await tx.select().from(segments).where(eq(segments.id, id)).for("update");
  return row;
}

export async function insertSegment(tx: Tx, values: typeof segments.$inferInsert): Promise<void> {
  await tx.insert(segments).values(values);
}

export async function updateSegment(
  tx: Tx,
  id: string,
  values: Partial<typeof segments.$inferInsert>,
): Promise<void> {
  await tx.update(segments).set(values).where(eq(segments.id, id));
}

export async function listSegments(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: { limit: number; offset: number },
): Promise<{ rows: SegmentRow[]; total: number }> {
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(segments)
      .where(where)
      .orderBy(...orderBy, asc(segments.id))
      .limit(window.limit)
      .offset(window.offset),
    database.$count(segments, where),
  ]);
  return { rows, total };
}

export function activeDynamicSegmentIds(database: DbOrTx): Promise<{ id: string }[]> {
  return database
    .select({ id: segments.id })
    .from(segments)
    .where(and(eq(segments.isActive, true), eq(segments.isDynamic, true)))
    .orderBy(asc(segments.id));
}

export async function userNames(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await database
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(inArray(users.id, [...ids]));
  return new Map(rows.map((row) => [row.id, row.name]));
}

// Rules → SQL -------------------------------------------------------------------------------------

const ago = (days: number) => sql`now() - make_interval(days => ${days})`;

/** Completed sales of the customer since `days` ago (alias `s`). */
const salesSince = (days: number) =>
  sql`from sales s where s.customer_id = c.id and s.status = 'completed' and s.sold_at >= ${ago(days)}`;

function spendExpr(days: number): SQL {
  return sql`(coalesce((select sum(s.total_paisa) ${salesSince(days)}), 0)
    - coalesce((select sum(r.amount_paisa) from sale_returns r
        where r.customer_id = c.id and r.returned_at >= ${ago(days)}), 0))`;
}

function range(expr: SQL, min: number | null, max: number | null): SQL {
  const parts: SQL[] = [];
  if (min !== null) parts.push(sql`${expr} >= ${min}`);
  if (max !== null) parts.push(sql`${expr} <= ${max}`);
  return sql.join(parts, sql` and `);
}

function uuidArray(ids: readonly string[]): SQL {
  return sql`array[${sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )}]::uuid[]`;
}

function conditionSql(condition: SegmentCondition, today: string): SQL {
  switch (condition.type) {
    case "last_visit":
      return condition.within
        ? sql`exists (select 1 ${salesSince(condition.days)})`
        : sql`not exists (select 1 ${salesSince(condition.days)})`;
    case "frequency":
      return range(
        sql`(select count(*) ${salesSince(condition.days)})`,
        condition.minBills,
        condition.maxBills,
      );
    case "spend":
      return range(spendExpr(condition.days), condition.minPaisa, condition.maxPaisa);
    case "rfm":
      return sql`exists (select 1 from rfm where rfm.customer_id = c.id
        and rfm.r between ${condition.recency[0]} and ${condition.recency[1]}
        and rfm.f between ${condition.frequency[0]} and ${condition.frequency[1]}
        and rfm.m between ${condition.monetary[0]} and ${condition.monetary[1]})`;
    case "category_affinity":
      return sql`coalesce((
        select sum(si.net_paisa * (si.qty_milli - si.returned_milli) / nullif(si.qty_milli, 0))
        from sale_items si
        join sales s on s.id = si.sale_id and s.sold_at = si.sold_at
        join variants v on v.id = si.variant_id
        join products p on p.id = v.product_id
        where s.customer_id = c.id and s.status = 'completed' and s.sold_at >= ${ago(condition.days)}
          and p.category_id in (
            with recursive tree(id) as (
              select id from categories where id = any(${uuidArray(condition.categoryIds)})
              union select k.id from categories k join tree on k.parent_id = tree.id
            ) select id from tree)
      ), -1) >= greatest(${condition.minSpendPaisa}, 0)`;
    case "area":
      // CUS-12 (D-244): areas are sealed; matched by the blind index of the trimmed lower case.
      return sql`exists (select 1 from customer_addresses a where a.customer_id = c.id
        and a.area_hash = any(array[${sql.join(
          condition.areas.map((area) => sql`${areaHash(area)}`),
          sql`, `,
        )}]::text[]))`;
    case "credit_status": {
      const parts: SQL[] = [];
      for (const state of condition.states) {
        if (state === "none") {
          parts.push(
            sql`not exists (select 1 from credit_accounts ca where ca.customer_id = c.id)`,
          );
        } else if (state === "overdue") {
          parts.push(
            sql`exists (select 1 from credit_accounts ca where ca.customer_id = c.id and ca.overdue_since is not null)`,
          );
        } else {
          parts.push(
            sql`exists (select 1 from credit_accounts ca where ca.customer_id = c.id and ca.status = ${state})`,
          );
        }
      }
      return sql`(${sql.join(parts, sql` or `)})`;
    }
    case "tier": {
      const held = sql`select 1 from customer_tiers ct join tiers t on t.id = ct.tier_id
        where ct.customer_id = c.id and t.is_active and ct.valid_until >= ${today}`;
      const parts: SQL[] = [];
      if (condition.tierIds.length > 0) {
        parts.push(sql`exists (${held} and ct.tier_id = any(${uuidArray(condition.tierIds)}))`);
      }
      if (condition.includeNone) parts.push(sql`not exists (${held})`);
      return parts.length === 0 ? sql`false` : sql`(${sql.join(parts, sql` or `)})`;
    }
    case "customer_group":
      return sql`c.group_id = any(${uuidArray(condition.groupIds)})`;
    case "home_branch":
      return sql`c.home_branch_id = any(${uuidArray(condition.branchIds)})`;
    case "points_balance":
      return range(
        sql`coalesce((select cp.balance from customer_points cp where cp.customer_id = c.id), 0)`,
        condition.min,
        condition.max,
      );
    case "joined_within":
      return sql`c.created_at >= ${ago(condition.days)}`;
  }
}

/** `with rfm as (…)` when a condition needs RFM scores. */
function rfmCte(rules: SegmentRules, rfmWindowDays: number): SQL {
  if (!rules.conditions.some((condition) => condition.type === "rfm")) return sql``;
  return sql`with base as (
      select customer_id, max(sold_at) as last_at, count(*) as bills, sum(total_paisa) as spend
      from sales where status = 'completed' and customer_id is not null
        and sold_at >= ${ago(rfmWindowDays)}
      group by customer_id
    ), rfm as (
      select customer_id,
        ntile(5) over (order by last_at) as r,
        ntile(5) over (order by bills) as f,
        ntile(5) over (order by spend) as m
      from base
    ) `;
}

function whereOf(rules: SegmentRules, today: string): SQL {
  const parts = rules.conditions.map((condition) => sql`(${conditionSql(condition, today)})`);
  const matched =
    parts.length === 0
      ? sql`true`
      : sql.join(parts, rules.match === "all" ? sql` and ` : sql` or `);
  const consent = rules.marketingConsentOnly ? sql` and c.marketing_consent` : sql``;
  return sql`c.is_active and c.merged_into_id is null and (${matched})${consent}`;
}

/** Ids of the active customers the rules pick. */
export async function matchingCustomerIds(
  database: DbOrTx,
  rules: SegmentRules,
  today: string,
  rfmWindowDays: number,
  limit?: number,
): Promise<string[]> {
  const cap = limit === undefined ? sql`` : sql` limit ${limit}`;
  const result = await database.execute<{ id: string }>(
    sql`${rfmCte(rules, rfmWindowDays)}select c.id from customers c where ${whereOf(rules, today)} order by c.name, c.id${cap}`,
  );
  return result.rows.map((row) => row.id);
}

export async function countMatching(
  database: DbOrTx,
  rules: SegmentRules,
  today: string,
  rfmWindowDays: number,
): Promise<number> {
  const result = await database.execute<{ n: number }>(
    sql`${rfmCte(rules, rfmWindowDays)}select count(*)::int as n from customers c where ${whereOf(rules, today)}`,
  );
  return result.rows[0]?.n ?? 0;
}

// Members -----------------------------------------------------------------------------------------

/** Makes the member list exactly `ids` (adds the new, drops the gone). Returns the count. */
export async function replaceMembers(
  tx: Tx,
  segmentId: string,
  ids: readonly string[],
): Promise<number> {
  await tx.execute(sql`delete from segment_members where segment_id = ${segmentId}
    and not (customer_id = any(${ids.length === 0 ? sql`array[]::uuid[]` : uuidArray(ids)}))`);
  await addMembers(tx, segmentId, ids);
  return ids.length;
}

export async function addMembers(tx: Tx, segmentId: string, ids: readonly string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += 1000) {
    const chunk = ids.slice(i, i + 1000);
    await tx
      .insert(segmentMembers)
      .values(chunk.map((customerId) => ({ segmentId, customerId })))
      .onConflictDoNothing();
  }
}

export async function removeMembers(
  tx: Tx,
  segmentId: string,
  ids: readonly string[],
): Promise<void> {
  await tx
    .delete(segmentMembers)
    .where(
      and(eq(segmentMembers.segmentId, segmentId), inArray(segmentMembers.customerId, [...ids])),
    );
}

export function countMembers(database: DbOrTx, segmentId: string): Promise<number> {
  return database.$count(segmentMembers, eq(segmentMembers.segmentId, segmentId));
}

export async function activeCustomerIds(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await database
    .select({ id: customers.id })
    .from(customers)
    .where(and(inArray(customers.id, [...ids]), eq(customers.isActive, true)));
  return new Set(rows.map((row) => row.id));
}

export function memberIds(database: DbOrTx, segmentId: string): Promise<{ customerId: string }[]> {
  return database
    .select({ customerId: segmentMembers.customerId })
    .from(segmentMembers)
    .innerJoin(customers, eq(customers.id, segmentMembers.customerId))
    .where(and(eq(segmentMembers.segmentId, segmentId), eq(customers.isActive, true)))
    .orderBy(asc(segmentMembers.customerId));
}

export interface MemberRow {
  customerId: string;
  code: string;
  name: string;
  phone: string | null;
  tierId: string | null;
  tierName: string | null;
  lastVisitAt: Date | null;
  addedAt: Date;
}

const lastVisit = sql<Date | null>`(select max(s.sold_at) from sales s
  where s.customer_id = ${customers.id} and s.status = 'completed')`;

function memberSelect(database: DbOrTx, today: string) {
  return database
    .select({
      customerId: customers.id,
      code: customers.code,
      name: customers.name,
      phoneEnc: customers.phoneEnc,
      tierId: sql<
        string | null
      >`(select t.id from customer_tiers ct join tiers t on t.id = ct.tier_id
        where ct.customer_id = ${customers.id} and t.is_active and ct.valid_until >= ${today})`,
      tierName: sql<
        string | null
      >`(select t.name from customer_tiers ct join tiers t on t.id = ct.tier_id
        where ct.customer_id = ${customers.id} and t.is_active and ct.valid_until >= ${today})`,
      lastVisitAt: lastVisit.mapWith((value: string | Date | null) =>
        value === null ? null : new Date(value),
      ),
      addedAt: segmentMembers.addedAt,
    })
    .from(segmentMembers)
    .innerJoin(customers, eq(customers.id, segmentMembers.customerId));
}

export async function listMembers(
  database: DbOrTx,
  segmentId: string,
  options: { q?: string | undefined; sort: "name" | "addedAt"; asc: boolean; today: string },
  window: { limit: number; offset: number },
): Promise<{ rows: MemberRow[]; total: number }> {
  const q = options.q ? `%${options.q}%` : null;
  const byPhone = options.q ? await phoneCondition(database, options.q) : null;
  const where = and(
    eq(segmentMembers.segmentId, segmentId),
    q ? or(ilike(customers.name, q), ilike(customers.code, q), byPhone ?? undefined) : undefined,
  );
  const by = options.asc ? asc : desc;
  const [rows, [count]] = await Promise.all([
    memberSelect(database, options.today)
      .where(where)
      .orderBy(
        by(options.sort === "name" ? customers.name : segmentMembers.addedAt),
        asc(customers.id),
      )
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ n: sql<number>`count(*)::int` })
      .from(segmentMembers)
      .innerJoin(customers, eq(customers.id, segmentMembers.customerId))
      .where(where),
  ]);
  return { rows: rows.map(withPhone), total: count?.n ?? 0 };
}

/** Member-shaped rows for any customers (the preview sample). */
export async function customerBriefs(
  database: DbOrTx,
  ids: readonly string[],
  today: string,
): Promise<MemberRow[]> {
  if (ids.length === 0) return [];
  const rows = await database
    .select({
      customerId: customers.id,
      code: customers.code,
      name: customers.name,
      phoneEnc: customers.phoneEnc,
      tierId: sql<
        string | null
      >`(select t.id from customer_tiers ct join tiers t on t.id = ct.tier_id
        where ct.customer_id = ${customers.id} and t.is_active and ct.valid_until >= ${today})`,
      tierName: sql<
        string | null
      >`(select t.name from customer_tiers ct join tiers t on t.id = ct.tier_id
        where ct.customer_id = ${customers.id} and t.is_active and ct.valid_until >= ${today})`,
      lastVisitAt: lastVisit.mapWith((value: string | Date | null) =>
        value === null ? null : new Date(value),
      ),
      addedAt: sql<Date>`now()`.mapWith((value: string | Date) => new Date(value)),
    })
    .from(customers)
    .where(inArray(customers.id, [...ids]))
    .orderBy(asc(customers.name), asc(customers.id));
  return rows.map(withPhone);
}

// Targeted coupons (MKT-08) ----------------------------------------------------------------------

export async function batchCustomers(database: DbOrTx, batchId: string): Promise<Set<string>> {
  const rows = await database
    .select({ customerId: coupons.customerId })
    .from(coupons)
    .where(eq(coupons.batchId, batchId));
  return new Set(rows.flatMap((row) => (row.customerId ? [row.customerId] : [])));
}

export async function batchPromotion(database: DbOrTx, batchId: string): Promise<string | null> {
  const [row] = await database
    .select({ promotionId: coupons.promotionId })
    .from(coupons)
    .where(eq(coupons.batchId, batchId))
    .limit(1);
  return row?.promotionId ?? null;
}

export async function insertCoupons(tx: Tx, rows: (typeof coupons.$inferInsert)[]): Promise<void> {
  for (let i = 0; i < rows.length; i += 500) {
    await tx.insert(coupons).values(rows.slice(i, i + 500));
  }
}

export async function codesTaken(database: DbOrTx, codes: readonly string[]): Promise<Set<string>> {
  if (codes.length === 0) return new Set();
  const rows = await database
    .select({ code: coupons.code })
    .from(coupons)
    .where(inArray(coupons.code, [...codes]));
  return new Set(rows.map((row) => row.code));
}
