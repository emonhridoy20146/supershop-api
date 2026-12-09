/** Tickets, their messages and linked actions (SVC-01…03, 07; task 7.15, D-182). */
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { ticketActions, ticketMessages, tickets } from "../../db/schema";
import { inBranches, rowsOf, type SqlRow } from "../reports/report-kit";
import { phoneCondition } from "../customers/customers.repository";
import { openPhoneIn } from "../customers/sealed";

export type TicketRow = typeof tickets.$inferSelect;
type Branches = readonly string[] | "all";

const VARIANT_LABEL = sql`p.name || case when v.name = 'Standard' then '' else ' — ' || v.name end`;

/** Every column a ticket DTO needs, with the names of what it points at. */
const TICKET_SELECT = sql`
  select t.*, b.name as branch_name, c.name as customer_name, c.phone_enc as customer_phone_enc,
    au.name as assigned_name, cu.name as created_name,
    (select s.invoice_no from sales s where s.id = t.sale_id limit 1) as sale_number,
    o.number as order_number, v.sku as variant_sku, ${VARIANT_LABEL} as variant_name,
    sr.serial_no as serial_no
  from tickets t
    join branches b on b.id = t.branch_id
    left join customers c on c.id = t.customer_id
    left join users au on au.id = t.assigned_to
    left join users cu on cu.id = t.created_by
    left join orders o on o.id = t.order_id
    left join variants v on v.id = t.variant_id
    left join products p on p.id = v.product_id
    left join serials sr on sr.id = t.serial_id`;

export async function insertTicket(tx: Tx, row: typeof tickets.$inferInsert): Promise<void> {
  await tx.insert(tickets).values(row);
}

export async function findTicket(database: DbOrTx, id: string): Promise<SqlRow | undefined> {
  const [row] = await rowsOf(database, sql`${TICKET_SELECT} where t.id = ${id}::uuid`);
  return row && openPhoneIn(row, "customer_phone_enc", "customer_phone");
}

export async function lockTicket(tx: Tx, id: string): Promise<TicketRow | undefined> {
  const [row] = await tx.select().from(tickets).where(eq(tickets.id, id)).for("update");
  return row;
}

export async function updateTicket(
  tx: Tx,
  id: string,
  set: Partial<typeof tickets.$inferInsert>,
): Promise<void> {
  await tx
    .update(tickets)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(tickets.id, id));
}

export interface TicketFilter {
  readonly branchIds: Branches;
  readonly status?: string | undefined;
  readonly priority?: string | undefined;
  readonly category?: string | undefined;
  readonly channel?: string | undefined;
  readonly assignedTo?: string | undefined;
  readonly customerId?: string | undefined;
  readonly queue?: "mine" | "unassigned" | "overdue" | "open" | undefined;
  readonly statutory?: "any" | "due" | "breached" | undefined;
  readonly actorId: string;
  readonly search?: string | undefined;
  /** The text typed, for the customer's sealed number (CUS-12). */
  readonly searchText?: string | undefined;
}

function ticketWhere(filter: TicketFilter, byPhone: SQL | null): SQL {
  const optional = (value: string | undefined, column: SQL, cast: SQL) =>
    value === undefined ? sql`true` : sql`${column} = ${value}::${cast}`;
  const live = sql`t.status not in ('resolved', 'closed')`;
  const queues: Record<NonNullable<TicketFilter["queue"]>, SQL> = {
    mine: sql`t.assigned_to = ${filter.actorId}::uuid and ${live}`,
    unassigned: sql`t.assigned_to is null and ${live}`,
    overdue: sql`${live} and (t.resolution_due_at < now() and t.sla_paused_at is null
      or (t.first_responded_at is null and t.first_response_due_at < now()))`,
    open: live,
  };
  const statutory: Record<NonNullable<TicketFilter["statutory"]>, SQL> = {
    any: sql`t.statutory_due_at is not null`,
    due: sql`t.statutory_due_at is not null and t.first_responded_at is null and ${live}`,
    breached: sql`t.statutory_due_at is not null and (t.first_responded_at > t.statutory_due_at
      or (t.first_responded_at is null and t.statutory_due_at < now()))`,
  };
  return sql`${inBranches(sql`t.branch_id`, filter.branchIds)}
    and ${optional(filter.status, sql`t.status`, sql`ticket_status`)}
    and ${optional(filter.priority, sql`t.priority`, sql`ticket_priority`)}
    and ${optional(filter.category, sql`t.category`, sql`ticket_category`)}
    and ${optional(filter.channel, sql`t.channel`, sql`ticket_channel`)}
    and ${optional(filter.assignedTo, sql`t.assigned_to`, sql`uuid`)}
    and ${optional(filter.customerId, sql`t.customer_id`, sql`uuid`)}
    and ${filter.queue ? queues[filter.queue] : sql`true`}
    and ${filter.statutory ? statutory[filter.statutory] : sql`true`}
    and ${
      filter.search
        ? sql`(t.number ilike ${filter.search} or t.subject ilike ${filter.search}
            or c.name ilike ${filter.search}${byPhone ? sql` or ${byPhone}` : sql``}
            or t.contact_phone ilike ${filter.search})`
        : sql`true`
    }`;
}

const PRIORITY_RANK = sql`array_position(array['urgent','high','normal','low']::ticket_priority[], t.priority)`;
const TICKET_SORT: Record<string, SQL> = {
  createdAt: sql`t.created_at`,
  resolutionDueAt: sql`t.resolution_due_at`,
  priority: PRIORITY_RANK,
  number: sql`t.number`,
};

export async function listTickets(
  database: DbOrTx,
  filter: TicketFilter,
  page: { sort: { field: string; direction: "asc" | "desc" }; limit: number; offset: number },
): Promise<{ rows: SqlRow[]; total: number }> {
  const byPhone = filter.searchText
    ? await phoneCondition(database, filter.searchText, { hash: sql`c.phone_hash`, id: sql`c.id` })
    : null;
  const where = ticketWhere(filter, byPhone);
  const order = TICKET_SORT[page.sort.field] ?? sql`t.created_at`;
  const direction = page.sort.direction === "asc" ? sql`asc` : sql`desc`;
  const [rows, counted] = await Promise.all([
    rowsOf(
      database,
      sql`${TICKET_SELECT} where ${where} order by ${order} ${direction}, t.id desc
        limit ${page.limit} offset ${page.offset}`,
    ),
    rowsOf(
      database,
      sql`select count(*)::int as total from tickets t left join customers c on c.id = t.customer_id
        where ${where}`,
    ),
  ]);
  return {
    rows: rows.map((row) => openPhoneIn(row, "customer_phone_enc", "customer_phone")),
    total: Number(counted[0]?.total ?? 0),
  };
}

export async function insertMessage(
  tx: Tx,
  row: typeof ticketMessages.$inferInsert,
): Promise<void> {
  await tx.insert(ticketMessages).values(row);
}

export async function messageExists(database: DbOrTx, id: string): Promise<boolean> {
  const [row] = await database
    .select({ id: ticketMessages.id })
    .from(ticketMessages)
    .where(eq(ticketMessages.id, id));
  return row !== undefined;
}

export async function messagesOf(database: DbOrTx, ticketId: string): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`select m.id::text, m.kind::text, m.body, m.file_ids, m.created_at,
      m.author_id::text, u.name as author_name
    from ticket_messages m left join users u on u.id = m.author_id
    where m.ticket_id = ${ticketId}::uuid order by m.created_at, m.id`,
  );
}

export async function insertAction(tx: Tx, row: typeof ticketActions.$inferInsert): Promise<void> {
  await tx.insert(ticketActions).values(row);
}

export async function actionExists(database: DbOrTx, id: string): Promise<boolean> {
  const [row] = await database
    .select({ id: ticketActions.id })
    .from(ticketActions)
    .where(eq(ticketActions.id, id));
  return row !== undefined;
}

export async function walletCreditedOn(database: DbOrTx, ticketId: string): Promise<number> {
  const rows = await rowsOf(
    database,
    sql`select coalesce(sum(amount_paisa), 0)::text as total from ticket_actions
      where ticket_id = ${ticketId}::uuid and type = 'wallet_credit'`,
  );
  return Number(rows[0]?.total ?? 0);
}

/** Linked actions with the number of the document each points at. */
export async function actionsOf(database: DbOrTx, ticketId: string): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`select a.id::text, a.type::text, a.ref_type::text, a.ref_id::text, a.amount_paisa::text,
      a.note, a.created_at, a.created_by::text, u.name as created_name,
      case a.ref_type
        when 'sale_return' then (select r.number from sale_returns r where r.id = a.ref_id)
        when 'sale' then (select s.invoice_no from sales s where s.id = a.ref_id limit 1)
        when 'online_order' then (select o.number from orders o where o.id = a.ref_id)
        when 'supplier_claim' then (select sc.number from supplier_claims sc where sc.id = a.ref_id)
        else null end as ref_number
    from ticket_actions a join users u on u.id = a.created_by
    where a.ticket_id = ${ticketId}::uuid order by a.created_at, a.id`,
  );
}

/**
 * The document a linked action points at, with its customer and branch (null when missing).
 * `payment_refunds` carry the order or sale they refund.
 */
export async function actionTarget(
  database: DbOrTx,
  refType: string,
  refId: string,
): Promise<{ customerId: string | null; branchId: string | null } | null> {
  const queries: Record<string, SQL> = {
    sale_return: sql`select customer_id::text, branch_id::text from sale_returns where id = ${refId}::uuid`,
    sale: sql`select customer_id::text, branch_id::text from sales where id = ${refId}::uuid limit 1`,
    online_order: sql`select customer_id::text, branch_id::text from orders where id = ${refId}::uuid`,
    supplier_claim: sql`select null::text as customer_id, branch_id::text from supplier_claims
      where id = ${refId}::uuid`,
    payment_refund: sql`select coalesce(o.customer_id, s.customer_id)::text as customer_id,
        pr.branch_id::text
      from payment_refunds pr join payment_intents pi on pi.id = pr.intent_id
        left join orders o on o.id = pi.order_id
        left join sales s on s.id = pi.sale_id
      where pr.id = ${refId}::uuid limit 1`,
  };
  const query = queries[refType];
  if (!query) return null;
  const rows = await rowsOf(database, query);
  const row = rows[0];
  if (!row) return null;
  return {
    customerId: row.customer_id === null ? null : String(row.customer_id),
    branchId: row.branch_id === null ? null : String(row.branch_id),
  };
}

export async function warrantyJobsOf(database: DbOrTx, ticketId: string): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`select id::text, number, status::text from warranty_services
      where ticket_id = ${ticketId}::uuid order by created_at`,
  );
}

/** What a ticket may point at (SVC-07): the sale, order and serial, with their customer. */
export async function saleBrief(database: DbOrTx, saleId: string): Promise<SqlRow | undefined> {
  const rows = await rowsOf(
    database,
    sql`select id::text, branch_id::text, customer_id::text from sales where id = ${saleId}::uuid limit 1`,
  );
  return rows[0];
}

export async function orderBrief(database: DbOrTx, orderId: string): Promise<SqlRow | undefined> {
  const rows = await rowsOf(
    database,
    sql`select id::text, branch_id::text, customer_id::text from orders where id = ${orderId}::uuid`,
  );
  return rows[0];
}

export async function serialByNo(
  database: DbOrTx,
  variantId: string,
  serialNo: string,
): Promise<SqlRow | undefined> {
  const rows = await rowsOf(
    database,
    sql`select id::text from serials where variant_id = ${variantId}::uuid
      and lower(serial_no) = lower(${serialNo})`,
  );
  return rows[0];
}

export async function customerExists(database: DbOrTx, customerId: string): Promise<boolean> {
  const rows = await rowsOf(database, sql`select 1 from customers where id = ${customerId}::uuid`);
  return rows.length > 0;
}

export async function variantExists(database: DbOrTx, variantId: string): Promise<boolean> {
  const rows = await rowsOf(database, sql`select 1 from variants where id = ${variantId}::uuid`);
  return rows.length > 0;
}

/** An active staff account a ticket may be given to. */
export async function isActiveUser(database: DbOrTx, userId: string): Promise<boolean> {
  const rows = await rowsOf(
    database,
    sql`select 1 from users where id = ${userId}::uuid and is_active`,
  );
  return rows.length > 0;
}

/** Live tickets whose first-reply or resolution timer ran out and was not yet reported. */
export async function newlyBreached(database: DbOrTx, now: Date): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`select t.id::text, t.number, t.branch_id::text, t.assigned_to::text, t.subject,
      (t.first_responded_at is null and t.first_response_due_at < ${now}
        and t.first_response_breached_at is null) as first_response,
      (t.sla_paused_at is null and t.resolution_due_at < ${now}
        and t.resolution_breached_at is null) as resolution
    from tickets t
    where t.status not in ('resolved', 'closed')
      and ((t.first_responded_at is null and t.first_response_due_at < ${now}
          and t.first_response_breached_at is null)
        or (t.sla_paused_at is null and t.resolution_due_at < ${now}
          and t.resolution_breached_at is null))
    order by t.resolution_due_at`,
  );
}

export async function markBreached(
  database: DbOrTx,
  id: string,
  which: { firstResponse: boolean; resolution: boolean },
  now: Date,
): Promise<void> {
  await database
    .update(tickets)
    .set({
      ...(which.firstResponse ? { firstResponseBreachedAt: now } : {}),
      ...(which.resolution ? { resolutionBreachedAt: now } : {}),
    })
    .where(and(eq(tickets.id, id)));
}

/**
 * SVC-06: live online complaints still unanswered whose warning time (`warnBy`: deadline within)
 * or deadline has come and that were not yet told about it.
 */
export async function statutoryDue(database: DbOrTx, now: Date, warnBy: Date): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`select t.id::text, t.number, t.branch_id::text, t.assigned_to::text, t.subject,
      t.statutory_due_at, (t.statutory_due_at < ${now}) as breached
    from tickets t
    where t.statutory_due_at is not null and t.first_responded_at is null
      and t.status not in ('resolved', 'closed')
      and ((t.statutory_due_at < ${now} and t.statutory_breached_at is null)
        or (t.statutory_due_at >= ${now} and t.statutory_due_at < ${warnBy}
          and t.statutory_warned_at is null))
    order by t.statutory_due_at`,
  );
}

export async function markStatutory(
  database: DbOrTx,
  id: string,
  breached: boolean,
  now: Date,
): Promise<void> {
  await database
    .update(tickets)
    .set(breached ? { statutoryBreachedAt: now } : { statutoryWarnedAt: now })
    .where(eq(tickets.id, id));
}

/**
 * SVC-06 report: online complaints received in the period (Dhaka dates), by branch, with a
 * grand-total row (`branch_id` null).
 */
export async function statutoryCounts(
  database: DbOrTx,
  scope: { branchIds: Branches; from: string; to: string },
  now: Date,
): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`select t.branch_id::text, max(b.name) as branch_name,
      count(*)::int as received,
      count(*) filter (where t.first_responded_at <= t.statutory_due_at)::int as answered_in_time,
      count(*) filter (where t.first_responded_at > t.statutory_due_at)::int as answered_late,
      count(*) filter (where t.first_responded_at is null and t.statutory_due_at >= ${now})::int
        as waiting,
      count(*) filter (where t.first_responded_at is null and t.statutory_due_at < ${now})::int
        as overdue,
      percentile_cont(0.5) within group (order by extract(epoch from
        (t.first_responded_at - t.created_at)) * 1000) as median_response_ms
    from tickets t join branches b on b.id = t.branch_id
    where t.statutory_due_at is not null
      and ${inBranches(sql`t.branch_id`, scope.branchIds)}
      and (t.created_at at time zone 'Asia/Dhaka')::date
        between ${scope.from}::date and ${scope.to}::date
    group by grouping sets ((t.branch_id), ())
    order by max(b.name) nulls first`,
  );
}

/** Where a customer's own ticket goes: their home branch, else the first active branch. */
export async function defaultBranchOf(
  database: DbOrTx,
  customerId: string,
): Promise<string | null> {
  const rows = await rowsOf(
    database,
    sql`select coalesce(c.home_branch_id,
        (select b.id from branches b where b.is_active order by b.code limit 1))::text as branch_id
      from customers c where c.id = ${customerId}::uuid`,
  );
  const branchId = rows[0]?.branch_id;
  return branchId === null || branchId === undefined ? null : String(branchId);
}
