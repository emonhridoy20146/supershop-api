import type {
  AuditAction,
  AuditChainProblem,
  AuditEntityType,
  AuditEntryDetailDto,
  AuditEntryDto,
  AuditVerificationDto,
} from "@supershop/shared";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { notFound } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext, RequestContext } from "../../lib/request-context";
import { auditHash, auditSnapshot, GENESIS_HASH, type AuditHashFields } from "./audit-hash";
import * as auditRepository from "./audit.repository";
import { enqueue as enqueueWebhooks } from "../platform/webhook-outbox";
import { enqueueEdi } from "../edi/edi-outbox";

export interface AuditEntry {
  readonly action: AuditAction;
  readonly entityType: AuditEntityType;
  readonly entityId: string | null;
  readonly before?: unknown;
  readonly after?: unknown;
  readonly reason?: string | null;
  /** Defaults to the context's acting branch. */
  readonly branchId?: string | null;
  /** Who acted, when it is not the authenticated actor (for example the user who just signed in). */
  readonly actor?: { readonly id: string; readonly roleKeys: readonly string[] } | null;
}

function roleList(roleKeys: readonly string[]): string | null {
  return roleKeys.length > 0 ? [...roleKeys].sort().join(",") : null;
}

/**
 * Appends one hash-chained audit row (docs/06-security.md §9). Must run inside the transaction
 * of the change it records, so the change and its audit row commit or roll back together, and
 * should be the last write of that transaction: it locks the chain head until commit (D-029).
 */
export async function record(tx: Tx, context: RequestContext, entry: AuditEntry): Promise<void> {
  const head = await auditRepository.lockChainHead(tx);
  const at = new Date();
  const actor =
    entry.actor !== undefined
      ? entry.actor
      : context.actor
        ? { id: context.actor.id, roleKeys: context.actor.roleKeys }
        : null;

  const fields: AuditHashFields = {
    id: newId(),
    seq: head.lastSeq + 1,
    at: at.toISOString(),
    actorId: actor?.id ?? null,
    actorRole: actor ? roleList(actor.roleKeys) : null,
    branchId: entry.branchId !== undefined ? entry.branchId : context.branchId,
    terminalId: context.terminalId,
    ip: context.ip,
    userAgent: context.userAgent,
    action: entry.action,
    entityType: entry.entityType,
    entityId: entry.entityId,
    before: auditSnapshot(entry.before),
    after: auditSnapshot(entry.after),
    reason: entry.reason ?? null,
    requestId: context.requestId,
  };
  const hash = auditHash(head.lastHash, fields);
  await auditRepository.insertEntry(tx, { ...fields, at, prevHash: head.lastHash, hash });
  await auditRepository.advanceChainHead(tx, fields.seq, hash, at);
  await enqueueWebhooks(tx, {
    action: fields.action,
    entityType: fields.entityType,
    entityId: fields.entityId,
    branchId: fields.branchId,
    at,
    data: fields.after,
  });
  // SRM-12 (D-213): orders, cancellations and receipt advice for suppliers on EDI.
  await enqueueEdi(tx, { action: fields.action, entityId: fields.entityId, at });
}

type ListRow = Awaited<ReturnType<typeof auditRepository.listEntries>>["rows"][number];

function toDto(row: ListRow): AuditEntryDto {
  return {
    id: row.id,
    seq: row.seq,
    at: row.at.toISOString(),
    actor: row.actorId ? { id: row.actorId, name: row.actorName ?? "Unknown user" } : null,
    actorRole: row.actorRole,
    branch:
      row.branchId && row.branchCode && row.branchName
        ? { id: row.branchId, code: row.branchCode, name: row.branchName }
        : null,
    terminalId: row.terminalId,
    ip: row.ip,
    action: row.action,
    entityType: row.entityType,
    entityId: row.entityId,
    reason: row.reason,
    requestId: row.requestId,
  };
}

/**
 * The audit log viewer (ADM-01). Owners (and other all-branch users) see everything; anyone
 * else with `audit.view` sees only rows of their own branches (docs/06-security.md §3).
 */
export async function list(
  context: AuthedContext,
  query: Omit<auditRepository.AuditFilters, "scope"> & {
    page: number;
    pageSize: number;
    sort: { field: "at"; direction: "asc" | "desc" };
  },
): Promise<{ rows: AuditEntryDto[]; total: number }> {
  const { page, pageSize, sort, ...filters } = query;
  const result = await auditRepository.listEntries(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, direction: sort.direction },
  );
  return { rows: result.rows.map(toDto), total: result.total };
}

export async function get(context: AuthedContext, id: string): Promise<AuditEntryDetailDto> {
  const row = await auditRepository.findEntry(db, id);
  const scope = context.actor.branchIds;
  if (!row || (scope !== "all" && (row.branchId === null || !scope.has(row.branchId)))) {
    throw notFound("Audit entry");
  }
  return {
    ...toDto(row),
    userAgent: row.userAgent,
    before: row.before,
    after: row.after,
    prevHash: row.prevHash,
    hash: row.hash,
  };
}

export interface ChainVerification {
  readonly ok: boolean;
  readonly checkedRows: number;
  readonly lastSeq: number;
  readonly problem: { readonly seq: number; readonly kind: AuditChainProblem } | null;
}

const BATCH = 2000;

/**
 * Walks the whole chain in `seq` order: no gaps, every `prev_hash` equals the previous `hash`,
 * every stored hash matches its recomputed value, and the chain head matches the last row
 * (rows removed from the end show up there). Stops at the first problem.
 */
export async function verifyChain(database: DbOrTx = db): Promise<ChainVerification> {
  let expectedSeq = 1;
  let previousHash = GENESIS_HASH;
  let checked = 0;
  const fail = (seq: number, kind: AuditChainProblem): ChainVerification => ({
    ok: false,
    checkedRows: checked,
    lastSeq: expectedSeq - 1,
    problem: { seq, kind },
  });

  // The head is read first and only rows up to it are walked: a row and its head update commit
  // together, so everything up to the head is visible, and rows written while the check runs
  // are left for the next one instead of being reported as tampering.
  const head = await auditRepository.readChainHead(database);

  for (;;) {
    const rows = await auditRepository.chainBatch(database, expectedSeq - 1, BATCH, head.lastSeq);
    for (const row of rows) {
      if (row.seq !== expectedSeq) return fail(expectedSeq, "missing_row");
      if (row.prevHash !== previousHash) return fail(row.seq, "broken_link");
      const recomputed = auditHash(row.prevHash, {
        id: row.id,
        seq: row.seq,
        at: row.at.toISOString(),
        actorId: row.actorId,
        actorRole: row.actorRole,
        branchId: row.branchId,
        terminalId: row.terminalId,
        ip: row.ip,
        userAgent: row.userAgent,
        action: row.action,
        entityType: row.entityType,
        entityId: row.entityId,
        before: row.before,
        after: row.after,
        reason: row.reason,
        requestId: row.requestId,
      });
      if (recomputed !== row.hash) return fail(row.seq, "altered_row");
      previousHash = row.hash;
      expectedSeq += 1;
      checked += 1;
    }
    if (rows.length < BATCH) break;
  }

  if (head.lastSeq !== expectedSeq - 1 || head.lastHash !== previousHash) {
    return fail(head.lastSeq, "head_mismatch");
  }
  return { ok: true, checkedRows: checked, lastSeq: expectedSeq - 1, problem: null };
}

/** Verification on request (`audit.verify`); the result is itself audited. */
export async function verifyAndRecord(context: AuthedContext): Promise<AuditVerificationDto> {
  const result = await verifyChain();
  const verifiedAt = new Date();
  await db.transaction((tx) =>
    record(tx, context, {
      action: "audit.verified",
      entityType: "audit_log",
      entityId: null,
      after: result,
    }),
  );
  return { ...result, verifiedAt: verifiedAt.toISOString() };
}
