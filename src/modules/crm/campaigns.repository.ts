/** Queries of campaigns, automations and their message queue (task 7.6, MKT-03/04, D-168). */
import type { AutomationTrigger } from "@supershop/shared";
import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  automations,
  campaignMessages,
  campaigns,
  coupons,
  customers,
  promotions,
  segments,
} from "../../db/schema";

export type CampaignRow = typeof campaigns.$inferSelect;
export type AutomationRow = typeof automations.$inferSelect;
export type CampaignMessageRow = typeof campaignMessages.$inferSelect;

// Campaigns ---------------------------------------------------------------------------------------

export async function findCampaign(database: DbOrTx, id: string): Promise<CampaignRow | undefined> {
  const [row] = await database.select().from(campaigns).where(eq(campaigns.id, id));
  return row;
}

export async function lockCampaign(tx: Tx, id: string): Promise<CampaignRow | undefined> {
  const [row] = await tx.select().from(campaigns).where(eq(campaigns.id, id)).for("update");
  return row;
}

export async function insertCampaign(tx: Tx, values: typeof campaigns.$inferInsert): Promise<void> {
  await tx.insert(campaigns).values(values);
}

export async function updateCampaign(
  tx: Tx,
  id: string,
  values: Partial<typeof campaigns.$inferInsert>,
): Promise<void> {
  await tx.update(campaigns).set(values).where(eq(campaigns.id, id));
}

export async function listCampaigns(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: { limit: number; offset: number },
): Promise<{ rows: CampaignRow[]; total: number }> {
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(campaigns)
      .where(where)
      .orderBy(...orderBy, asc(campaigns.id))
      .limit(window.limit)
      .offset(window.offset),
    database.$count(campaigns, where),
  ]);
  return { rows, total };
}

/** Campaigns whose time has come, and those sending, oldest launch first. */
export function campaignsToSend(database: DbOrTx, now: Date): Promise<CampaignRow[]> {
  return database
    .select()
    .from(campaigns)
    .where(
      sql`${campaigns.status} = 'sending' or (${campaigns.status} = 'scheduled' and ${campaigns.scheduledAt} <= ${now.toISOString()})`,
    )
    .orderBy(asc(campaigns.launchedAt), asc(campaigns.id));
}

// Automations -------------------------------------------------------------------------------------

export async function findAutomation(
  database: DbOrTx,
  id: string,
): Promise<AutomationRow | undefined> {
  const [row] = await database.select().from(automations).where(eq(automations.id, id));
  return row;
}

export async function lockAutomation(tx: Tx, id: string): Promise<AutomationRow | undefined> {
  const [row] = await tx.select().from(automations).where(eq(automations.id, id)).for("update");
  return row;
}

export async function insertAutomation(
  tx: Tx,
  values: typeof automations.$inferInsert,
): Promise<void> {
  await tx.insert(automations).values(values);
}

export async function updateAutomation(
  tx: Tx,
  id: string,
  values: Partial<typeof automations.$inferInsert>,
): Promise<void> {
  await tx.update(automations).set(values).where(eq(automations.id, id));
}

export async function listAutomations(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: { limit: number; offset: number },
): Promise<{ rows: AutomationRow[]; total: number }> {
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(automations)
      .where(where)
      .orderBy(...orderBy, asc(automations.id))
      .limit(window.limit)
      .offset(window.offset),
    database.$count(automations, where),
  ]);
  return { rows, total };
}

export function activeAutomations(database: DbOrTx): Promise<AutomationRow[]> {
  return database
    .select()
    .from(automations)
    .where(eq(automations.isActive, true))
    .orderBy(asc(automations.id));
}

// Names -------------------------------------------------------------------------------------------

export async function namesOf(
  database: DbOrTx,
  ids: { segments: readonly string[]; promotions: readonly string[] },
): Promise<{ segments: Map<string, string>; promotions: Map<string, string> }> {
  const [segmentRows, promotionRows] = await Promise.all([
    ids.segments.length === 0
      ? Promise.resolve([])
      : database
          .select({ id: segments.id, name: segments.name })
          .from(segments)
          .where(inArray(segments.id, [...ids.segments])),
    ids.promotions.length === 0
      ? Promise.resolve([])
      : database
          .select({ id: promotions.id, name: promotions.name })
          .from(promotions)
          .where(inArray(promotions.id, [...ids.promotions])),
  ]);
  return {
    segments: new Map(segmentRows.map((row) => [row.id, row.name])),
    promotions: new Map(promotionRows.map((row) => [row.id, row.name])),
  };
}

// The queue ---------------------------------------------------------------------------------------

export interface StatsRow {
  ownerId: string;
  recipients: number;
  queued: number;
  sent: number;
  failed: number;
  skipped: number;
  costPaisa: number;
  couponsRedeemed: number;
}

/** Message counts per campaign or automation (optionally only since a time). */
export async function stats(
  database: DbOrTx,
  owner: "campaign" | "automation",
  ids: readonly string[],
  since?: Date,
): Promise<Map<string, StatsRow>> {
  if (ids.length === 0) return new Map();
  const column = owner === "campaign" ? campaignMessages.campaignId : campaignMessages.automationId;
  const rows = await database
    .select({
      ownerId: sql<string>`${column}`,
      recipients: sql<number>`count(*)::int`,
      queued: sql<number>`count(*) filter (where ${campaignMessages.status} = 'queued')::int`,
      sent: sql<number>`count(*) filter (where ${campaignMessages.status} = 'sent')::int`,
      failed: sql<number>`count(*) filter (where ${campaignMessages.status} = 'failed')::int`,
      skipped: sql<number>`count(*) filter (where ${campaignMessages.status} = 'skipped')::int`,
      costPaisa: sql<number>`coalesce(sum(${campaignMessages.costPaisa}), 0)::bigint`.mapWith(
        Number,
      ),
      couponsRedeemed: sql<number>`count(*) filter (where ${coupons.usedCount} > 0)::int`,
    })
    .from(campaignMessages)
    .leftJoin(coupons, eq(coupons.id, campaignMessages.couponId))
    .where(
      and(
        inArray(column, [...ids]),
        since ? sql`${campaignMessages.createdAt} >= ${since.toISOString()}` : undefined,
      ),
    )
    .groupBy(column);
  return new Map(rows.map((row) => [row.ownerId, row]));
}

/** Queues the campaign for every active customer of the list (a customer once). */
export async function queueCampaign(
  tx: Tx,
  campaignId: string,
  customerIds: readonly string[],
): Promise<number> {
  let queued = 0;
  for (let i = 0; i < customerIds.length; i += 1000) {
    const rows = await tx
      .insert(campaignMessages)
      .values(
        customerIds.slice(i, i + 1000).map((customerId) => ({
          id: sql`uuid_v7()`,
          campaignId,
          customerId,
        })),
      )
      .onConflictDoNothing()
      .returning({ id: campaignMessages.id });
    queued += rows.length;
  }
  return queued;
}

/** Queues automation messages; one per customer and event (`dedupeKey`). */
export async function queueAutomation(
  tx: Tx,
  automationId: string,
  rows: readonly { customerId: string; dedupeKey: string; context: Record<string, string> }[],
): Promise<number> {
  if (rows.length === 0) return 0;
  const inserted = await tx
    .insert(campaignMessages)
    .values(
      rows.map((row) => ({
        id: sql`uuid_v7()`,
        automationId,
        customerId: row.customerId,
        dedupeKey: row.dedupeKey,
        context: row.context,
      })),
    )
    .onConflictDoNothing()
    .returning({ id: campaignMessages.id });
  return inserted.length;
}

/**
 * Claims the next queued messages of a campaign or an automation for this run: stamps
 * `claimed_at`, so an overlapping run (a manual run beside the schedule) never sends one twice. A
 * claim older than ten minutes (a crashed run) may be taken again.
 */
export async function claimQueued(
  database: DbOrTx,
  owner: { campaignId: string } | { automationId: string },
  limit: number,
  now: Date,
): Promise<CampaignMessageRow[]> {
  const ownerSql =
    "campaignId" in owner
      ? sql`campaign_id = ${owner.campaignId}`
      : sql`automation_id = ${owner.automationId}`;
  const result = await database.execute<{ id: string }>(sql`
    update campaign_messages set claimed_at = ${now.toISOString()}
    where id in (
      select id from campaign_messages
      where ${ownerSql} and status = 'queued'
        and (not_before is null or not_before <= ${now.toISOString()}::timestamptz)
        and (claimed_at is null or claimed_at < ${now.toISOString()}::timestamptz - interval '10 minutes')
      order by created_at, id
      limit ${limit}
      for update skip locked
    ) returning id`);
  const ids = result.rows.map((row) => row.id);
  if (ids.length === 0) return [];
  return database
    .select()
    .from(campaignMessages)
    .where(inArray(campaignMessages.id, ids))
    .orderBy(asc(campaignMessages.createdAt), asc(campaignMessages.id));
}

export async function updateMessage(
  database: DbOrTx,
  id: string,
  values: Partial<typeof campaignMessages.$inferInsert>,
): Promise<void> {
  await database.update(campaignMessages).set(values).where(eq(campaignMessages.id, id));
}

export async function skipQueued(tx: Tx, campaignId: string): Promise<void> {
  await tx
    .update(campaignMessages)
    .set({ status: "skipped", skipReason: "cancelled" })
    .where(and(eq(campaignMessages.campaignId, campaignId), eq(campaignMessages.status, "queued")));
}

export function countQueued(database: DbOrTx, campaignId: string): Promise<number> {
  return database.$count(
    campaignMessages,
    and(eq(campaignMessages.campaignId, campaignId), eq(campaignMessages.status, "queued")),
  );
}

export async function listMessages(
  database: DbOrTx,
  where: SQL,
  sortAsc: boolean,
  window: { limit: number; offset: number },
) {
  const by = sortAsc ? asc : desc;
  const [rows, total] = await Promise.all([
    database
      .select({
        message: campaignMessages,
        customerName: customers.name,
        couponCode: coupons.code,
      })
      .from(campaignMessages)
      .innerJoin(customers, eq(customers.id, campaignMessages.customerId))
      .leftJoin(coupons, eq(coupons.id, campaignMessages.couponId))
      .where(where)
      .orderBy(by(campaignMessages.createdAt), by(campaignMessages.id))
      .limit(window.limit)
      .offset(window.offset),
    database.$count(campaignMessages, where),
  ]);
  return { rows, total };
}

/** What a message needs to be written: the customer, their tier and points. */
export async function recipientFacts(database: DbOrTx, customerId: string, today: string) {
  const result = await database.execute<{
    name: string;
    is_active: boolean;
    home_branch_id: string | null;
    points: number | null;
    tier: string | null;
  }>(sql`select c.name, c.is_active, c.home_branch_id,
      (select cp.balance from customer_points cp where cp.customer_id = c.id) as points,
      (select t.name from customer_tiers ct join tiers t on t.id = ct.tier_id
        where ct.customer_id = c.id and t.is_active and ct.valid_until >= ${today}) as tier
    from customers c where c.id = ${customerId}`);
  return result.rows[0] ?? null;
}

/** The cost of logged messages (either log). */
export async function messageCost(database: DbOrTx, ids: readonly string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const list = sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const result = await database.execute<{ cost: string | null }>(sql`select (
      coalesce((select sum(cost_paisa) from sms_messages where id in (${list})), 0)
    + coalesce((select sum(cost_paisa) from channel_messages where id in (${list})), 0))::text as cost`);
  return Number(result.rows[0]?.cost ?? 0);
}

// Automation candidates (MKT-04) ------------------------------------------------------------------

export interface Candidate {
  customerId: string;
  dedupeKey: string;
  context: Record<string, string>;
}

const inSegment = (segmentId: string | null) =>
  segmentId === null
    ? sql``
    : sql` and exists (select 1 from segment_members sm where sm.segment_id = ${segmentId} and sm.customer_id = c.id)`;

/** Customers an automation is due to message now (before de-duplication). */
export async function candidates(
  database: DbOrTx,
  trigger: AutomationTrigger,
  options: { delay: number; segmentId: string | null; today: string; since: Date; now: Date },
): Promise<Candidate[]> {
  const live = sql`c.is_active and c.merged_into_id is null${inSegment(options.segmentId)}`;
  const day = (offset: number) => sql`(${options.today}::date + ${offset}::int)`;
  let query: SQL;
  switch (trigger) {
    case "birthday":
      // 29 February birthdays are kept on 28 February in other years.
      query = sql`select c.id as customer_id, extract(year from ${options.today}::date)::text as dedupe_key,
          '{}'::jsonb as context
        from customers c where ${live} and c.birth_date is not null and (
          to_char(c.birth_date, 'MM-DD') = to_char(${options.today}::date, 'MM-DD')
          or (to_char(c.birth_date, 'MM-DD') = '02-29' and to_char(${options.today}::date, 'MM-DD') = '02-28'
              and to_char(${options.today}::date + 1, 'MM-DD') = '03-01'))`;
      break;
    case "first_purchase":
      query = sql`select c.id as customer_id, 'first' as dedupe_key, '{}'::jsonb as context
        from customers c where ${live} and (
          select min(s.business_date) from sales s where s.customer_id = c.id and s.status = 'completed'
        ) = ${day(-1)}`;
      break;
    case "after_purchase":
      query = sql`select c.id as customer_id, s.id::text as dedupe_key,
          jsonb_build_object('saleId', s.id::text, 'sale', s.invoice_no, 'branchId', s.branch_id::text) as context
        from sales s join customers c on c.id = s.customer_id
        where ${live} and s.status = 'completed' and s.business_date = ${day(-options.delay)}
          and s.sold_at >= ${day(-options.delay - 1)}::timestamptz`;
      break;
    case "lapsed":
      query = sql`select c.id as customer_id, last_day::text as dedupe_key, '{}'::jsonb as context from (
          select s.customer_id, max(s.business_date) as last_day from sales s
          where s.status = 'completed' and s.customer_id is not null group by s.customer_id
        ) l join customers c on c.id = l.customer_id
        where ${live} and l.last_day = ${day(-options.delay)}`;
      break;
    case "tier_changed":
      query = sql`select c.id as customer_id, h.id::text as dedupe_key,
          jsonb_build_object('tier', coalesce(t.name, '')) as context
        from tier_history h join customers c on c.id = h.customer_id left join tiers t on t.id = h.to_tier_id
        where ${live} and h.created_at >= ${options.since.toISOString()} and h.reason <> 'renewal'`;
      break;
    case "points_expiring":
      query = sql`select distinct c.id as customer_id, ${day(options.delay)}::text as dedupe_key,
          '{}'::jsonb as context
        from points_ledger p join customers c on c.id = p.customer_id
        join customer_points cp on cp.customer_id = c.id
        where ${live} and p.type = 'earn' and p.expires_on = ${day(options.delay)} and cp.balance > 0`;
      break;
    case "cart_abandoned":
      query = sql`select c.id as customer_id, k.id::text || ':' || k.updated_at::text as dedupe_key,
          jsonb_build_object('branchId', k.branch_id::text) as context
        from carts k join customers c on c.id = k.customer_id
        where ${live} and k.expires_at > ${options.now.toISOString()}
          and k.updated_at <= ${options.now.toISOString()}::timestamptz - make_interval(hours => ${options.delay})
          and k.updated_at > ${options.now.toISOString()}::timestamptz - make_interval(hours => ${options.delay + 24})
          and exists (select 1 from cart_items i where i.cart_id = k.id)`;
      break;
  }
  const result = await database.execute<{
    customer_id: string;
    dedupe_key: string;
    context: Record<string, string>;
  }>(query);
  return result.rows.map((row) => ({
    customerId: row.customer_id,
    dedupeKey: row.dedupe_key,
    context: row.context,
  }));
}
