/**
 * Segregation of duties (docs/06 §12a, WFL-04): the person who created a document never approves
 * it. D-272 (owner decision 2026-12-14): the owner may, while `security.ownerMayApproveOwn` is
 * on, and every such approval is recorded as a self-approval in the audit log (`approval.self`)
 * so it stays reviewable (Approvals → Duty conflicts). Every maker-checker check that the owner
 * may pass goes through `assertNotOwnDocument`; rules that need two distinct office holders (the
 * VAT-rate joint approval) or protect someone from the owner (investor settlements) do not.
 */
import type { AuditEntityType, BusinessRule } from "@supershop/shared";
import type { DbOrTx, Tx } from "../../db/client";
import { ruleError } from "../../lib/errors";
import type { Actor, AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { getSetting } from "../org/settings.service";

/** The owner in person: never an API key, never a support user viewing as the owner. */
function isOwnerInPerson(actor: Actor): boolean {
  return actor.isOwner && actor.apiKeyId === undefined && actor.impersonation === undefined;
}

/** Whether this actor may approve documents they created (D-272). */
export async function mayApproveOwn(actor: Actor, database?: DbOrTx): Promise<boolean> {
  if (!isOwnerInPerson(actor)) return false;
  return getSetting("security.ownerMayApproveOwn", undefined, database);
}

export interface OwnDocumentCheck {
  /** Who made the document (creator, submitter, preparer); null entries are ignored. */
  readonly makers: readonly (string | null)[];
  readonly rule: BusinessRule;
  /** The refusal everyone but the owner gets, as before. */
  readonly message: string;
  readonly details?: Record<string, unknown>;
  /** The document, for the self-approval audit row. */
  readonly entityType: AuditEntityType;
  readonly entityId: string;
  readonly branchId: string | null;
}

/**
 * Refuses an approval by the document's maker, unless the maker is the owner and the setting
 * allows it; then the self-approval is recorded in the same transaction. Returns true when the
 * approval is a self-approval.
 */
export async function assertNotOwnDocument(
  tx: Tx,
  context: AuthedContext,
  check: OwnDocumentCheck,
): Promise<boolean> {
  if (!check.makers.includes(context.actor.id)) return false;
  if (!(await mayApproveOwn(context.actor, tx))) {
    throw ruleError(check.rule, check.message, check.details);
  }
  await audit.record(tx, context, {
    action: "approval.self",
    entityType: check.entityType,
    entityId: check.entityId,
    branchId: check.branchId,
    after: { rule: check.rule, setting: "security.ownerMayApproveOwn" },
    reason: "Approved by its own maker, the owner (D-272)",
  });
  return true;
}
