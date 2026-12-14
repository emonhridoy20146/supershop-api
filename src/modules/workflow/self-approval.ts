/**
 * Segregation of duties (docs/06 §12a, WFL-04): the person who created a document never approves
 * it. Owner decisions 2026-12-14: the owner may (D-272, `security.ownerMayApproveOwn`), and so
 * may any staff member who holds the approve permission while the shop runs in small-team mode
 * (D-273, `security.smallTeamMode`). Every such approval is recorded as a self-approval in the
 * audit log (`approval.self`) so it stays reviewable (Approvals → Duty conflicts). Every
 * maker-checker check goes through `assertNotOwnDocument`; rules that need two distinct office
 * holders (the VAT-rate joint approval) or protect someone from the owner (investor settlements)
 * do not.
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

/**
 * Why a maker approved their own work: the owner (D-272), small-team mode (D-273), or a POS
 * override the cashier gave with their own PIN or card while holding the override permission
 * (allowed before D-273 and still allowed; now recorded).
 */
export type SelfApprovalBasis = "owner" | "small_team" | "own_permission";

/**
 * On what basis this actor may approve documents they created, or null when they may not.
 * The approve permission itself is checked by the route, as for any approval.
 */
export async function selfApprovalBasis(
  actor: Actor,
  database?: DbOrTx,
): Promise<SelfApprovalBasis | null> {
  // A machine or someone viewing as another person never approves their own work.
  if (actor.apiKeyId !== undefined || actor.impersonation !== undefined) return null;
  if (
    isOwnerInPerson(actor) &&
    (await getSetting("security.ownerMayApproveOwn", undefined, database))
  )
    return "owner";
  if (await getSetting("security.smallTeamMode", undefined, database)) return "small_team";
  return null;
}

/** Whether this actor may approve documents they created (D-272, D-273). */
export async function mayApproveOwn(actor: Actor, database?: DbOrTx): Promise<boolean> {
  return (await selfApprovalBasis(actor, database)) !== null;
}

/** The audit row of a self-approval, in the transaction of the approval it records. */
export async function recordSelfApproval(
  tx: Tx,
  context: AuthedContext,
  entry: {
    readonly basis: SelfApprovalBasis;
    readonly rule: BusinessRule;
    readonly entityType: AuditEntityType;
    readonly entityId: string;
    readonly branchId: string | null;
    readonly extra?: Record<string, unknown>;
  },
): Promise<void> {
  await audit.record(tx, context, {
    action: "approval.self",
    entityType: entry.entityType,
    entityId: entry.entityId,
    branchId: entry.branchId,
    after: {
      rule: entry.rule,
      basis: entry.basis,
      setting:
        entry.basis === "owner"
          ? "security.ownerMayApproveOwn"
          : entry.basis === "small_team"
            ? "security.smallTeamMode"
            : null,
      ...entry.extra,
    },
    reason:
      entry.basis === "owner"
        ? "Approved by its own maker, the owner (D-272)"
        : entry.basis === "small_team"
          ? "Approved by its own maker in small-team mode (D-273)"
          : "Approved with their own PIN or card, holding the override permission (D-273)",
  });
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
 * Refuses an approval by the document's maker, unless the maker is the owner or the shop runs in
 * small-team mode; then the self-approval is recorded in the same transaction. Returns true when
 * the approval is a self-approval.
 */
export async function assertNotOwnDocument(
  tx: Tx,
  context: AuthedContext,
  check: OwnDocumentCheck,
): Promise<boolean> {
  if (!check.makers.includes(context.actor.id)) return false;
  const basis = await selfApprovalBasis(context.actor, tx);
  if (basis === null) throw ruleError(check.rule, check.message, check.details);
  await recordSelfApproval(tx, context, {
    basis,
    rule: check.rule,
    entityType: check.entityType,
    entityId: check.entityId,
    branchId: check.branchId,
  });
  return true;
}
