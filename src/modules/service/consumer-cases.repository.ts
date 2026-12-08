/**
 * Consumer-rights cases (SVC-07; task 7.E18, D-219): queries only. The case row holds the current
 * state; `consumer_case_events` is the append-only history.
 */
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { consumerCaseEvents, consumerCases } from "../../db/schema";
import { inBranches, rowsOf, type SqlRow } from "../reports/report-kit";

export type ConsumerCaseRow = typeof consumerCases.$inferSelect;
type Branches = readonly string[] | "all";

export async function insertCase(tx: Tx, row: typeof consumerCases.$inferInsert): Promise<void> {
  await tx.insert(consumerCases).values(row);
}

export async function insertEvent(
  tx: Tx,
  row: typeof consumerCaseEvents.$inferInsert,
): Promise<void> {
  await tx.insert(consumerCaseEvents).values(row);
}

export async function findCaseRow(
  database: DbOrTx,
  id: string,
): Promise<ConsumerCaseRow | undefined> {
  const [row] = await database.select().from(consumerCases).where(eq(consumerCases.id, id));
  return row;
}

export async function lockCase(tx: Tx, id: string): Promise<ConsumerCaseRow | undefined> {
  const [row] = await tx.select().from(consumerCases).where(eq(consumerCases.id, id)).for("update");
  return row;
}

export async function updateCase(
  tx: Tx,
  id: string,
  set: Partial<typeof consumerCases.$inferInsert>,
): Promise<void> {
  await tx
    .update(consumerCases)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(consumerCases.id, id));
}

/** Reminder bookkeeping: leaves `updated_at` alone so nobody's edit turns stale. */
export async function markReminded(
  tx: Tx,
  id: string,
  set: { replyRemindedOn?: string; hearingRemindedOn?: string },
): Promise<void> {
  await tx.update(consumerCases).set(set).where(eq(consumerCases.id, id));
}

export async function caseByReference(
  database: DbOrTx,
  authority: ConsumerCaseRow["authority"],
  referenceNo: string,
): Promise<string | null> {
  const [row] = await database
    .select({ id: consumerCases.id })
    .from(consumerCases)
    .where(and(eq(consumerCases.authority, authority), eq(consumerCases.referenceNo, referenceNo)));
  return row?.id ?? null;
}

export async function eventCaseId(database: DbOrTx, eventId: string): Promise<string | null> {
  const [row] = await database
    .select({ caseId: consumerCaseEvents.caseId })
    .from(consumerCaseEvents)
    .where(eq(consumerCaseEvents.id, eventId));
  return row?.caseId ?? null;
}

const CASE_SELECT = sql`
  select k.*, b.name as branch_name, cu.name as customer_name, t.number as ticket_number,
    s.number as sale_number, au.name as assigned_name
  from consumer_cases k
  join branches b on b.id = k.branch_id
  left join customers cu on cu.id = k.customer_id
  left join tickets t on t.id = k.ticket_id
  left join lateral (select x.invoice_no as number from sales x where x.id = k.sale_id limit 1) s on true
  left join users au on au.id = k.assigned_to`;

export async function findCase(database: DbOrTx, id: string): Promise<SqlRow | undefined> {
  const rows = await rowsOf(database, sql`${CASE_SELECT} where k.id = ${id}::uuid`);
  return rows[0];
}

export async function eventsOf(database: DbOrTx, caseId: string): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`select e.*, u.name as created_name from consumer_case_events e
      join users u on u.id = e.created_by
      where e.case_id = ${caseId}::uuid order by e.occurred_on, e.created_at`,
  );
}

const CASE_SORT: Record<string, SQL> = {
  receivedOn: sql`k.received_on`,
  respondBy: sql`k.respond_by`,
  nextHearingOn: sql`k.next_hearing_on`,
};

export async function listCases(
  database: DbOrTx,
  filter: {
    readonly branchIds: Branches;
    readonly authority?: string | undefined;
    readonly status?: string | undefined;
    readonly open?: "true" | "false" | undefined;
    readonly search?: string | undefined;
  },
  page: { sort: { field: string; direction: "asc" | "desc" }; limit: number; offset: number },
): Promise<{ rows: SqlRow[]; total: number }> {
  const openStates = sql`k.status in ('received', 'responded', 'hearing')`;
  const openFilter: Record<"true" | "false" | "any", SQL> = {
    true: openStates,
    false: sql`not (${openStates})`,
    any: sql`true`,
  };
  const openKey = filter.open ?? "any";
  const where = sql`${inBranches(sql`k.branch_id`, filter.branchIds)}
    and ${filter.authority === undefined ? sql`true` : sql`k.authority = ${filter.authority}::consumer_case_authority`}
    and ${filter.status === undefined ? sql`true` : sql`k.status = ${filter.status}::consumer_case_status`}
    and ${openFilter[openKey]}
    and ${
      filter.search
        ? sql`(k.reference_no ilike ${filter.search} or k.complainant_name ilike ${filter.search}
            or k.complainant_phone ilike ${filter.search})`
        : sql`true`
    }`;
  const order = CASE_SORT[page.sort.field] ?? sql`k.received_on`;
  const direction = page.sort.direction === "asc" ? sql`asc` : sql`desc`;
  const [rows, counted] = await Promise.all([
    rowsOf(
      database,
      sql`${CASE_SELECT} where ${where} order by ${order} ${direction} nulls last, k.id desc
        limit ${page.limit} offset ${page.offset}`,
    ),
    rowsOf(database, sql`select count(*)::int as total from consumer_cases k where ${where}`),
  ]);
  return { rows, total: Number(counted[0]?.total ?? 0) };
}

export async function saleBrief(database: DbOrTx, saleId: string): Promise<SqlRow | undefined> {
  const rows = await rowsOf(
    database,
    sql`select id::text, branch_id::text, customer_id::text from sales where id = ${saleId}::uuid limit 1`,
  );
  return rows[0];
}

export async function ticketBrief(database: DbOrTx, ticketId: string): Promise<SqlRow | undefined> {
  const rows = await rowsOf(
    database,
    sql`select id::text, branch_id::text, customer_id::text from tickets where id = ${ticketId}::uuid`,
  );
  return rows[0];
}

export async function expenseBranch(database: DbOrTx, expenseId: string): Promise<string | null> {
  const rows = await rowsOf(
    database,
    sql`select branch_id::text from expenses where id = ${expenseId}::uuid`,
  );
  return rows[0] ? String(rows[0].branch_id) : null;
}

export async function customerExists(database: DbOrTx, customerId: string): Promise<boolean> {
  const rows = await rowsOf(database, sql`select 1 from customers where id = ${customerId}::uuid`);
  return rows.length > 0;
}

export async function isActiveUser(database: DbOrTx, userId: string): Promise<boolean> {
  const rows = await rowsOf(
    database,
    sql`select 1 from users where id = ${userId}::uuid and is_active`,
  );
  return rows.length > 0;
}

/**
 * Job `service-deadlines`: open cases still unanswered whose reply date is within `soon` and
 * that were not reminded today, and cases with a hearing within `soon` not yet reminded of it.
 */
export async function dueReminders(database: DbOrTx, today: string, soon: string) {
  const [replies, hearings] = await Promise.all([
    rowsOf(
      database,
      sql`select k.id::text, k.branch_id::text, k.assigned_to::text, k.reference_no,
          k.respond_by::text, k.authority
        from consumer_cases k
        where k.status = 'received' and k.respond_by is not null
          and k.respond_by <= ${soon}::date
          and (k.reply_reminded_on is null or k.reply_reminded_on < ${today}::date)`,
    ),
    rowsOf(
      database,
      sql`select k.id::text, k.branch_id::text, k.assigned_to::text, k.reference_no,
          k.next_hearing_on::text, k.authority
        from consumer_cases k
        where k.status = 'hearing' and k.next_hearing_on is not null
          and k.next_hearing_on between ${today}::date and ${soon}::date
          and k.hearing_reminded_on is distinct from k.next_hearing_on`,
    ),
  ]);
  return { replies, hearings };
}
