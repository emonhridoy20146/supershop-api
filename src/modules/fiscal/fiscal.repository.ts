/** Queries for fiscal devices and receipts (INT-09, VAT-18, D-187). */
import { eq, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { fiscalDevices, fiscalReceipts } from "../../db/schema";
import { inBranches, rowsOf, type SqlRow } from "../reports/report-kit";

const idList = (ids: readonly string[]): SQL =>
  sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );

const DEVICE_SELECT = sql`select d.id::text, d.branch_id::text, b.name as branch_name,
    d.terminal_id::text, t.code as terminal_code, d.mode::text, d.name, d.serial_no,
    d.nbr_registration_no, d.key_enc is not null as has_key, d.certificate_pem, d.key_rotated_at,
    d.status::text, d.last_seen_at, d.last_error, d.created_at,
    (select count(*)::int from fiscal_receipts r where r.device_id = d.id and r.status = 'queued') as queued,
    (select count(*)::int from fiscal_receipts r where r.device_id = d.id and r.status = 'signed') as signed,
    (select count(*)::int from fiscal_receipts r where r.device_id = d.id and r.status = 'failed') as failed
  from fiscal_devices d
  join branches b on b.id = d.branch_id
  left join terminals t on t.id = d.terminal_id`;

export async function deviceById(database: DbOrTx, id: string): Promise<SqlRow | undefined> {
  return (await rowsOf(database, sql`${DEVICE_SELECT} where d.id = ${id}::uuid`))[0];
}

/** The device row with its sealed key, locked for a change. */
export async function lockDevice(tx: Tx, id: string): Promise<SqlRow | undefined> {
  return (
    await rowsOf(
      tx,
      sql`select id::text, branch_id::text, mode::text, status::text, key_enc
        from fiscal_devices where id = ${id}::uuid for update`,
    )
  )[0];
}

const DEVICE_SORT: Readonly<Record<string, SQL>> = {
  name: sql`d.name`,
  createdAt: sql`d.created_at`,
  lastSeenAt: sql`d.last_seen_at`,
};

export async function listDevices(
  database: DbOrTx,
  filter: {
    branchIds: readonly string[] | "all";
    mode?: string | undefined;
    status?: string | undefined;
    search?: string | undefined;
  },
  page: { sort: { field: string; direction: "asc" | "desc" }; limit: number; offset: number },
): Promise<{ rows: SqlRow[]; total: number }> {
  const where = sql`${inBranches(sql`d.branch_id`, filter.branchIds)}
    and ${filter.mode ? sql`d.mode = ${filter.mode}::fiscal_device_mode` : sql`true`}
    and ${filter.status ? sql`d.status = ${filter.status}::fiscal_device_status` : sql`true`}
    and ${filter.search ? sql`(d.name ilike ${filter.search} or d.serial_no ilike ${filter.search})` : sql`true`}`;
  const order = DEVICE_SORT[page.sort.field] ?? sql`d.name`;
  const direction = page.sort.direction === "asc" ? sql`asc` : sql`desc`;
  const [rows, counted] = await Promise.all([
    rowsOf(
      database,
      sql`${DEVICE_SELECT} where ${where} order by ${order} ${direction} nulls last, d.id
        limit ${page.limit} offset ${page.offset}`,
    ),
    rowsOf(database, sql`select count(*)::int as total from fiscal_devices d where ${where}`),
  ]);
  return { rows, total: Number(counted[0]?.total ?? 0) };
}

/** An active device already serves this counter (or the whole branch when terminal is null). */
export async function placeTaken(
  database: DbOrTx,
  branchId: string,
  terminalId: string | null,
): Promise<boolean> {
  const rows = await rowsOf(
    database,
    sql`select 1 from fiscal_devices where branch_id = ${branchId}::uuid and status = 'active'
      and ${terminalId ? sql`terminal_id = ${terminalId}::uuid` : sql`terminal_id is null`} limit 1`,
  );
  return rows.length > 0;
}

export async function serialTaken(database: DbOrTx, mode: string, serialNo: string) {
  const rows = await rowsOf(
    database,
    sql`select 1 from fiscal_devices where mode = ${mode}::fiscal_device_mode and serial_no = ${serialNo} limit 1`,
  );
  return rows.length > 0;
}

export async function terminalOf(database: DbOrTx, id: string): Promise<SqlRow | undefined> {
  return (
    await rowsOf(
      database,
      sql`select id::text, branch_id::text from terminals where id = ${id}::uuid`,
    )
  )[0];
}

export async function insertDevice(tx: Tx, row: typeof fiscalDevices.$inferInsert) {
  await tx.insert(fiscalDevices).values(row);
}

export async function updateDevice(
  database: DbOrTx,
  id: string,
  patch: Partial<typeof fiscalDevices.$inferInsert>,
) {
  await database.update(fiscalDevices).set(patch).where(eq(fiscalDevices.id, id));
}

/** The device that signs at this counter: its own SDC, else the branch's device. */
export async function deviceFor(
  database: DbOrTx,
  branchId: string,
  terminalId: string | null,
): Promise<SqlRow | undefined> {
  return (
    await rowsOf(
      database,
      sql`select id::text, mode::text, key_enc, serial_no from fiscal_devices
        where branch_id = ${branchId}::uuid and status = 'active'
          and (terminal_id is null ${terminalId ? sql`or terminal_id = ${terminalId}::uuid` : sql``})
        order by terminal_id is null limit 1`,
    )
  )[0];
}

/** Seller identity printed in the fiscal document. */
export async function sellerOf(database: DbOrTx, branchId: string): Promise<SqlRow | undefined> {
  return (
    await rowsOf(
      database,
      sql`select (select coalesce(legal_name, name) from business limit 1) as name,
          coalesce(b.bin, (select bin from business limit 1)) as bin, b.code
        from branches b where b.id = ${branchId}::uuid`,
    )
  )[0];
}

/** SKU, name and VAT rate of sale lines (for a return's document). */
export async function saleLinesOf(
  database: DbOrTx,
  saleItemIds: readonly string[],
): Promise<Map<string, SqlRow>> {
  if (saleItemIds.length === 0) return new Map();
  const rows = await rowsOf(
    database,
    sql`select si.id::text, v.sku,
        p.name || case when v.name = 'Standard' then '' else ' — ' || v.name end as name,
        si.vat_rate_bp
      from sale_items si join variants v on v.id = si.variant_id join products p on p.id = v.product_id
      where si.id in (${idList(saleItemIds)})`,
  );
  return new Map(rows.map((row) => [String(row.id), row]));
}

/** A sale's lines as a fiscal document needs them (for a void). */
export async function saleDocumentLines(
  database: DbOrTx,
  saleId: string,
  soldAt: Date,
): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`select v.sku, p.name || case when v.name = 'Standard' then '' else ' — ' || v.name end as name,
        si.qty_milli, si.net_paisa, si.vat_rate_bp, si.vat_paisa
      from sale_items si join variants v on v.id = si.variant_id join products p on p.id = v.product_id
      where si.sale_id = ${saleId}::uuid and si.sold_at = ${soldAt.toISOString()}::timestamptz
      order by si.line_no`,
  );
}

export async function insertReceipt(tx: Tx, row: typeof fiscalReceipts.$inferInsert) {
  await tx.insert(fiscalReceipts).values(row);
}

export async function updateReceipt(
  database: DbOrTx,
  id: string,
  patch: Partial<typeof fiscalReceipts.$inferInsert>,
) {
  await database
    .update(fiscalReceipts)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(fiscalReceipts.id, id));
}

const RECEIPT_SELECT = sql`select r.id::text, r.branch_id::text, r.device_id::text, d.name as device_name,
    d.mode::text as device_mode, r.doc_type::text, r.doc_id::text, r.doc_no, r.doc_at, r.status::text,
    r.attempts, r.next_attempt_at, r.payload, r.payload_hash, r.approval_code, r.device_ref,
    r.signed_payload, r.signed_at, r.last_error, r.created_at
  from fiscal_receipts r join fiscal_devices d on d.id = r.device_id`;

export async function receiptById(database: DbOrTx, id: string): Promise<SqlRow | undefined> {
  return (await rowsOf(database, sql`${RECEIPT_SELECT} where r.id = ${id}::uuid`))[0];
}

export async function lockReceipt(tx: Tx, id: string): Promise<SqlRow | undefined> {
  return (await rowsOf(tx, sql`${RECEIPT_SELECT} where r.id = ${id}::uuid for update of r`))[0];
}

const RECEIPT_SORT: Readonly<Record<string, SQL>> = {
  createdAt: sql`r.created_at`,
  signedAt: sql`r.signed_at`,
};

export async function listReceipts(
  database: DbOrTx,
  filter: {
    branchIds: readonly string[] | "all";
    deviceId?: string | undefined;
    status?: string | undefined;
    docType?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
    search?: string | undefined;
  },
  page: { sort: { field: string; direction: "asc" | "desc" }; limit: number; offset: number },
): Promise<{ rows: SqlRow[]; total: number }> {
  const where = sql`${inBranches(sql`r.branch_id`, filter.branchIds)}
    and ${filter.deviceId ? sql`r.device_id = ${filter.deviceId}::uuid` : sql`true`}
    and ${filter.status ? sql`r.status = ${filter.status}::fiscal_receipt_status` : sql`true`}
    and ${filter.docType ? sql`r.doc_type = ${filter.docType}::fiscal_doc_type` : sql`true`}
    and ${filter.from ? sql`(r.payload->>'businessDate') >= ${filter.from}` : sql`true`}
    and ${filter.to ? sql`(r.payload->>'businessDate') <= ${filter.to}` : sql`true`}
    and ${filter.search ? sql`(r.doc_no ilike ${filter.search} or r.approval_code ilike ${filter.search})` : sql`true`}`;
  const order = RECEIPT_SORT[page.sort.field] ?? sql`r.created_at`;
  const direction = page.sort.direction === "asc" ? sql`asc` : sql`desc`;
  const [rows, counted] = await Promise.all([
    rowsOf(
      database,
      sql`${RECEIPT_SELECT} where ${where} order by ${order} ${direction} nulls last, r.id
        limit ${page.limit} offset ${page.offset}`,
    ),
    rowsOf(database, sql`select count(*)::int as total from fiscal_receipts r where ${where}`),
  ]);
  return { rows, total: Number(counted[0]?.total ?? 0) };
}

/** Queued receipts of a device, oldest first (the bridge's work list). */
export async function queueOf(database: DbOrTx, deviceId: string, limit: number) {
  return rowsOf(
    database,
    sql`select id::text, payload, payload_hash, attempts from fiscal_receipts
      where device_id = ${deviceId}::uuid and status = 'queued' order by created_at, id limit ${limit}`,
  );
}

/** Server-signed receipts that are due, claimed so two workers never sign the same one. */
export async function claimDueServerSigned(tx: Tx, now: Date, limit: number): Promise<SqlRow[]> {
  return rowsOf(
    tx,
    sql`select r.id::text from fiscal_receipts r join fiscal_devices d on d.id = r.device_id
      where r.status = 'queued' and d.mode in ('pki', 'simulator') and d.status = 'active'
        and (r.next_attempt_at is null or r.next_attempt_at <= ${now.toISOString()}::timestamptz)
      order by r.created_at limit ${limit} for update of r skip locked`,
  );
}

/** The fiscal stamp of each document. */
export async function stampsOf(
  database: DbOrTx,
  docType: string,
  docIds: readonly string[],
): Promise<Map<string, SqlRow>> {
  if (docIds.length === 0) return new Map();
  const rows = await rowsOf(
    database,
    sql`select doc_id::text, status::text, approval_code, device_ref, signed_at from fiscal_receipts
      where doc_type = ${docType}::fiscal_doc_type and doc_id in (${idList(docIds)})`,
  );
  return new Map(rows.map((row) => [String(row.doc_id), row]));
}

/** Copies the signature to the sale (VAT-06 fields); a voided sale keeps its fields as they were. */
export async function stampSale(
  tx: Tx,
  saleId: string,
  soldAt: Date,
  values: { deviceId: string; ref: string; signedAt: Date },
) {
  await tx.execute(
    sql`update sales set fiscal_device_id = ${values.deviceId}, fiscal_ref = ${values.ref},
      fiscal_signed_at = ${values.signedAt.toISOString()}::timestamptz
      where id = ${saleId}::uuid and sold_at = ${soldAt.toISOString()}::timestamptz
        and status = 'completed'`,
  );
}

export async function summaryOf(database: DbOrTx, branchId: string) {
  const [counts, devices] = await Promise.all([
    rowsOf(
      database,
      sql`select status::text, count(*)::int as count, min(created_at) as oldest
        from fiscal_receipts where branch_id = ${branchId}::uuid group by status`,
    ),
    rowsOf(
      database,
      sql`select count(*)::int as count from fiscal_devices
        where branch_id = ${branchId}::uuid and status = 'active'`,
    ),
  ]);
  return { counts, devices: Number(devices[0]?.count ?? 0) };
}

/** Branches with receipts queued since before `since`, with how many and the oldest. */
export async function backlog(database: DbOrTx): Promise<SqlRow[]> {
  return rowsOf(
    database,
    sql`select branch_id::text, count(*)::int as count, min(created_at) as oldest
      from fiscal_receipts where status = 'queued' group by branch_id`,
  );
}
