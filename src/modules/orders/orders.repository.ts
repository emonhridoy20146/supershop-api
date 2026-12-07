import type { OrderFulfilment, OrderStatus } from "@supershop/shared";
import { and, asc, desc, eq, inArray, lte, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { codDeposits, orderEvents, orderItems, orders, terminals, users } from "../../db/schema";

export type OrderRow = typeof orders.$inferSelect;
export type OrderItemRow = typeof orderItems.$inferSelect;

export async function lockOrder(tx: Tx, id: string): Promise<OrderRow | undefined> {
  const [row] = await tx.select().from(orders).where(eq(orders.id, id)).for("update");
  return row;
}

/** ONL-14: orders to be paid online still placed after their pay-by time. */
export async function unpaidOnlineDue(database: DbOrTx, now: Date): Promise<string[]> {
  const rows = await database
    .select({ id: orders.id })
    .from(orders)
    .where(
      and(
        eq(orders.paymentMethod, "online"),
        eq(orders.status, "placed"),
        lte(orders.onlinePayBy, now),
      ),
    )
    .limit(200);
  return rows.map((row) => row.id);
}

export async function findOrder(database: DbOrTx, id: string): Promise<OrderRow | undefined> {
  const [row] = await database.select().from(orders).where(eq(orders.id, id));
  return row;
}

export function itemsOf(database: DbOrTx, orderId: string): Promise<OrderItemRow[]> {
  return database
    .select()
    .from(orderItems)
    .where(eq(orderItems.orderId, orderId))
    .orderBy(asc(orderItems.lineNo));
}

export async function updateOrder(
  tx: Tx,
  id: string,
  values: Partial<typeof orders.$inferInsert>,
): Promise<void> {
  await tx
    .update(orders)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(orders.id, id));
}

export async function updateItem(
  tx: Tx,
  id: string,
  values: Partial<typeof orderItems.$inferInsert>,
): Promise<void> {
  await tx.update(orderItems).set(values).where(eq(orderItems.id, id));
}

export async function addEvent(
  tx: Tx,
  event: {
    id: string;
    orderId: string;
    status: OrderStatus;
    note: string | null;
    actorId: string | null;
  },
): Promise<void> {
  await tx.insert(orderEvents).values({ ...event, at: new Date() });
}

export async function eventsOf(database: DbOrTx, orderId: string) {
  const result = await database.execute<{
    status: OrderStatus;
    note: string | null;
    actor_id: string | null;
    actor_name: string | null;
    at: Date;
  }>(sql`
    select e.status, e.note, e.actor_id, u.name as actor_name, e.at
    from order_events e left join users u on u.id = e.actor_id
    where e.order_id = ${orderId} order by e.at, e.id`);
  return result.rows;
}

export interface OrderListFilters {
  readonly branchIds: readonly string[] | "all";
  readonly status?: OrderStatus | "open" | undefined;
  readonly fulfilment?: OrderFulfilment | undefined;
  readonly source?: string | undefined;
  readonly assignedTo?: string | undefined;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly q?: string | undefined;
  readonly customerId?: string | undefined;
}

function where(filters: OrderListFilters): SQL | undefined {
  const conditions: (SQL | undefined)[] = [];
  if (filters.branchIds !== "all") {
    if (filters.branchIds.length === 0) return sql`false`;
    conditions.push(inArray(orders.branchId, [...filters.branchIds]));
  }
  if (filters.status === "open") {
    conditions.push(
      sql`${orders.status} in ('placed', 'confirmed', 'picking', 'packed', 'out_for_delivery')`,
    );
  } else if (filters.status) conditions.push(eq(orders.status, filters.status));
  if (filters.fulfilment) conditions.push(eq(orders.fulfilment, filters.fulfilment));
  if (filters.source) conditions.push(sql`${orders.source} = ${filters.source}`);
  if (filters.assignedTo) conditions.push(eq(orders.assignedTo, filters.assignedTo));
  if (filters.customerId) conditions.push(eq(orders.customerId, filters.customerId));
  if (filters.from) {
    conditions.push(
      sql`(${orders.placedAt} at time zone 'Asia/Dhaka')::date >= ${filters.from}::date`,
    );
  }
  if (filters.to) {
    conditions.push(
      sql`(${orders.placedAt} at time zone 'Asia/Dhaka')::date <= ${filters.to}::date`,
    );
  }
  if (filters.q) {
    const q = filters.q.trim();
    conditions.push(
      sql`(${orders.number} ilike ${`%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`} or ${orders.contactPhone} = ${q.replace(/\D/g, "")} or ${orders.contactName} ilike ${`%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`})`,
    );
  }
  return and(...conditions);
}

export async function listOrders(
  database: DbOrTx,
  filters: OrderListFilters,
  page: { limit: number; offset: number; field: "placedAt" | "slotDate"; descending: boolean },
) {
  const condition = where(filters);
  const column = page.field === "slotDate" ? orders.slotDate : orders.placedAt;
  const rows = await database
    .select({ id: orders.id })
    .from(orders)
    .where(condition)
    .orderBy(page.descending ? desc(column) : asc(column), desc(orders.id))
    .limit(page.limit)
    .offset(page.offset);
  const total = await database.$count(orders, condition);
  return { ids: rows.map((row) => row.id), total };
}

/** Cash on delivery a packed order's sale carries (its `cod` payments). */
export async function codDueOf(database: DbOrTx, order: Pick<OrderRow, "saleId" | "saleSoldAt">) {
  if (!order.saleId || !order.saleSoldAt) return 0;
  const result = await database.execute<{ due: string }>(sql`
    select coalesce(sum(amount_paisa), 0)::text as due from sale_payments
    where sale_id = ${order.saleId} and sold_at = ${order.saleSoldAt} and method = 'cod'`);
  return Number(result.rows[0]?.due ?? 0);
}

/** What returns of the sale already took off the cash on delivery. */
export async function codReducedOf(database: DbOrTx, saleId: string): Promise<number> {
  const result = await database.execute<{ reduced: string }>(sql`
    select coalesce(sum(f.amount_paisa), 0)::text as reduced from sale_return_refunds f
    join sale_returns r on r.id = f.sale_return_id
    where r.original_sale_id = ${saleId} and f.refund_to = 'cod'`);
  return Number(result.rows[0]?.reduced ?? 0);
}

/** The branch's online-orders counter (D-122), made the first time an order is packed there. */
export async function onlineTerminalOf(tx: Tx, branchId: string, newId: () => string) {
  const [existing] = await tx
    .select({ id: terminals.id })
    .from(terminals)
    .where(and(eq(terminals.branchId, branchId), eq(terminals.type, "online")));
  if (existing) return existing.id;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`online-terminal:${branchId}`}))`);
  const [again] = await tx
    .select({ id: terminals.id })
    .from(terminals)
    .where(and(eq(terminals.branchId, branchId), eq(terminals.type, "online")));
  if (again) return again.id;
  const taken = new Set(
    (
      await tx
        .select({ code: terminals.code })
        .from(terminals)
        .where(eq(terminals.branchId, branchId))
    ).map((row) => row.code),
  );
  const code = ["ONL", "OL", "ON", "WEBO", "OO"].find((candidate) => !taken.has(candidate)) ?? "OX";
  const id = newId();
  await tx.insert(terminals).values({ id, branchId, code, name: "Online orders", type: "online" });
  return id;
}

/** Orders delivered with cash taken that is not yet handed in (ONL-08). */
export async function codHeld(
  database: DbOrTx,
  filters: { branchIds: readonly string[] | "all"; assignedTo?: string | undefined },
) {
  const result = await database.execute<{
    id: string;
    number: string;
    branch_id: string;
    assigned_to: string | null;
    assigned_name: string | null;
    cod: string;
    delivered_at: Date | null;
  }>(sql`
    select o.id, o.number, o.branch_id, o.assigned_to, u.name as assigned_name,
      o.cod_collected_paisa::text as cod, o.delivered_at
    from orders o left join users u on u.id = o.assigned_to
    where o.status = 'delivered' and o.cod_collected_paisa > 0 and o.cod_settled_shift_id is null
      ${
        filters.branchIds === "all"
          ? sql``
          : filters.branchIds.length === 0
            ? sql`and false`
            : sql`and o.branch_id in (${sql.join(
                filters.branchIds.map((id) => sql`${id}::uuid`),
                sql`, `,
              )})`
      }
      ${filters.assignedTo ? sql`and o.assigned_to = ${filters.assignedTo}` : sql``}
    order by o.delivered_at`);
  return result.rows;
}

export async function saleInvoiceNo(
  database: DbOrTx,
  sale: { id: string; soldAt: Date },
): Promise<string | null> {
  const result = await database.execute<{ invoice_no: string }>(sql`
    select invoice_no from sales where id = ${sale.id} and sold_at = ${sale.soldAt}`);
  return result.rows[0]?.invoice_no ?? null;
}

/** Whether a cash-on-delivery hand-in with this id already put its cash in a drawer. */
export async function settlementRecorded(database: DbOrTx, settlementId: string): Promise<boolean> {
  const result = await database.execute<{ n: number }>(sql`
    select count(*)::int as n from cash_movements
    where ref_type = 'cod_settlement' and ref_id = ${settlementId}`);
  return (result.rows[0]?.n ?? 0) > 0;
}

/**
 * Active staff holding a role with `order.deliver` (owners hold every permission through their
 * role), with how many orders each has out for delivery now. Branch access is checked by the
 * service with the same rule as assignment.
 */
export async function deliveryCandidates(database: DbOrTx) {
  const result = await database.execute<{
    id: string;
    name: string;
    phone: string | null;
    out_for_delivery: number;
  }>(sql`
    select u.id, u.name, u.phone,
      (select count(*) from orders o where o.assigned_to = u.id
        and o.status = 'out_for_delivery')::int as out_for_delivery
    from ${users} u
    where u.type = 'staff' and u.is_active and exists (
      select 1 from user_roles ur join role_permissions rp on rp.role_id = ur.role_id
      join roles r on r.id = ur.role_id
      where ur.user_id = u.id and rp.permission = 'order.deliver' and r.is_active)
    order by u.name, u.id`);
  return result.rows;
}

/**
 * ONL-20: open orders past their expected time by more than the branch's grace, not yet
 * announced late. Locked, so two runs never announce the same order twice.
 */
export async function lateOrders(tx: Tx, now: Date) {
  const result = await tx.execute<{ id: string }>(sql`
    select o.id from orders o
    where o.status in ('placed', 'confirmed', 'picking', 'packed', 'out_for_delivery')
      and o.eta_at is not null and o.delay_notified_at is null
      and o.eta_at < ${now.toISOString()}::timestamptz
    order by o.eta_at
    limit 200
    for update skip locked`);
  return result.rows.map((row) => row.id);
}

// ONL-32: deposits

export async function findDeposit(database: DbOrTx, id: string) {
  const [row] = await database.select().from(codDeposits).where(eq(codDeposits.id, id));
  return row;
}

export async function insertDeposit(tx: Tx, row: typeof codDeposits.$inferInsert): Promise<void> {
  await tx.insert(codDeposits).values(row);
}

/** Orders out for delivery with the rider now. */
export function outWithRider(database: DbOrTx, riderId: string): Promise<OrderRow[]> {
  return database
    .select()
    .from(orders)
    .where(and(eq(orders.assignedTo, riderId), eq(orders.status, "out_for_delivery")));
}

type DepositFilters = {
  branchIds: readonly string[] | "all";
  riderId?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  withVariance?: boolean | undefined;
};

function depositWhere(filters: DepositFilters): SQL {
  const parts: SQL[] = [sql`true`];
  if (filters.branchIds !== "all") {
    parts.push(
      filters.branchIds.length === 0
        ? sql`false`
        : sql`d.branch_id in (${sql.join(
            filters.branchIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})`,
    );
  }
  if (filters.riderId) parts.push(sql`d.rider_id = ${filters.riderId}`);
  if (filters.from) parts.push(sql`d.business_date >= ${filters.from}::date`);
  if (filters.to) parts.push(sql`d.business_date <= ${filters.to}::date`);
  if (filters.withVariance === true) parts.push(sql`d.variance_paisa <> 0`);
  if (filters.withVariance === false) parts.push(sql`d.variance_paisa = 0`);
  return sql.join(parts, sql` and `);
}

export async function listDeposits(
  database: DbOrTx,
  filters: DepositFilters,
  page: { limit: number; offset: number },
) {
  const result = await database.execute<{
    id: string;
    branch_id: string;
    branch_code: string;
    branch_name: string;
    rider_id: string | null;
    rider_name: string | null;
    created_by: string;
    cashier_name: string | null;
    shift_id: string;
    business_date: string;
    order_count: number;
    expected_paisa: string;
    counted_paisa: string;
    variance_paisa: string;
    created_at: Date;
    total: number;
  }>(sql`
    select d.id, d.branch_id, b.code as branch_code, b.name as branch_name, d.rider_id,
      r.name as rider_name, d.created_by, c.name as cashier_name, d.shift_id,
      d.business_date::text, d.order_count, d.expected_paisa::text, d.counted_paisa::text,
      d.variance_paisa::text, d.created_at, count(*) over ()::int as total
    from cod_deposits d
    join branches b on b.id = d.branch_id
    left join users r on r.id = d.rider_id
    left join users c on c.id = d.created_by
    where ${depositWhere(filters)}
    order by d.created_at desc, d.id
    limit ${page.limit} offset ${page.offset}`);
  return { rows: result.rows, total: result.rows[0]?.total ?? 0 };
}

export async function depositTotals(database: DbOrTx, filters: DepositFilters) {
  const result = await database.execute<{
    rider_id: string | null;
    rider_name: string | null;
    deposits: number;
    expected_paisa: string;
    counted_paisa: string;
    variance_paisa: string;
  }>(sql`
    select d.rider_id, r.name as rider_name, count(*)::int as deposits,
      sum(d.expected_paisa)::text as expected_paisa, sum(d.counted_paisa)::text as counted_paisa,
      sum(d.variance_paisa)::text as variance_paisa
    from cod_deposits d left join users r on r.id = d.rider_id
    where ${depositWhere(filters)}
    group by d.rider_id, r.name
    order by sum(d.variance_paisa), r.name`);
  return result.rows;
}

/** ONL-33: open orders past a guideline deadline. */
export function pastGuidelineDeadline(database: DbOrTx, now: Date): Promise<OrderRow[]> {
  return database
    .select()
    .from(orders)
    .where(
      and(
        inArray(orders.status, ["placed", "confirmed", "picking", "packed", "out_for_delivery"]),
        sql`(${orders.handoverBy} < ${now.toISOString()}::timestamptz
          or ${orders.deliverBy} < ${now.toISOString()}::timestamptz)`,
      ),
    )
    .limit(1000);
}
