import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { customers, dataRequests } from "../../db/schema";
import { PERSONAL_DATA_FIELDS } from "./data-map";
import { unseal } from "../../lib/secret-box";

export type DataRequestRow = typeof dataRequests.$inferSelect;

export async function findRequest(
  database: DbOrTx,
  id: string,
): Promise<DataRequestRow | undefined> {
  const [row] = await database.select().from(dataRequests).where(eq(dataRequests.id, id));
  return row;
}

export async function lockRequest(
  database: DbOrTx,
  id: string,
): Promise<DataRequestRow | undefined> {
  const [row] = await database
    .select()
    .from(dataRequests)
    .where(eq(dataRequests.id, id))
    .for("update");
  return row;
}

export async function insertRequest(
  database: DbOrTx,
  row: typeof dataRequests.$inferInsert,
): Promise<void> {
  await database.insert(dataRequests).values(row);
}

export async function updateRequest(
  database: DbOrTx,
  id: string,
  set: Partial<typeof dataRequests.$inferInsert>,
): Promise<void> {
  await database
    .update(dataRequests)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(dataRequests.id, id));
}

export interface RequestFilters {
  readonly status: string;
  readonly type?: string | undefined;
  readonly customerId?: string | undefined;
}

function statusWhere(status: string): SQL {
  if (status === "open") return inArray(dataRequests.status, ["received", "verified"]);
  return sql`${dataRequests.status} = ${status}`;
}

export async function listRequests(
  database: DbOrTx,
  filters: RequestFilters,
  page: {
    readonly limit: number;
    readonly offset: number;
    readonly sort: { readonly field: "receivedAt" | "dueAt"; readonly direction: "asc" | "desc" };
  },
): Promise<{ rows: DataRequestRow[]; total: number }> {
  const where = and(
    statusWhere(filters.status),
    filters.type ? sql`${dataRequests.type} = ${filters.type}` : undefined,
    filters.customerId ? eq(dataRequests.customerId, filters.customerId) : undefined,
  );
  const column = page.sort.field === "receivedAt" ? dataRequests.receivedAt : dataRequests.dueAt;
  const order = page.sort.direction === "asc" ? asc(column) : desc(column);
  const [rows, total] = await Promise.all([
    database
      .select()
      .from(dataRequests)
      .where(where)
      .orderBy(order, asc(dataRequests.id))
      .limit(page.limit)
      .offset(page.offset),
    database.$count(dataRequests, where),
  ]);
  return { rows, total };
}

export async function requestsOfCustomer(
  database: DbOrTx,
  customerId: string,
): Promise<DataRequestRow[]> {
  return database
    .select()
    .from(dataRequests)
    .where(eq(dataRequests.customerId, customerId))
    .orderBy(desc(dataRequests.receivedAt));
}

export interface CustomerHead {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly homeBranchId: string | null;
}

export async function customerHeads(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, CustomerHead>> {
  if (ids.length === 0) return new Map();
  const rows = await database
    .select({
      id: customers.id,
      code: customers.code,
      name: customers.name,
      homeBranchId: customers.homeBranchId,
    })
    .from(customers)
    .where(inArray(customers.id, [...new Set(ids)]));
  return new Map(rows.map((row) => [row.id, row]));
}

/** Every mapped personal column of the customer, as label → text rows (CUS-09 export). */
export async function personalValues(
  database: DbOrTx,
  customerId: string,
): Promise<{ table: string; label: string; value: string }[]> {
  // Search indexes cannot be read back, so they are not the customer's data to hand over.
  const fields = PERSONAL_DATA_FIELDS.filter(
    (field) => field.customerKey !== null && !field.searchIndex,
  );
  const parts = fields.map(
    (field, index) => sql`select ${index}::int as field, ${field.table}::text as table_name,
      ${field.label}::text as label, ${sql.identifier(field.column)}::text as value
      from ${sql.identifier(field.table)}
      where ${sql.identifier(field.customerKey ?? "customer_id")} = ${customerId}::uuid
        and ${sql.identifier(field.column)} is not null`,
  );
  const result = await database.execute<{
    field: number;
    table_name: string;
    label: string;
    value: string;
  }>(sql.join(parts, sql` union all `));
  // CUS-12 (D-244): sealed columns are opened for the customer's own copy.
  return result.rows.map((row) => {
    const purpose = fields[row.field]?.sealedWith;
    return {
      table: row.table_name,
      label: row.label,
      value: purpose ? unseal(purpose, row.value) : row.value,
    };
  });
}

/** The customer's purchases (invoice, date, branch, total paisa) for the export. */
export async function purchasesOf(
  database: DbOrTx,
  customerId: string,
): Promise<{ invoiceNo: string; businessDate: string; branch: string; totalPaisa: number }[]> {
  const result = await database.execute<{
    invoice_no: string;
    business_date: string;
    branch: string;
    total_paisa: number;
  }>(sql`select s.invoice_no, s.business_date::text, b.name as branch, s.total_paisa
    from sales s join branches b on b.id = s.branch_id
    where s.customer_id = ${customerId}::uuid
    order by s.business_date desc, s.invoice_no desc`);
  return result.rows.map((row) => ({
    invoiceNo: row.invoice_no,
    businessDate: row.business_date,
    branch: row.branch,
    totalPaisa: Number(row.total_paisa),
  }));
}

/** The customer's consent history for the export. */
export async function consentsOf(
  database: DbOrTx,
  customerId: string,
): Promise<{ purpose: string; channel: string; action: string; source: string; at: string }[]> {
  const result = await database.execute<{
    purpose: string;
    channel: string | null;
    action: string;
    source: string;
    recorded_at: string;
  }>(sql`select purpose::text, channel::text, action::text, source::text, recorded_at::text
    from customer_consents where customer_id = ${customerId}::uuid order by recorded_at, id`);
  return result.rows.map((row) => ({
    purpose: row.purpose,
    channel: row.channel ?? "every channel",
    action: row.action,
    source: row.source,
    at: row.recorded_at,
  }));
}

/** Current register activities about customers: who receives their data (CUS-09 recipients). */
export async function customerRecipients(
  database: DbOrTx,
): Promise<{ activity: string; recipients: string; abroad: string }[]> {
  const result = await database.execute<{
    name: string;
    recipients: string[];
    transfers_abroad: string | null;
  }>(sql`select p.name, p.recipients, p.transfers_abroad from processing_activities p
    where 'customer' = any(p.subjects) and p.retired_reason is null
      and p.version = (select max(v.version) from processing_activities v where v.activity_id = p.activity_id)
    order by p.name`);
  return result.rows.map((row) => ({
    activity: row.name,
    recipients: row.recipients.join(", ") || "Nobody outside the shop",
    abroad: row.transfers_abroad ?? "No",
  }));
}

/** Customers with no sale, order or payment since `before`, not erased and not merged (CUS-10). */
export async function inactiveCustomers(
  database: DbOrTx,
  before: Date,
  limit: number,
): Promise<string[]> {
  const result = await database.execute<{ id: string }>(sql`select c.id from customers c
    where c.anonymised_at is null and c.merged_into_id is null and c.created_at < ${before}
      and not exists (select 1 from sales s where s.customer_id = c.id and s.created_at >= ${before})
      and not exists (select 1 from orders o where o.customer_id = c.id and o.created_at >= ${before})
      and not exists (select 1 from customer_ledger l where l.customer_id = c.id and l.created_at >= ${before})
    order by c.created_at limit ${limit}`);
  return result.rows.map((row) => row.id);
}

/**
 * The branch whose series numbers a request with no acting branch: the customer's home branch,
 * else where they last ordered or bought, else the oldest active branch.
 */
export async function numberingBranchOf(
  database: DbOrTx,
  customerId: string,
): Promise<string | null> {
  const result = await database.execute<{ id: string | null }>(sql`select coalesce(
      (select home_branch_id from customers where id = ${customerId}::uuid),
      (select branch_id from orders where customer_id = ${customerId}::uuid order by created_at desc limit 1),
      (select branch_id from sales where customer_id = ${customerId}::uuid order by created_at desc limit 1),
      (select id from branches where is_active order by created_at, id limit 1)) as id`);
  return result.rows[0]?.id ?? null;
}
