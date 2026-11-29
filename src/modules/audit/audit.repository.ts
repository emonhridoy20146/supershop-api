import { businessDateEnd, businessDateStart } from "@supershop/shared";
import { and, asc, desc, eq, gt, gte, ilike, inArray, lt, lte, or, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { auditChainHead, auditLog, branches, users } from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";

export type AuditRow = typeof auditLog.$inferSelect;

/** Locks the single chain-head row until the transaction ends (D-029). */
export async function lockChainHead(tx: Tx) {
  const [head] = await tx
    .select()
    .from(auditChainHead)
    .where(eq(auditChainHead.id, 1))
    .for("update");
  if (!head) throw new Error("audit_chain_head row is missing (see migrations/0001)");
  return head;
}

export async function readChainHead(database: DbOrTx) {
  const [head] = await database.select().from(auditChainHead).where(eq(auditChainHead.id, 1));
  if (!head) throw new Error("audit_chain_head row is missing (see migrations/0001)");
  return head;
}

export async function insertEntry(tx: Tx, row: typeof auditLog.$inferInsert): Promise<void> {
  await tx.insert(auditLog).values(row);
}

export async function advanceChainHead(tx: Tx, seq: number, hash: string, at: Date): Promise<void> {
  await tx
    .update(auditChainHead)
    .set({ lastSeq: seq, lastHash: hash, updatedAt: at })
    .where(eq(auditChainHead.id, 1));
}

export interface AuditFilters {
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly actorId?: string | undefined;
  readonly branchId?: string | undefined;
  readonly entityType?: string | undefined;
  readonly entityId?: string | undefined;
  readonly action?: string | undefined;
  readonly q?: string | undefined;
  /** Branches the viewer may see; `all` includes rows without a branch. */
  readonly scope: ReadonlySet<string> | "all";
}

function conditionsFor(filters: AuditFilters): SQL | undefined {
  const conditions: (SQL | undefined)[] = [];
  if (filters.from) conditions.push(gte(auditLog.at, businessDateStart(filters.from)));
  if (filters.to) conditions.push(lt(auditLog.at, businessDateEnd(filters.to)));
  if (filters.actorId) conditions.push(eq(auditLog.actorId, filters.actorId));
  if (filters.branchId) conditions.push(eq(auditLog.branchId, filters.branchId));
  if (filters.entityType) conditions.push(eq(auditLog.entityType, filters.entityType));
  if (filters.entityId) conditions.push(eq(auditLog.entityId, filters.entityId));
  if (filters.action) conditions.push(eq(auditLog.action, filters.action));
  if (filters.q) {
    conditions.push(
      or(
        eq(auditLog.requestId, filters.q),
        ilike(auditLog.reason, likePattern(filters.q)),
        ilike(auditLog.action, likePattern(filters.q)),
      ),
    );
  }
  if (filters.scope !== "all") conditions.push(inArray(auditLog.branchId, [...filters.scope]));
  return and(...conditions);
}

const listColumns = {
  id: auditLog.id,
  seq: auditLog.seq,
  at: auditLog.at,
  actorId: auditLog.actorId,
  actorName: users.name,
  actorRole: auditLog.actorRole,
  branchId: auditLog.branchId,
  branchCode: branches.code,
  branchName: branches.name,
  terminalId: auditLog.terminalId,
  ip: auditLog.ip,
  action: auditLog.action,
  entityType: auditLog.entityType,
  entityId: auditLog.entityId,
  reason: auditLog.reason,
  requestId: auditLog.requestId,
};

export async function listEntries(
  database: DbOrTx,
  filters: AuditFilters,
  page: { page: number; pageSize: number; direction: "asc" | "desc" },
) {
  if (filters.scope !== "all" && filters.scope.size === 0) return { rows: [], total: 0 };
  const where = conditionsFor(filters);
  const order =
    page.direction === "asc"
      ? [asc(auditLog.at), asc(auditLog.seq)]
      : [desc(auditLog.at), desc(auditLog.seq)];
  const { limit, offset } = pageWindow(page);
  const [rows, total] = await Promise.all([
    database
      .select(listColumns)
      .from(auditLog)
      .leftJoin(users, eq(users.id, auditLog.actorId))
      .leftJoin(branches, eq(branches.id, auditLog.branchId))
      .where(where)
      .orderBy(...order)
      .limit(limit)
      .offset(offset),
    database.$count(auditLog, where),
  ]);
  return { rows, total };
}

export async function findEntry(database: DbOrTx, id: string) {
  const [row] = await database
    .select({
      ...listColumns,
      userAgent: auditLog.userAgent,
      before: auditLog.before,
      after: auditLog.after,
      prevHash: auditLog.prevHash,
      hash: auditLog.hash,
    })
    .from(auditLog)
    .leftJoin(users, eq(users.id, auditLog.actorId))
    .leftJoin(branches, eq(branches.id, auditLog.branchId))
    .where(eq(auditLog.id, id))
    .limit(1);
  return row;
}

/** Rows in chain order, for verification. */
export function chainBatch(
  database: DbOrTx,
  afterSeq: number,
  limit: number,
  upToSeq: number,
): Promise<AuditRow[]> {
  return database
    .select()
    .from(auditLog)
    .where(and(gt(auditLog.seq, afterSeq), lte(auditLog.seq, upToSeq)))
    .orderBy(asc(auditLog.seq))
    .limit(limit);
}
