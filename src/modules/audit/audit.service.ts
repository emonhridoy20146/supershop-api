import type { AuditAction, AuditEntityType } from "@supershop/shared";
import type { Tx } from "../../db/client";
import { newId } from "../../lib/ids";
import type { RequestContext } from "../../lib/request-context";
import { auditHash, auditSnapshot, type AuditHashFields } from "./audit-hash";
import * as auditRepository from "./audit.repository";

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
}
