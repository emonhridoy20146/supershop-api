/**
 * Queries of the desktop sync module (task 9.1, docs/08, D-252): terminals and their device
 * keys, registration codes, the idempotency inbox and review flags.
 */
import { and, asc, desc, eq, gt, gte, inArray, isNull, lte, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbOrTx, Tx } from "../../db/client";
import {
  branches,
  syncFlags,
  syncInbox,
  terminalRegistrationCodes,
  terminals,
  users,
} from "../../db/schema";

export type TerminalRow = typeof terminals.$inferSelect;
export type InboxRow = typeof syncInbox.$inferSelect;
export type FlagRow = typeof syncFlags.$inferSelect;

const terminalView = {
  terminal: terminals,
  branchCode: branches.code,
  branchName: branches.name,
  branchActive: branches.isActive,
};

export async function findTerminal(database: DbOrTx, id: string) {
  const [row] = await database
    .select(terminalView)
    .from(terminals)
    .innerJoin(branches, eq(branches.id, terminals.branchId))
    .where(eq(terminals.id, id))
    .limit(1);
  return row;
}

export async function findTerminalByKeyHash(database: DbOrTx, keyHash: string) {
  const [row] = await database
    .select(terminalView)
    .from(terminals)
    .innerJoin(branches, eq(branches.id, terminals.branchId))
    .where(eq(terminals.deviceKeyHash, keyHash))
    .limit(1);
  return row;
}

export async function lockTerminal(tx: Tx, id: string): Promise<TerminalRow | undefined> {
  const [row] = await tx.select().from(terminals).where(eq(terminals.id, id)).for("update");
  return row;
}

export async function updateTerminal(
  database: DbOrTx,
  id: string,
  values: Partial<typeof terminals.$inferInsert>,
): Promise<void> {
  await database.update(terminals).set(values).where(eq(terminals.id, id));
}

// Registration codes --------------------------------------------------------------------------

export async function voidOpenCodes(tx: Tx, terminalId: string, now: Date): Promise<void> {
  await tx
    .update(terminalRegistrationCodes)
    .set({ voidedAt: now })
    .where(
      and(
        eq(terminalRegistrationCodes.terminalId, terminalId),
        isNull(terminalRegistrationCodes.usedAt),
        isNull(terminalRegistrationCodes.voidedAt),
      ),
    );
}

export async function insertCode(
  tx: Tx,
  row: typeof terminalRegistrationCodes.$inferInsert,
): Promise<void> {
  await tx.insert(terminalRegistrationCodes).values(row);
}

export async function lockCodeByHash(tx: Tx, codeHash: string) {
  const [row] = await tx
    .select()
    .from(terminalRegistrationCodes)
    .where(eq(terminalRegistrationCodes.codeHash, codeHash))
    .for("update");
  return row;
}

export async function markCodeUsed(tx: Tx, id: string, now: Date): Promise<void> {
  await tx
    .update(terminalRegistrationCodes)
    .set({ usedAt: now })
    .where(eq(terminalRegistrationCodes.id, id));
}

/** Unused, unexpired codes per terminal (only their expiry; the code itself is never kept). */
export async function pendingCodes(database: DbOrTx, terminalIds: readonly string[], now: Date) {
  if (terminalIds.length === 0) return new Map<string, Date>();
  const rows = await database
    .select({
      terminalId: terminalRegistrationCodes.terminalId,
      expiresAt: sql<Date>`max(${terminalRegistrationCodes.expiresAt})`.mapWith(
        (value: string | Date) => new Date(value),
      ),
    })
    .from(terminalRegistrationCodes)
    .where(
      and(
        inArray(terminalRegistrationCodes.terminalId, [...terminalIds]),
        isNull(terminalRegistrationCodes.usedAt),
        isNull(terminalRegistrationCodes.voidedAt),
        gt(terminalRegistrationCodes.expiresAt, now),
      ),
    )
    .groupBy(terminalRegistrationCodes.terminalId);
  return new Map(rows.map((row) => [row.terminalId, row.expiresAt]));
}

// Inbox ---------------------------------------------------------------------------------------

export async function findInbox(database: DbOrTx, documentId: string) {
  const [row] = await database
    .select()
    .from(syncInbox)
    .where(eq(syncInbox.documentId, documentId))
    .limit(1);
  return row;
}

export async function insertInbox(
  database: DbOrTx,
  row: typeof syncInbox.$inferInsert,
): Promise<boolean> {
  const inserted = await database
    .insert(syncInbox)
    .values(row)
    .onConflictDoNothing({ target: syncInbox.documentId })
    .returning({ id: syncInbox.documentId });
  return inserted.length > 0;
}

/** The customer a customer made offline was matched to (docs/08 §6), when it was. */
export async function customerMappings(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await database
    .select({ id: syncInbox.documentId, result: syncInbox.result })
    .from(syncInbox)
    .where(
      and(
        inArray(syncInbox.documentId, [...ids]),
        eq(syncInbox.documentType, "customer"),
        eq(syncInbox.status, "accepted"),
      ),
    );
  const map = new Map<string, string>();
  for (const row of rows) {
    const mapped = row.result.customerId;
    if (typeof mapped === "string" && mapped !== row.id) map.set(row.id, mapped);
  }
  return map;
}

export async function openFlagCounts(
  database: DbOrTx,
  terminalIds: readonly string[],
): Promise<Map<string, number>> {
  if (terminalIds.length === 0) return new Map();
  const rows = await database
    .select({ terminalId: syncFlags.terminalId, n: sql<number>`count(*)::int` })
    .from(syncFlags)
    .where(and(inArray(syncFlags.terminalId, [...terminalIds]), eq(syncFlags.status, "open")))
    .groupBy(syncFlags.terminalId);
  return new Map(rows.map((row) => [row.terminalId, row.n]));
}

// Flags ---------------------------------------------------------------------------------------

export async function insertFlags(
  database: DbOrTx,
  rows: readonly (typeof syncFlags.$inferInsert)[],
): Promise<void> {
  if (rows.length === 0) return;
  await database
    .insert(syncFlags)
    .values([...rows])
    .onConflictDoNothing({ target: [syncFlags.documentId, syncFlags.kind] });
}

const resolver = alias(users, "resolver");
const cashier = alias(users, "cashier");

const flagView = {
  flag: syncFlags,
  branchCode: branches.code,
  branchName: branches.name,
  terminalCode: terminals.code,
  terminalName: terminals.name,
  cashierName: cashier.name,
  resolverName: resolver.name,
};

export type FlagView = {
  flag: FlagRow;
  branchCode: string;
  branchName: string;
  terminalCode: string;
  terminalName: string;
  cashierName: string | null;
  resolverName: string | null;
};

function flagQuery(database: DbOrTx) {
  return database
    .select(flagView)
    .from(syncFlags)
    .innerJoin(branches, eq(branches.id, syncFlags.branchId))
    .innerJoin(terminals, eq(terminals.id, syncFlags.terminalId))
    .leftJoin(cashier, eq(cashier.id, syncFlags.cashierId))
    .leftJoin(resolver, eq(resolver.id, syncFlags.resolvedBy));
}

export interface FlagFilters {
  readonly scope: ReadonlySet<string> | "all";
  readonly status: "open" | "resolved" | "all";
  readonly kind?: FlagRow["kind"] | undefined;
  readonly branchId?: string | undefined;
  readonly terminalId?: string | undefined;
  readonly docType?: FlagRow["documentType"] | undefined;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
}

function flagWhere(filters: FlagFilters): SQL | undefined {
  const parts: (SQL | undefined)[] = [];
  if (filters.scope !== "all") {
    parts.push(
      filters.scope.size === 0 ? sql`false` : inArray(syncFlags.branchId, [...filters.scope]),
    );
  }
  if (filters.status !== "all") parts.push(eq(syncFlags.status, filters.status));
  if (filters.kind) parts.push(eq(syncFlags.kind, filters.kind));
  if (filters.branchId) parts.push(eq(syncFlags.branchId, filters.branchId));
  if (filters.terminalId) parts.push(eq(syncFlags.terminalId, filters.terminalId));
  if (filters.docType) parts.push(eq(syncFlags.documentType, filters.docType));
  if (filters.from)
    parts.push(gte(syncFlags.createdAt, new Date(`${filters.from}T00:00:00+06:00`)));
  if (filters.to)
    parts.push(lte(syncFlags.createdAt, new Date(`${filters.to}T23:59:59.999+06:00`)));
  return and(...parts);
}

export async function listFlags(
  database: DbOrTx,
  filters: FlagFilters,
  page: { page: number; pageSize: number; direction: "asc" | "desc" },
): Promise<{ rows: FlagView[]; total: number }> {
  const where = flagWhere(filters);
  const rows = await flagQuery(database)
    .where(where)
    .orderBy(
      page.direction === "asc" ? asc(syncFlags.createdAt) : desc(syncFlags.createdAt),
      asc(syncFlags.id),
    )
    .limit(page.pageSize)
    .offset((page.page - 1) * page.pageSize);
  const [count] = await database
    .select({ n: sql<number>`count(*)::int` })
    .from(syncFlags)
    .where(where);
  return { rows, total: count?.n ?? 0 };
}

export async function findFlag(database: DbOrTx, id: string): Promise<FlagView | undefined> {
  const [row] = await flagQuery(database).where(eq(syncFlags.id, id)).limit(1);
  return row;
}

export async function flagsOfDocument(database: DbOrTx, documentId: string): Promise<FlagRow[]> {
  return database.select().from(syncFlags).where(eq(syncFlags.documentId, documentId));
}

export async function lockFlag(tx: Tx, id: string): Promise<FlagRow | undefined> {
  const [row] = await tx.select().from(syncFlags).where(eq(syncFlags.id, id)).for("update");
  return row;
}

export async function resolveFlag(
  tx: Tx,
  id: string,
  values: { resolvedAt: Date; resolvedBy: string; resolution: string },
): Promise<void> {
  await tx
    .update(syncFlags)
    .set({ status: "resolved", ...values })
    .where(and(eq(syncFlags.id, id), eq(syncFlags.status, "open")));
}

/** Open flags still on a document (a sale's review clears when the last one is resolved). */
export async function openFlagsOfDocument(tx: Tx, documentId: string): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(syncFlags)
    .where(and(eq(syncFlags.documentId, documentId), eq(syncFlags.status, "open")));
  return row?.n ?? 0;
}

// Terminals for the back office ---------------------------------------------------------------

export async function desktopTerminals(
  database: DbOrTx,
  filters: { scope: ReadonlySet<string> | "all"; branchId?: string | undefined },
) {
  const parts: (SQL | undefined)[] = [eq(terminals.type, "desktop")];
  if (filters.scope !== "all") {
    parts.push(
      filters.scope.size === 0 ? sql`false` : inArray(terminals.branchId, [...filters.scope]),
    );
  }
  if (filters.branchId) parts.push(eq(terminals.branchId, filters.branchId));
  return database
    .select(terminalView)
    .from(terminals)
    .innerJoin(branches, eq(branches.id, terminals.branchId))
    .where(and(...parts))
    .orderBy(asc(branches.code), asc(terminals.code));
}
