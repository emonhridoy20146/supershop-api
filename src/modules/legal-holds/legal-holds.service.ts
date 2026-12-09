/**
 * VAT-21 (D-241): legal holds. A hold names a subject (the whole business, a branch, a customer,
 * a staff member, a supplier or one document) and a period; while it is active, retention never
 * deletes or blanks the subject's records dated in the period, archiving keeps those months on
 * the main storage, and a customer under a hold is not erased.
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  type createLegalHoldBodySchema,
  type LegalHoldDto,
  type LegalHoldSubject,
  type legalHoldListQuerySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db } from "../../db/client";
import { conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertBranchInScope, branchRefs, isBranchVisible } from "../inventory/scope";
import { getSetting } from "../org/settings.service";
import { userRefs } from "../purchasing/common";
import * as repository from "./legal-holds.repository";
import type { LegalHoldRow } from "./legal-holds.repository";

export { activeHoldsOn } from "./legal-holds.repository";

type CreateBody = z.output<typeof createLegalHoldBodySchema>;
type ListQuery = z.output<typeof legalHoldListQuerySchema>;

function holdError(message: string): never {
  throw ruleError(BUSINESS_RULES.LEGAL_HOLD, message);
}

/** Holds about no single branch are for users who see every branch. */
function isVisible(context: AuthedContext, row: LegalHoldRow): boolean {
  if (row.branchId === null) return context.actor.branchIds === "all";
  return isBranchVisible(context, row.branchId);
}

async function labelOf(row: LegalHoldRow): Promise<string | null> {
  if (row.subjectType === "business" || row.subjectId === null) return null;
  const subject = await repository.findSubject(
    db,
    row.subjectType,
    row.documentType,
    row.subjectId,
  );
  return subject?.label ?? null;
}

async function toDtos(rows: readonly LegalHoldRow[]): Promise<LegalHoldDto[]> {
  const [users, branches, labels] = await Promise.all([
    userRefs(
      db,
      rows.flatMap((row) => [row.placedBy, row.releasedBy]),
    ),
    branchRefs(
      db,
      rows.flatMap((row) => (row.branchId ? [row.branchId] : [])),
    ),
    Promise.all(rows.map(labelOf)),
  ]);
  return rows.map((row, index) => {
    const placedBy = users(row.placedBy);
    if (!placedBy) throw new Error("legal hold without its placer");
    return {
      id: row.id,
      subjectType: row.subjectType,
      documentType: row.documentType,
      subject:
        row.subjectId === null
          ? null
          : { id: row.subjectId, label: labels[index] ?? "(not found)" },
      branch: row.branchId ? (branches.get(row.branchId) ?? null) : null,
      periodFrom: row.periodFrom,
      periodTo: row.periodTo,
      reference: row.reference,
      reason: row.reason,
      status: row.releasedAt ? "released" : "active",
      placedBy,
      placedAt: row.placedAt.toISOString(),
      releasedBy: users(row.releasedBy),
      releasedAt: row.releasedAt?.toISOString() ?? null,
      releaseReason: row.releaseReason,
    };
  });
}

async function toDto(row: LegalHoldRow): Promise<LegalHoldDto> {
  const [dto] = await toDtos([row]);
  if (!dto) throw new Error("legal hold could not be read back");
  return dto;
}

async function visibleHold(context: AuthedContext, id: string): Promise<LegalHoldRow> {
  const row = await repository.findHold(db, id);
  if (!row || !isVisible(context, row)) throw notFound("Legal hold");
  return row;
}

export async function get(context: AuthedContext, id: string): Promise<LegalHoldDto> {
  return toDto(await visibleHold(context, id));
}

export async function list(
  context: AuthedContext,
  query: ListQuery,
): Promise<{ rows: LegalHoldDto[]; total: number }> {
  const scope = context.actor.branchIds;
  const { rows, total } = await repository.listHolds(
    db,
    {
      status: query.status,
      subjectType: query.subjectType,
      subjectId: query.subjectId,
      branchIds: scope === "all" ? "all" : [...scope],
    },
    { ...pageWindow(query), sort: query.sort },
  );
  return { rows: await toDtos(rows), total };
}

/** The subject's branch, after checking the subject exists and the user may hold it. */
async function subjectBranch(context: AuthedContext, body: CreateBody): Promise<string | null> {
  if (body.subjectType === "business" || body.subjectId === null) {
    if (context.actor.branchIds !== "all") {
      throw forbidden("Only users with access to every branch can hold the whole business");
    }
    return null;
  }
  const subject = await repository.findSubject(
    db,
    body.subjectType,
    body.documentType,
    body.subjectId,
  );
  if (!subject) throw notFound(body.subjectType === "document" ? "Document" : "Subject");
  if (subject.branchId) {
    assertBranchInScope(context, subject.branchId);
  } else if (context.actor.branchIds !== "all") {
    throw forbidden("Only users with access to every branch can hold this record");
  }
  return subject.branchId;
}

/** Places a hold (idempotent on `id`). */
export async function place(
  context: AuthedContext,
  body: CreateBody,
): Promise<{ hold: LegalHoldDto; created: boolean }> {
  const existing = await repository.findHold(db, body.id);
  if (existing) {
    if (
      existing.subjectType !== body.subjectType ||
      existing.subjectId !== body.subjectId ||
      existing.periodFrom !== body.periodFrom
    ) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different legal hold has this id");
    }
    return { hold: await get(context, existing.id), created: false };
  }
  const branchId = await subjectBranch(context, body);
  await db.transaction(async (tx) => {
    await repository.insertHold(tx, {
      id: body.id,
      subjectType: body.subjectType,
      subjectId: body.subjectId,
      documentType: body.documentType,
      branchId,
      periodFrom: body.periodFrom,
      periodTo: body.periodTo,
      reference: body.reference,
      reason: body.reason,
      placedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "legal_hold.placed",
      entityType: "legal_hold",
      entityId: body.id,
      branchId,
      after: { ...body },
    });
  });
  return { hold: await get(context, body.id), created: true };
}

/** Releases an active hold; by default someone other than its placer must (D-241). */
export async function release(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<LegalHoldDto> {
  await visibleHold(context, id);
  const twoPerson = await getSetting("security.legalHoldTwoPersonRelease");
  await db.transaction(async (tx) => {
    const row = await repository.lockHold(tx, id);
    if (!row) throw notFound("Legal hold");
    if (row.releasedAt) holdError("This legal hold was released already");
    if (twoPerson && row.placedBy === context.actor.id) {
      holdError("Another person must release a legal hold you placed");
    }
    await repository.releaseHold(tx, id, { by: context.actor.id, at: new Date(), reason });
    await audit.record(tx, context, {
      action: "legal_hold.released",
      entityType: "legal_hold",
      entityId: id,
      branchId: row.branchId,
      reason,
    });
  });
  return get(context, id);
}

/**
 * Refuses an action that would delete, blank or anonymise the records of a subject under an
 * active hold (CUS-10 erasure and the like).
 */
export async function assertNotHeld(
  subjectType: Exclude<LegalHoldSubject, "business" | "document">,
  subjectId: string,
  action: string,
): Promise<void> {
  const holds = await repository.activeHoldsOn(db, subjectType, subjectId);
  if (holds.length > 0) {
    throw ruleError(BUSINESS_RULES.LEGAL_HOLD, `A legal hold stops this: ${action}`, {
      holdIds: holds.map((hold) => hold.id),
    });
  }
}
