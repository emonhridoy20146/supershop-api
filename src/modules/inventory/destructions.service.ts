/**
 * Destruction register (INV-12): expired, damaged, recalled and unsafe goods that were destroyed,
 * with the method, the witnesses, the authority's reference and a photo or certificate. A record
 * is drafted by someone with `destruction.create` and posted by someone else with
 * `stock.adjust.approve`: the stock leaves then (`destruction` movements at the average cost,
 * expired batches allowed, never below zero) and the number is issued (D-042).
 */
import {
  addPaisa,
  BUSINESS_RULES,
  CONFLICT_REASONS,
  paisa,
  type DestructionDto,
  type DestructionLineInput,
  type DestructionMethod,
  type DestructionReason,
} from "@supershop/shared";
import { db, type Tx } from "../../db/client";
import { AppError, conflictError, notFound } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import { stockValueLines } from "../accounting/document-postings";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import {
  attachToOwner,
  detachFromOwner,
  fileRef,
  requireFreeFileFor,
} from "../files/files.service";
import { issueNumber } from "../org/number-series.service";
import * as destructionsRepository from "./destructions.repository";
import type {
  DestructionItemRow,
  DestructionRow,
  NewDestructionItem,
} from "./destructions.repository";
import {
  assertWholeQty,
  batchInfos,
  canSeeCost,
  idTaken,
  invalidState,
  listScope,
  locationRefs,
  requireStockVariant,
  stockVariants,
  toBatchRef,
  today,
  userRefs,
} from "./doc-support";
import { resolveLocation } from "./locations.service";
import {
  branchRefs,
  isBranchVisible,
  lineVariants,
  requireLineVariant,
  resolveBranchId,
} from "./scope";
import * as serials from "../warehouse/serials.service";
import * as ledger from "./stock-ledger.service";
import { assertNotOwnDocument } from "../workflow/self-approval";

const OWNER_TYPE = "destruction";

async function toDtos(
  context: AuthedContext,
  rows: readonly DestructionRow[],
): Promise<DestructionDto[]> {
  const items = await destructionsRepository.itemsOf(
    db,
    rows.map((row) => row.id),
  );
  const [branches, location, variants, batches, user] = await Promise.all([
    branchRefs(
      db,
      rows.map((row) => row.branchId),
    ),
    locationRefs(
      db,
      rows.map((row) => row.locationId),
    ),
    lineVariants(
      db,
      items.map((item) => item.variantId),
    ),
    batchInfos(
      db,
      items.map((item) => item.batchId),
    ),
    userRefs(
      db,
      rows.flatMap((row) => [row.createdBy, row.approvedBy, row.rejectedBy]),
    ),
  ]);
  const withCost = canSeeCost(context);
  const byRecord = new Map<string, DestructionItemRow[]>();
  for (const item of items) {
    const list = byRecord.get(item.destructionId) ?? [];
    list.push(item);
    byRecord.set(item.destructionId, list);
  }
  return Promise.all(
    rows.map(async (row): Promise<DestructionDto> => {
      const branch = branches.get(row.branchId);
      if (!branch) throw notFound("Destruction record");
      return {
        id: row.id,
        number: row.number,
        status: row.status,
        branch,
        location: location(row.locationId),
        reason: row.reason,
        method: row.method,
        methodNote: row.methodNote,
        destroyedOn: row.destroyedOn,
        witnesses: row.witnesses,
        authorityRef: row.authorityRef,
        attachment: await fileRef(row.attachmentFileId),
        notes: row.notes,
        lines: (byRecord.get(row.id) ?? []).map((item) => ({
          id: item.id,
          lineNo: item.lineNo,
          variant: requireLineVariant(variants, item.variantId),
          batch: toBatchRef(batches, item.batchId),
          qtyMilli: item.qtyMilli,
          note: item.note,
          serialNos: item.serialNos,
          ...(withCost ? { unitCostPaisa: item.unitCostPaisa, valuePaisa: item.valuePaisa } : {}),
        })),
        ...(withCost && row.valuePaisa !== null ? { valuePaisa: row.valuePaisa } : {}),
        businessDate: row.businessDate,
        createdBy: user(row.createdBy),
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
        approvedBy: user(row.approvedBy),
        approvedAt: row.approvedAt?.toISOString() ?? null,
        approvalNote: row.approvalNote,
        rejectedBy: user(row.rejectedBy),
        rejectedAt: row.rejectedAt?.toISOString() ?? null,
        rejectReason: row.rejectReason,
      };
    }),
  );
}

async function reload(context: AuthedContext, id: string): Promise<DestructionDto> {
  const row = await destructionsRepository.findDestruction(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Destruction record");
  const [dto] = await toDtos(context, [row]);
  if (!dto) throw notFound("Destruction record");
  return dto;
}

async function lockVisible(tx: Tx, context: AuthedContext, id: string): Promise<DestructionRow> {
  const row = await destructionsRepository.lockDestruction(tx, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Destruction record");
  return row;
}

function assertDraft(row: DestructionRow, action: string): void {
  if (row.status !== "draft") {
    throw invalidState(`Only a draft destruction record can be ${action}`, row.status);
  }
}

function resolveDestroyedOn(requested: string | undefined): string {
  const date = today();
  if (requested !== undefined && requested > date) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "destroyedOn", message: "The date cannot be in the future" },
    ]);
  }
  return requested ?? date;
}

/** Lines of a draft: known SKUs, whole pieces, batches of this SKU in this branch. */
async function prepareLines(
  branchId: string,
  destructionId: string,
  lines: readonly DestructionLineInput[],
): Promise<NewDestructionItem[]> {
  const [variants, batches] = await Promise.all([
    stockVariants(
      db,
      lines.map((line) => line.variantId),
    ),
    batchInfos(
      db,
      lines.map((line) => line.batchId),
    ),
  ]);
  const items = lines.map((line, index): NewDestructionItem => {
    const variant = requireStockVariant(variants, line.variantId);
    assertWholeQty(variant, line.qtyMilli);
    if (line.batchId) {
      const batch = batches.get(line.batchId);
      if (!batch || batch.variantId !== line.variantId || batch.branchId !== branchId) {
        throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
          { path: `lines.${index}.batchId`, message: "This is not a batch of this product here" },
        ]);
      }
    }
    return {
      id: newId(),
      destructionId,
      lineNo: index + 1,
      variantId: line.variantId,
      batchId: line.batchId,
      qtyMilli: line.qtyMilli,
      note: line.note,
      serialNos: [...line.serialNos],
    };
  });
  // D-159 (Q-SER1): serial-tracked lines name one unit per piece.
  await serials.assertLineSerials(
    db,
    items.map((item) => ({
      id: item.id,
      lineNo: item.lineNo,
      variantId: item.variantId,
      qtyMilli: item.qtyMilli,
      serialNos: item.serialNos ?? [],
    })),
  );
  return items;
}

function snapshot(
  row: Pick<DestructionRow, "number" | "status" | "reason" | "method">,
  lines: number,
) {
  return { number: row.number, status: row.status, reason: row.reason, method: row.method, lines };
}

export async function list(
  context: AuthedContext,
  query: Omit<destructionsRepository.DestructionListFilters, "branchIds"> & {
    branchId?: string | undefined;
  },
): Promise<{ rows: DestructionDto[]; total: number }> {
  const { branchId, ...filters } = query;
  const result = await destructionsRepository.listDestructions(db, {
    ...filters,
    branchIds: listScope(context, branchId ?? context.branchId ?? undefined),
  });
  return { rows: await toDtos(context, result.rows), total: result.total };
}

export function get(context: AuthedContext, id: string): Promise<DestructionDto> {
  return reload(context, id);
}

export interface DestructionInput {
  readonly reason: DestructionReason;
  readonly method: DestructionMethod;
  readonly methodNote: string | null;
  readonly destroyedOn?: string | undefined;
  readonly witnesses: readonly string[];
  readonly authorityRef: string | null;
  readonly locationId: string | null;
  readonly attachmentFileId: string | null;
  readonly notes: string | null;
  readonly lines: readonly DestructionLineInput[];
}

/** Records goods to destroy in the acting branch (a draft). Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: DestructionInput & { readonly id: string },
): Promise<{ destruction: DestructionDto; created: boolean }> {
  const branchId = resolveBranchId(context);
  const existing = await destructionsRepository.findDestruction(db, body.id);
  if (existing) {
    if (!isBranchVisible(context, existing.branchId)) throw idTaken();
    return { destruction: await reload(context, body.id), created: false };
  }
  const destroyedOn = resolveDestroyedOn(body.destroyedOn);
  const items = await prepareLines(branchId, body.id, body.lines);
  if (body.attachmentFileId) {
    await requireFreeFileFor(body.attachmentFileId, "document_attachment", "attachmentFileId", {
      type: OWNER_TYPE,
      id: body.id,
    });
  }
  await db.transaction(async (tx) => {
    const location = await resolveLocation(tx, branchId, body.locationId);
    await destructionsRepository.insertDestruction(
      tx,
      {
        id: body.id,
        branchId,
        status: "draft",
        reason: body.reason,
        method: body.method,
        methodNote: body.methodNote,
        destroyedOn,
        witnesses: [...body.witnesses],
        authorityRef: body.authorityRef,
        locationId: location.id,
        attachmentFileId: body.attachmentFileId,
        notes: body.notes,
        createdBy: context.actor.id,
      },
      items,
    );
    if (body.attachmentFileId) {
      await attachToOwner(tx, body.attachmentFileId, OWNER_TYPE, body.id);
    }
    await audit.record(tx, context, {
      action: "destruction.created",
      entityType: "destruction",
      entityId: body.id,
      branchId,
      after: {
        ...snapshot(
          { number: null, status: "draft", reason: body.reason, method: body.method },
          items.length,
        ),
        destroyedOn,
        witnesses: body.witnesses,
      },
    });
  });
  return { destruction: await reload(context, body.id), created: true };
}

/** Changes a draft; `lines` replaces every line. */
export async function update(
  context: AuthedContext,
  id: string,
  body: { [K in keyof DestructionInput]?: DestructionInput[K] | undefined } & {
    ifUnmodifiedSince?: string | undefined;
  },
): Promise<DestructionDto> {
  await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    assertDraft(current, "edited");
    if (
      body.ifUnmodifiedSince &&
      current.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)
    ) {
      throw conflictError(
        CONFLICT_REASONS.STALE,
        "Someone else changed this record. Reload and try again.",
      );
    }
    const before = await destructionsRepository.itemsOf(tx, [id]);
    let lineCount = before.length;
    if (body.lines) {
      const items = await prepareLines(current.branchId, id, body.lines);
      await destructionsRepository.replaceItems(tx, id, items);
      lineCount = items.length;
    }
    const attachmentFileId =
      body.attachmentFileId !== undefined ? body.attachmentFileId : current.attachmentFileId;
    if (attachmentFileId !== current.attachmentFileId) {
      if (current.attachmentFileId) {
        await detachFromOwner(tx, current.attachmentFileId, OWNER_TYPE, id);
      }
      if (attachmentFileId) {
        await requireFreeFileFor(
          attachmentFileId,
          "document_attachment",
          "attachmentFileId",
          { type: OWNER_TYPE, id },
          tx,
        );
        await attachToOwner(tx, attachmentFileId, OWNER_TYPE, id);
      }
    }
    const values = {
      reason: body.reason ?? current.reason,
      method: body.method ?? current.method,
      methodNote: body.methodNote !== undefined ? body.methodNote : current.methodNote,
      destroyedOn:
        body.destroyedOn !== undefined ? resolveDestroyedOn(body.destroyedOn) : current.destroyedOn,
      witnesses: body.witnesses ? [...body.witnesses] : current.witnesses,
      authorityRef: body.authorityRef !== undefined ? body.authorityRef : current.authorityRef,
      locationId:
        body.locationId !== undefined
          ? (await resolveLocation(tx, current.branchId, body.locationId)).id
          : current.locationId,
      attachmentFileId,
      notes: body.notes !== undefined ? body.notes : current.notes,
      updatedAt: new Date(),
    };
    await destructionsRepository.updateDestruction(tx, id, values);
    await audit.record(tx, context, {
      action: "destruction.updated",
      entityType: "destruction",
      entityId: id,
      branchId: current.branchId,
      before: { ...snapshot(current, before.length), witnesses: current.witnesses },
      after: { ...snapshot({ ...current, ...values }, lineCount), witnesses: values.witnesses },
    });
  });
  return reload(context, id);
}

export async function remove(context: AuthedContext, id: string): Promise<void> {
  await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    assertDraft(current, "deleted");
    const items = await destructionsRepository.itemsOf(tx, [id]);
    if (current.attachmentFileId) {
      await detachFromOwner(tx, current.attachmentFileId, OWNER_TYPE, id);
    }
    await destructionsRepository.deleteDestruction(tx, id);
    await audit.record(tx, context, {
      action: "destruction.deleted",
      entityType: "destruction",
      entityId: id,
      branchId: current.branchId,
      before: snapshot(current, items.length),
    });
  });
}

/**
 * Approves and posts a draft: never by the person who recorded it (docs/06 §12a). Each line
 * leaves the record's location as a `destruction` movement at the average cost (the named batch,
 * else first expiry first, expired batches included; never below zero); the number is issued.
 */
export async function approve(
  context: AuthedContext,
  id: string,
  note: string | null,
): Promise<DestructionDto> {
  await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    assertDraft(current, "approved");
    await assertNotOwnDocument(tx, context, {
      makers: [current.createdBy],
      rule: BUSINESS_RULES.SELF_APPROVAL,
      message: "You recorded this destruction; someone else must approve it",
      entityType: "destruction",
      entityId: id,
      branchId: current.branchId,
    });
    const items = await destructionsRepository.itemsOf(tx, [id]);
    const businessDate = today();
    await ledger.lockVariants(
      tx,
      current.branchId,
      items.map((item) => item.variantId),
    );
    let total = paisa(0);
    for (const item of items) {
      const issued = await ledger.issue(tx, context, {
        branchId: current.branchId,
        locationId: current.locationId,
        variantId: item.variantId,
        type: "destruction",
        qtyMilli: item.qtyMilli,
        batchId: item.batchId,
        allowExpired: true,
        ref: { refType: OWNER_TYPE, refId: id, businessDate, note: item.note },
      });
      await destructionsRepository.setItemCost(tx, item.id, {
        unitCostPaisa: issued.unitCostPaisa,
        valuePaisa: issued.valuePaisa,
      });
      total = addPaisa(total, paisa(issued.valuePaisa));
    }
    // D-159 (Q-SER1): the destroyed units are written off by serial.
    await serials.issueOut(tx, context, {
      branchId: current.branchId,
      lines: items.map((item) => ({
        id: item.id,
        lineNo: item.lineNo,
        variantId: item.variantId,
        qtyMilli: item.qtyMilli,
        serialNos: item.serialNos,
      })),
      to: "scrapped",
      refType: OWNER_TYPE,
      refId: id,
    });
    const number = await issueNumber(tx, {
      branchId: current.branchId,
      docType: "destruction",
      businessDate,
    });
    // ACC-02: destroyed goods are written off to shrinkage and damage.
    const lines = stockValueLines({
      valueOutPaisa: total,
      valueInPaisa: 0,
      counterAccount: "shrinkage",
      memo: `Destruction ${number}`,
    });
    if (lines.length > 0) {
      await posting.post(tx, context, {
        sourceType: "destruction",
        sourceId: id,
        businessDate,
        branchId: current.branchId,
        memo: `Destruction ${number}`,
        lines,
      });
    }
    const now = new Date();
    const values = {
      status: "posted" as const,
      number,
      businessDate,
      valuePaisa: total,
      approvedBy: context.actor.id,
      approvedAt: now,
      approvalNote: note,
      updatedAt: now,
    };
    await destructionsRepository.updateDestruction(tx, id, values);
    await audit.record(tx, context, {
      action: "destruction.posted",
      entityType: "destruction",
      entityId: id,
      branchId: current.branchId,
      before: snapshot(current, items.length),
      after: { ...snapshot({ ...current, ...values }, items.length), valuePaisa: total },
      reason: note,
    });
  });
  return reload(context, id);
}

/** Rejects a draft (it stays in the register as rejected; nothing moves). */
export async function reject(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<DestructionDto> {
  await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    assertDraft(current, "rejected");
    const items = await destructionsRepository.itemsOf(tx, [id]);
    const now = new Date();
    const values = {
      status: "rejected" as const,
      rejectedBy: context.actor.id,
      rejectedAt: now,
      rejectReason: reason,
      updatedAt: now,
    };
    await destructionsRepository.updateDestruction(tx, id, values);
    await audit.record(tx, context, {
      action: "destruction.rejected",
      entityType: "destruction",
      entityId: id,
      branchId: current.branchId,
      before: snapshot(current, items.length),
      after: snapshot({ ...current, ...values }, items.length),
      reason,
    });
  });
  return reload(context, id);
}
