/**
 * Queries for supplier EDI (SRM-12, D-213): connections and the message log.
 */
import type { EdiDirection, EdiDocumentType, EdiMessageStatus } from "@supershop/shared";
import { and, asc, desc, eq, ilike, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { likePattern } from "../../lib/pagination";
import type { DbOrTx, Tx } from "../../db/client";
import { ediConnections, ediMessages, purchaseOrders, suppliers, users } from "../../db/schema";
import { rowsOf } from "../reports/report-kit";

export type ConnectionRow = typeof ediConnections.$inferSelect;
export type MessageRow = typeof ediMessages.$inferSelect;
export type NewMessage = typeof ediMessages.$inferInsert;

export async function findConnection(
  database: DbOrTx,
  id: string,
): Promise<ConnectionRow | undefined> {
  const [row] = await database.select().from(ediConnections).where(eq(ediConnections.id, id));
  return row;
}

export async function lockConnection(tx: Tx, id: string): Promise<ConnectionRow | undefined> {
  const [row] = await tx
    .select()
    .from(ediConnections)
    .where(eq(ediConnections.id, id))
    .for("update");
  return row;
}

export async function connectionOfSupplier(
  database: DbOrTx,
  supplierId: string,
): Promise<ConnectionRow | undefined> {
  const [row] = await database
    .select()
    .from(ediConnections)
    .where(eq(ediConnections.supplierId, supplierId));
  return row;
}

export async function findByLookup(
  database: DbOrTx,
  lookup: string,
): Promise<ConnectionRow | undefined> {
  const [row] = await database
    .select()
    .from(ediConnections)
    .where(eq(ediConnections.keyLookup, lookup));
  return row;
}

export async function insertConnection(
  tx: Tx,
  row: typeof ediConnections.$inferInsert,
): Promise<void> {
  await tx.insert(ediConnections).values(row);
}

export async function updateConnection(
  database: DbOrTx,
  id: string,
  set: Partial<typeof ediConnections.$inferInsert>,
): Promise<void> {
  await database
    .update(ediConnections)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(ediConnections.id, id));
}

/** The next outbound control number of a connection (serialised by the row lock). */
export async function nextControlNo(tx: Tx, id: string): Promise<number> {
  const [row] = await tx
    .update(ediConnections)
    .set({ lastControlNo: sql`${ediConnections.lastControlNo} + 1`, lastOutboundAt: new Date() })
    .where(eq(ediConnections.id, id))
    .returning({ next: ediConnections.lastControlNo });
  return row?.next ?? 1;
}

export interface ConnectionListed extends ConnectionRow {
  readonly supplierCode: string;
  readonly supplierName: string;
  readonly actingUserName: string;
  readonly actingUserActive: boolean;
  readonly createdByName: string;
}

const listedColumns = {
  connection: ediConnections,
  supplierCode: suppliers.code,
  supplierName: suppliers.name,
  actingUserName: users.name,
  actingUserActive: users.isActive,
};

async function withCreators(
  database: DbOrTx,
  rows: readonly {
    connection: ConnectionRow;
    supplierCode: string;
    supplierName: string;
    actingUserName: string;
    actingUserActive: boolean;
  }[],
): Promise<ConnectionListed[]> {
  const creatorIds = [...new Set(rows.map((row) => row.connection.createdBy))];
  const creators =
    creatorIds.length === 0
      ? []
      : await database
          .select({ id: users.id, name: users.name })
          .from(users)
          .where(inArray(users.id, creatorIds));
  const names = new Map(creators.map((creator) => [creator.id, creator.name]));
  return rows.map((row) => ({
    ...row.connection,
    supplierCode: row.supplierCode,
    supplierName: row.supplierName,
    actingUserName: row.actingUserName,
    actingUserActive: row.actingUserActive,
    createdByName: names.get(row.connection.createdBy) ?? "",
  }));
}

export async function findListed(
  database: DbOrTx,
  id: string,
): Promise<ConnectionListed | undefined> {
  const rows = await database
    .select(listedColumns)
    .from(ediConnections)
    .innerJoin(suppliers, eq(suppliers.id, ediConnections.supplierId))
    .innerJoin(users, eq(users.id, ediConnections.actingUserId))
    .where(eq(ediConnections.id, id));
  const [row] = await withCreators(database, rows);
  return row;
}

export async function listConnections(
  database: DbOrTx,
  filters: {
    readonly status: "active" | "inactive" | "all";
    readonly supplierId?: string;
    /** Supplier name or code, or the partner id. */
    readonly q?: string;
  },
  page: { readonly limit: number; readonly offset: number; readonly sort: string },
): Promise<{ rows: ConnectionListed[]; total: number }> {
  const pattern = filters.q ? likePattern(filters.q) : undefined;
  const conditions = [
    filters.status === "all" ? undefined : eq(ediConnections.isActive, filters.status === "active"),
    filters.supplierId ? eq(ediConnections.supplierId, filters.supplierId) : undefined,
    pattern
      ? or(
          ilike(suppliers.name, pattern),
          ilike(suppliers.code, pattern),
          ilike(ediConnections.partnerId, pattern),
        )
      : undefined,
  ].filter((condition): condition is SQL => condition !== undefined);
  const where = conditions.length > 0 ? and(...conditions) : undefined;
  const order =
    {
      createdAt: asc(ediConnections.createdAt),
      "-createdAt": desc(ediConnections.createdAt),
      supplier: asc(suppliers.name),
      "-supplier": desc(suppliers.name),
    }[page.sort] ?? desc(ediConnections.createdAt);
  const [rows, [count]] = await Promise.all([
    database
      .select(listedColumns)
      .from(ediConnections)
      .innerJoin(suppliers, eq(suppliers.id, ediConnections.supplierId))
      .innerJoin(users, eq(users.id, ediConnections.actingUserId))
      .where(where)
      .orderBy(order, desc(ediConnections.id))
      .limit(page.limit)
      .offset(page.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(ediConnections)
      .innerJoin(suppliers, eq(suppliers.id, ediConnections.supplierId))
      .where(where),
  ]);
  return { rows: await withCreators(database, rows), total: count?.total ?? 0 };
}

/** Outbound messages waiting, failing and given up, per connection. */
export async function backlogOf(
  database: DbOrTx,
  connectionIds: readonly string[],
): Promise<Map<string, { pending: number; failed: number; gaveUp: number }>> {
  if (connectionIds.length === 0) return new Map();
  const rows = await rowsOf(
    database,
    sql`select connection_id::text as id,
        count(*) filter (where status = 'pending')::int as pending,
        count(*) filter (where status = 'failed')::int as failed,
        count(*) filter (where status = 'gave_up')::int as gave_up
      from edi_messages
      where direction = 'out' and connection_id in (${sql.join(
        connectionIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
      group by connection_id`,
  );
  return new Map(
    rows.map((row) => [
      String(row.id),
      { pending: Number(row.pending), failed: Number(row.failed), gaveUp: Number(row.gave_up) },
    ]),
  );
}

// ---------------------------------------------------------------------------------------------
// Messages

export async function insertMessage(database: DbOrTx, row: NewMessage): Promise<void> {
  await database.insert(ediMessages).values(row);
}

export async function findMessage(database: DbOrTx, id: string): Promise<MessageRow | undefined> {
  const [row] = await database.select().from(ediMessages).where(eq(ediMessages.id, id));
  return row;
}

export async function lockMessage(tx: Tx, id: string): Promise<MessageRow | undefined> {
  const [row] = await tx.select().from(ediMessages).where(eq(ediMessages.id, id)).for("update");
  return row;
}

export async function updateMessage(
  database: DbOrTx,
  id: string,
  set: Partial<NewMessage>,
): Promise<void> {
  await database
    .update(ediMessages)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(ediMessages.id, id));
}

/** The inbound message already taken (or being taken) under this reference, if any. */
export async function findInbound(
  database: DbOrTx,
  connectionId: string,
  controlRef: string,
): Promise<MessageRow | undefined> {
  const [row] = await database
    .select()
    .from(ediMessages)
    .where(
      and(
        eq(ediMessages.connectionId, connectionId),
        eq(ediMessages.direction, "in"),
        eq(ediMessages.controlRef, controlRef),
        sql`${ediMessages.status} <> 'rejected'`,
      ),
    );
  return row;
}

/** Whether an order message already went out for this purchase order. */
export async function orderWasSent(tx: Tx, purchaseOrderId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: ediMessages.id })
    .from(ediMessages)
    .where(
      and(
        eq(ediMessages.purchaseOrderId, purchaseOrderId),
        eq(ediMessages.direction, "out"),
        eq(ediMessages.documentType, "order"),
      ),
    )
    .limit(1);
  return row !== undefined;
}

export interface MessageFilters {
  readonly connectionId?: string;
  readonly supplierId?: string;
  readonly direction?: EdiDirection;
  readonly documentType?: EdiDocumentType;
  readonly status?: EdiMessageStatus;
  readonly purchaseOrderId?: string;
  /** The interchange reference or the partner's document number. */
  readonly q?: string;
  /** "all", or the branches the caller may see (messages without a branch are always shown). */
  readonly branchIds: ReadonlySet<string> | "all";
}

function branchCondition(branchIds: ReadonlySet<string> | "all"): SQL | undefined {
  if (branchIds === "all") return undefined;
  if (branchIds.size === 0) return isNull(ediMessages.branchId);
  return sql`(${ediMessages.branchId} is null or ${inArray(ediMessages.branchId, [...branchIds])})`;
}

export async function listMessages(
  database: DbOrTx,
  filters: MessageFilters,
  page: { readonly limit: number; readonly offset: number; readonly sort: string },
): Promise<{ rows: MessageRow[]; total: number }> {
  const conditions = [
    filters.connectionId ? eq(ediMessages.connectionId, filters.connectionId) : undefined,
    filters.supplierId ? eq(ediMessages.supplierId, filters.supplierId) : undefined,
    filters.q
      ? or(
          ilike(ediMessages.controlRef, likePattern(filters.q)),
          ilike(ediMessages.partnerDocumentNo, likePattern(filters.q)),
        )
      : undefined,
    filters.direction ? eq(ediMessages.direction, filters.direction) : undefined,
    filters.documentType ? eq(ediMessages.documentType, filters.documentType) : undefined,
    filters.status ? eq(ediMessages.status, filters.status) : undefined,
    filters.purchaseOrderId ? eq(ediMessages.purchaseOrderId, filters.purchaseOrderId) : undefined,
    branchCondition(filters.branchIds),
  ].filter((condition): condition is SQL => condition !== undefined);
  const where = conditions.length > 0 ? and(...conditions) : undefined;
  const order =
    page.sort === "createdAt" ? asc(ediMessages.createdAt) : desc(ediMessages.createdAt);
  const [rows, [count]] = await Promise.all([
    database
      .select()
      .from(ediMessages)
      .where(where)
      .orderBy(order, desc(ediMessages.id))
      .limit(page.limit)
      .offset(page.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(ediMessages)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

/** The supplier's pull: outbound messages of the connection, oldest first. */
export function outbox(
  database: DbOrTx,
  connectionId: string,
  input: { readonly unacknowledgedOnly: boolean; readonly limit: number },
): Promise<MessageRow[]> {
  return database
    .select()
    .from(ediMessages)
    .where(
      and(
        eq(ediMessages.connectionId, connectionId),
        eq(ediMessages.direction, "out"),
        input.unacknowledgedOnly ? isNull(ediMessages.acknowledgedAt) : undefined,
      ),
    )
    .orderBy(asc(ediMessages.createdAt), asc(ediMessages.id))
    .limit(input.limit);
}

/** Pending outbound messages of a connection get (or lose) a send time when its mode changes. */
export async function reschedulePending(
  tx: Tx,
  connectionId: string,
  nextAttemptAt: Date | null,
): Promise<void> {
  await tx
    .update(ediMessages)
    .set({ nextAttemptAt, updatedAt: new Date() })
    .where(
      and(
        eq(ediMessages.connectionId, connectionId),
        eq(ediMessages.direction, "out"),
        inArray(ediMessages.status, ["pending", "failed"]),
      ),
    );
}

/** Due outbound messages, claimed with a lease so two job runs never send one twice. */
export async function claimDue(
  tx: Tx,
  input: { readonly limit: number; readonly leaseMs: number; readonly onlyId?: string },
): Promise<MessageRow[]> {
  const due = await rowsOf(
    tx,
    sql`select id from edi_messages
      where direction = 'out' and status in ('pending', 'failed')
        and next_attempt_at is not null and next_attempt_at <= now()
        and ${input.onlyId ? sql`id = ${input.onlyId}::uuid` : sql`true`}
      order by next_attempt_at limit ${input.limit} for update skip locked`,
  );
  if (due.length === 0) return [];
  return tx
    .update(ediMessages)
    .set({
      nextAttemptAt: sql`now() + ${`${String(input.leaseMs)} milliseconds`}::interval`,
      updatedAt: new Date(),
    })
    .where(
      inArray(
        ediMessages.id,
        due.map((row) => String(row.id)),
      ),
    )
    .returning();
}

/** Primary (else any) active barcode of each variant: the GTIN sent on lines. */
export async function gtinsOf(
  database: DbOrTx,
  variantIds: readonly string[],
): Promise<Map<string, string>> {
  if (variantIds.length === 0) return new Map();
  const rows = await rowsOf(
    database,
    sql`select distinct on (variant_id) variant_id::text as variant_id, code
      from barcodes
      where is_active and pack_id is null and variant_id in (${sql.join(
        variantIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
      order by variant_id, is_primary desc, created_at`,
  );
  return new Map(rows.map((row) => [String(row.variant_id), String(row.code)]));
}

/** A purchase order of this supplier by its printed number (drafts are not orders yet). */
export async function orderByNumber(database: DbOrTx, supplierId: string, number: string) {
  const [row] = await database
    .select()
    .from(purchaseOrders)
    .where(
      and(
        eq(purchaseOrders.supplierId, supplierId),
        eq(purchaseOrders.number, number),
        sql`${purchaseOrders.status} <> 'draft'`,
      ),
    );
  return row;
}

/** The posted receipts of an order, and whether each already has a live invoice. */
export async function postedReceiptsOf(
  database: DbOrTx,
  orderId: string,
): Promise<{ id: string; number: string | null; invoiced: boolean }[]> {
  const rows = await rowsOf(
    database,
    sql`select r.id::text, r.number,
        exists (select 1 from supplier_invoices i
          where i.goods_receipt_id = r.id and i.status <> 'withdrawn') as invoiced
      from goods_receipts r
      where r.purchase_order_id = ${orderId}::uuid and r.status = 'posted'
      order by r.posted_at`,
  );
  return rows.map((row) => ({
    id: String(row.id),
    number: row.number === null ? null : String(row.number),
    invoiced: row.invoiced === true,
  }));
}
