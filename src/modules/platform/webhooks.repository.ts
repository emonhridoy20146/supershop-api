/** Webhook endpoints and their deliveries (INT-05; task 7.16, D-183). */
import { eq, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { users, webhookDeliveries, webhookEndpoints } from "../../db/schema";
import { rowsOf, type SqlRow } from "../reports/report-kit";

export type EndpointRow = typeof webhookEndpoints.$inferSelect;
export type DeliveryRow = typeof webhookDeliveries.$inferSelect;

export async function insertEndpoint(
  tx: Tx,
  row: typeof webhookEndpoints.$inferInsert,
): Promise<void> {
  await tx.insert(webhookEndpoints).values(row);
}

export async function lockEndpoint(tx: Tx, id: string): Promise<EndpointRow | undefined> {
  const [row] = await tx
    .select()
    .from(webhookEndpoints)
    .where(eq(webhookEndpoints.id, id))
    .for("update");
  return row;
}

export async function findEndpointRow(
  database: DbOrTx,
  id: string,
): Promise<EndpointRow | undefined> {
  const [row] = await database.select().from(webhookEndpoints).where(eq(webhookEndpoints.id, id));
  return row;
}

export async function updateEndpoint(
  database: DbOrTx,
  id: string,
  set: Partial<typeof webhookEndpoints.$inferInsert>,
): Promise<void> {
  await database
    .update(webhookEndpoints)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(webhookEndpoints.id, id));
}

const ENDPOINT_SELECT = sql`
  select e.id, e.name, e.url, e.events, e.branch_ids, e.is_active, e.disabled_reason,
    e.failure_streak, e.secret_rotated_at, e.created_by, e.created_at, e.updated_at,
    cu.name as created_name,
    case when e.branch_ids is null then null else (
      select coalesce(json_agg(json_build_object('id', b.id, 'name', b.name) order by b.name), '[]')
      from branches b where b.id = any(e.branch_ids)) end as branches,
    (select max(coalesce(d.delivered_at, d.updated_at)) from webhook_deliveries d
      where d.endpoint_id = e.id and d.attempts > 0) as last_delivery_at,
    (select count(*)::int from webhook_deliveries d
      where d.endpoint_id = e.id and d.status in ('pending', 'failed')) as pending
  from webhook_endpoints e join users cu on cu.id = e.created_by`;

export async function findEndpoint(database: DbOrTx, id: string): Promise<SqlRow | undefined> {
  const rows = await rowsOf(database, sql`${ENDPOINT_SELECT} where e.id = ${id}::uuid`);
  return rows[0];
}

const ENDPOINT_STATUS: Readonly<Record<string, ReturnType<typeof sql>>> = {
  active: sql`e.is_active`,
  inactive: sql`not e.is_active`,
  all: sql`true`,
};

export async function listEndpoints(
  database: DbOrTx,
  filter: { status: string; search?: string | undefined },
  page: { sort: { field: string; direction: "asc" | "desc" }; limit: number; offset: number },
): Promise<{ rows: SqlRow[]; total: number }> {
  const where = sql`${ENDPOINT_STATUS[filter.status] ?? sql`true`}
    and ${filter.search ? sql`(e.name ilike ${filter.search} or e.url ilike ${filter.search})` : sql`true`}`;
  const order = page.sort.field === "name" ? sql`e.name` : sql`e.created_at`;
  const direction = page.sort.direction === "asc" ? sql`asc` : sql`desc`;
  const [rows, counted] = await Promise.all([
    rowsOf(
      database,
      sql`${ENDPOINT_SELECT} where ${where} order by ${order} ${direction}, e.id desc
        limit ${page.limit} offset ${page.offset}`,
    ),
    rowsOf(database, sql`select count(*)::int as total from webhook_endpoints e where ${where}`),
  ]);
  return { rows, total: Number(counted[0]?.total ?? 0) };
}

export async function insertDelivery(
  database: DbOrTx,
  row: typeof webhookDeliveries.$inferInsert,
): Promise<void> {
  await database.insert(webhookDeliveries).values(row);
}

export async function findDelivery(
  database: DbOrTx,
  endpointId: string,
  id: string,
): Promise<DeliveryRow | undefined> {
  const [row] = await database
    .select()
    .from(webhookDeliveries)
    .where(
      sql`${webhookDeliveries.id} = ${id} and ${webhookDeliveries.endpointId} = ${endpointId}`,
    );
  return row;
}

export async function listDeliveries(
  database: DbOrTx,
  endpointId: string,
  filter: { status?: string | undefined; event?: string | undefined },
  page: { direction: "asc" | "desc"; limit: number; offset: number },
): Promise<{ rows: SqlRow[]; total: number }> {
  const where = sql`d.endpoint_id = ${endpointId}::uuid
    and ${filter.status ? sql`d.status = ${filter.status}::webhook_delivery_status` : sql`true`}
    and ${filter.event ? sql`d.event = ${filter.event}` : sql`true`}`;
  const direction = page.direction === "asc" ? sql`asc` : sql`desc`;
  const [rows, counted] = await Promise.all([
    rowsOf(
      database,
      sql`select d.* from webhook_deliveries d where ${where}
        order by d.created_at ${direction}, d.id ${direction} limit ${page.limit} offset ${page.offset}`,
    ),
    rowsOf(database, sql`select count(*)::int as total from webhook_deliveries d where ${where}`),
  ]);
  return { rows, total: Number(counted[0]?.total ?? 0) };
}

/**
 * Claims due deliveries: pushes their next attempt out by the lease so a second worker skips
 * them while this one sends (each is then settled by `settleDelivery`).
 */
export async function claimDue(
  tx: Tx,
  input: { readonly limit: number; readonly leaseMs: number; readonly onlyId?: string },
): Promise<DeliveryRow[]> {
  const due = await rowsOf(
    tx,
    sql`select id from webhook_deliveries
      where status in ('pending', 'failed') and next_attempt_at <= now()
        and ${input.onlyId ? sql`id = ${input.onlyId}::uuid` : sql`true`}
      order by next_attempt_at limit ${input.limit} for update skip locked`,
  );
  if (due.length === 0) return [];
  return tx
    .update(webhookDeliveries)
    .set({
      nextAttemptAt: sql`now() + ${`${String(input.leaseMs)} milliseconds`}::interval`,
      updatedAt: new Date(),
    })
    .where(
      sql`${webhookDeliveries.id} in (${sql.join(
        due.map((row) => sql`${String(row.id)}::uuid`),
        sql`, `,
      )})`,
    )
    .returning();
}

export async function settleDelivery(
  database: DbOrTx,
  id: string,
  set: Partial<typeof webhookDeliveries.$inferInsert>,
): Promise<void> {
  await database
    .update(webhookDeliveries)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(webhookDeliveries.id, id));
}

/** The account behind a webhook, for loading its current rights. */
export async function findUser(
  database: DbOrTx,
  id: string,
): Promise<typeof users.$inferSelect | undefined> {
  const [row] = await database.select().from(users).where(eq(users.id, id));
  return row;
}
