/** Warranty service jobs for serialised units (SVC-04; task 7.15, D-182). */
import { eq, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { warrantyServiceEvents, warrantyServices } from "../../db/schema";
import { inBranches, rowsOf, type SqlRow } from "../reports/report-kit";

export type WarrantyServiceRow = typeof warrantyServices.$inferSelect;
type Branches = readonly string[] | "all";

const VARIANT_LABEL = sql`p.name || case when v.name = 'Standard' then '' else ' — ' || v.name end`;

/** A unit by serial number, with what it was sold on and who bought it. */
export async function unitFacts(
  database: DbOrTx,
  input: { readonly serialNo?: string; readonly serialId?: string; readonly variantId?: string },
): Promise<SqlRow[]> {
  const match: SQL = input.serialId
    ? sql`sr.id = ${input.serialId}::uuid`
    : sql`lower(sr.serial_no) = lower(${input.serialNo ?? ""})
        and ${input.variantId ? sql`sr.variant_id = ${input.variantId}::uuid` : sql`true`}`;
  return rowsOf(
    database,
    sql`select sr.id::text, sr.serial_no, sr.status::text, sr.branch_id::text,
      sr.sold_on::text, sr.warranty_until::text, sr.variant_id::text, v.sku,
      ${VARIANT_LABEL} as variant_name, s.id::text as sale_id, s.invoice_no as sale_number,
      c.id::text as customer_id, c.name as customer_name,
      g.supplier_id::text as supplier_id,
      (select w.id::text from warranty_services w where w.serial_id = sr.id
        and w.status <> 'returned_to_customer' limit 1) as open_job_id,
      (select w.number from warranty_services w where w.serial_id = sr.id
        and w.status <> 'returned_to_customer' limit 1) as open_job_number
    from serials sr
      join variants v on v.id = sr.variant_id
      join products p on p.id = v.product_id
      left join sale_items si on si.id = sr.sale_item_id and si.sold_at = sr.sale_sold_at
      left join sales s on s.id = si.sale_id and s.sold_at = si.sold_at
      left join customers c on c.id = s.customer_id
      left join goods_receipt_items gi on gi.id = sr.goods_receipt_item_id
      left join goods_receipts g on g.id = gi.goods_receipt_id
    where ${match}
    order by sr.created_at desc`,
  );
}

export async function insertJob(tx: Tx, row: typeof warrantyServices.$inferInsert): Promise<void> {
  await tx.insert(warrantyServices).values(row);
}

export async function lockJob(tx: Tx, id: string): Promise<WarrantyServiceRow | undefined> {
  const [row] = await tx
    .select()
    .from(warrantyServices)
    .where(eq(warrantyServices.id, id))
    .for("update");
  return row;
}

export async function updateJob(
  tx: Tx,
  id: string,
  set: Partial<typeof warrantyServices.$inferInsert>,
): Promise<void> {
  await tx
    .update(warrantyServices)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(warrantyServices.id, id));
}

export async function insertEvent(
  tx: Tx,
  row: typeof warrantyServiceEvents.$inferInsert,
): Promise<void> {
  await tx.insert(warrantyServiceEvents).values(row);
}

const JOB_SELECT = sql`
  select w.*, b.name as branch_name, t.number as ticket_number, sr.serial_no, v.sku,
    ${VARIANT_LABEL} as variant_name, c.name as customer_name, su.name as supplier_name
  from warranty_services w
    join branches b on b.id = w.branch_id
    join serials sr on sr.id = w.serial_id
    join variants v on v.id = w.variant_id
    join products p on p.id = v.product_id
    left join tickets t on t.id = w.ticket_id
    left join customers c on c.id = w.customer_id
    left join suppliers su on su.id = w.supplier_id`;

export async function findJob(database: DbOrTx, id: string): Promise<SqlRow | undefined> {
  const rows = await rowsOf(database, sql`${JOB_SELECT} where w.id = ${id}::uuid`);
  return rows[0];
}

export async function eventsOf(database: DbOrTx, id: string): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`select e.status::text, e.note, e.at, e.created_by::text, u.name as created_name
    from warranty_service_events e join users u on u.id = e.created_by
    where e.warranty_service_id = ${id}::uuid order by e.at, e.id`,
  );
}

export interface JobFilter {
  readonly branchIds: Branches;
  readonly status?: string | undefined;
  readonly customerId?: string | undefined;
  readonly supplierId?: string | undefined;
  readonly ticketId?: string | undefined;
  readonly search?: string | undefined;
}

export async function listJobs(
  database: DbOrTx,
  filter: JobFilter,
  page: { sort: { field: string; direction: "asc" | "desc" }; limit: number; offset: number },
): Promise<{ rows: SqlRow[]; total: number }> {
  const optional = (value: string | undefined, column: SQL) =>
    value === undefined ? sql`true` : sql`${column} = ${value}::uuid`;
  const statusOf = (value: string): SQL =>
    value === "active"
      ? sql`w.status <> 'returned_to_customer'`
      : sql`w.status = ${value}::warranty_service_status`;
  const status = filter.status === undefined ? sql`true` : statusOf(filter.status);
  const where = sql`${inBranches(sql`w.branch_id`, filter.branchIds)} and ${status}
    and ${optional(filter.customerId, sql`w.customer_id`)}
    and ${optional(filter.supplierId, sql`w.supplier_id`)}
    and ${optional(filter.ticketId, sql`w.ticket_id`)}
    and ${
      filter.search
        ? sql`(w.number ilike ${filter.search} or sr.serial_no ilike ${filter.search}
            or c.name ilike ${filter.search})`
        : sql`true`
    }`;
  const order = page.sort.field === "number" ? sql`w.number` : sql`w.created_at`;
  const direction = page.sort.direction === "asc" ? sql`asc` : sql`desc`;
  const [rows, counted] = await Promise.all([
    rowsOf(
      database,
      sql`${JOB_SELECT} where ${where} order by ${order} ${direction}, w.id desc
        limit ${page.limit} offset ${page.offset}`,
    ),
    rowsOf(
      database,
      sql`select count(*)::int as total from warranty_services w
        join serials sr on sr.id = w.serial_id left join customers c on c.id = w.customer_id
        where ${where}`,
    ),
  ]);
  return { rows, total: Number(counted[0]?.total ?? 0) };
}

export async function ticketBrief(database: DbOrTx, id: string): Promise<SqlRow | undefined> {
  const rows = await rowsOf(
    database,
    sql`select id::text, branch_id::text, customer_id::text from tickets where id = ${id}::uuid`,
  );
  return rows[0];
}

export async function supplierExists(database: DbOrTx, id: string): Promise<boolean> {
  const rows = await rowsOf(database, sql`select 1 from suppliers where id = ${id}::uuid`);
  return rows.length > 0;
}

export async function serialTaken(
  database: DbOrTx,
  variantId: string,
  serialNo: string,
): Promise<boolean> {
  const rows = await rowsOf(
    database,
    sql`select 1 from serials where variant_id = ${variantId}::uuid
      and lower(serial_no) = lower(${serialNo})`,
  );
  return rows.length > 0;
}
