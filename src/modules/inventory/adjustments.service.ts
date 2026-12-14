/**
 * Stock adjustments with reason codes and approval (INV-05). A draft is numbered when it is
 * submitted (D-042); it posts at once unless its value or reason needs a second person, and the
 * person who wrote or submitted it can never be that second person (docs/06-security.md §12a).
 */
import {
  addPaisa,
  adjustmentDirectionIssue,
  BUSINESS_RULES,
  CONFLICT_REASONS,
  lineAmount,
  milliQty,
  paisa,
  type AdjustmentDto,
  type AdjustmentLineInput,
  type AdjustmentReason,
  type SystemAccountKey,
  type AdjustmentStatus,
  type Paisa,
} from "@supershop/shared";
import { db, type Tx } from "../../db/client";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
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
import { getSetting } from "../org/settings.service";
import { adjustmentVarianceBp } from "../workflow/facts";
import * as workflow from "../workflow/workflow.service";
import * as adjustmentsRepository from "./adjustments.repository";
import type { AdjustmentItemRow, AdjustmentRow, NewAdjustmentItem } from "./adjustments.repository";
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
import { documentNumbers } from "./stock.repository";
import { assertNotOwnDocument } from "../workflow/self-approval";

const OWNER_TYPE = "adjustment";
/** Losses that always wait for a second person, whatever they are worth. */
const ALWAYS_APPROVED: ReadonlySet<AdjustmentReason> = new Set(["theft", "transit_loss"]);
/** Write-offs that may take stock whose expiry date has passed. */
const MAY_TAKE_EXPIRED: ReadonlySet<AdjustmentReason> = new Set([
  "expiry",
  "damage",
  "transit_loss",
]);

const absoluteValue = (unitCostPaisa: number, qtyMilli: number): Paisa =>
  lineAmount(paisa(unitCostPaisa), milliQty(Math.abs(qtyMilli)));

function totalValue(lines: readonly { unitCostPaisa: number; qtyMilli: number }[]): Paisa {
  return addPaisa(...lines.map((line) => absoluteValue(line.unitCostPaisa, line.qtyMilli)));
}

async function toDtos(context: AuthedContext, rows: readonly AdjustmentRow[]) {
  const items = await adjustmentsRepository.itemsOf(
    db,
    rows.map((row) => row.id),
  );
  const refs = rows.flatMap((row) =>
    row.refType && row.refId ? [{ refType: row.refType, refId: row.refId }] : [],
  );
  const [branches, variants, batches, location, user, numbers] = await Promise.all([
    branchRefs(
      db,
      rows.map((row) => row.branchId),
    ),
    lineVariants(
      db,
      items.map((item) => item.variantId),
    ),
    batchInfos(
      db,
      items.map((item) => item.batchId),
    ),
    locationRefs(
      db,
      items.map((item) => item.locationId),
    ),
    userRefs(
      db,
      rows.flatMap((row) => [row.createdBy, row.submittedBy, row.approvedBy, row.rejectedBy]),
    ),
    documentNumbers(db, refs),
  ]);
  const withCost = canSeeCost(context);
  const byAdjustment = new Map<string, AdjustmentItemRow[]>();
  for (const item of items) {
    const list = byAdjustment.get(item.adjustmentId) ?? [];
    list.push(item);
    byAdjustment.set(item.adjustmentId, list);
  }
  return Promise.all(
    rows.map(async (row): Promise<AdjustmentDto> => {
      const branch = branches.get(row.branchId);
      if (!branch) throw notFound("Branch");
      return {
        id: row.id,
        number: row.number,
        status: row.status,
        reason: row.reason,
        branch,
        businessDate: row.businessDate,
        notes: row.notes,
        attachment: await fileRef(row.attachmentFileId),
        ...(withCost ? { valuePaisa: row.valuePaisa } : {}),
        requiresApproval: row.requiresApproval,
        ref:
          row.refType && row.refId
            ? {
                type: row.refType,
                id: row.refId,
                number: numbers.get(`${row.refType}:${row.refId}`) ?? null,
              }
            : null,
        lines: (byAdjustment.get(row.id) ?? []).map((item) => ({
          id: item.id,
          lineNo: item.lineNo,
          variant: requireLineVariant(variants, item.variantId),
          location: location(item.locationId),
          batch: toBatchRef(batches, item.batchId),
          qtyMilli: item.qtyMilli,
          ...(withCost
            ? {
                unitCostPaisa: item.unitCostPaisa,
                valuePaisa:
                  item.unitCostPaisa === null
                    ? null
                    : absoluteValue(item.unitCostPaisa, item.qtyMilli),
              }
            : {}),
          note: item.note,
          serialNos: item.serialNos,
        })),
        createdBy: user(row.createdBy),
        submittedBy: user(row.submittedBy),
        submittedAt: row.submittedAt?.toISOString() ?? null,
        approvedBy: user(row.approvedBy),
        approvedAt: row.approvedAt?.toISOString() ?? null,
        approvalNote: row.approvalNote,
        rejectedBy: user(row.rejectedBy),
        rejectedAt: row.rejectedAt?.toISOString() ?? null,
        rejectReason: row.rejectReason,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      };
    }),
  );
}

async function toDto(context: AuthedContext, row: AdjustmentRow): Promise<AdjustmentDto> {
  const [dto] = await toDtos(context, [row]);
  if (!dto) throw notFound("Adjustment");
  return dto;
}

async function loadVisible(context: AuthedContext, id: string): Promise<AdjustmentRow> {
  const row = await adjustmentsRepository.findAdjustment(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Adjustment");
  return row;
}

async function reload(context: AuthedContext, id: string): Promise<AdjustmentDto> {
  return toDto(context, await loadVisible(context, id));
}

/** Locks the document inside a transaction; 404 when the actor may not see it. */
async function lockVisible(tx: Tx, context: AuthedContext, id: string): Promise<AdjustmentRow> {
  const row = await adjustmentsRepository.lockAdjustment(tx, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Adjustment");
  return row;
}

/** WFL-01: what the approval rules see of an adjustment. */
function adjustmentGateInput(
  row: AdjustmentRow,
  number: string,
  valuePaisa: number,
  varianceBp: number,
  excluded: readonly (string | null)[],
  actorId: string,
): workflow.GateInput {
  return {
    docType: "stock_adjustment",
    refId: row.id,
    branchId: row.branchId,
    amountPaisa: valuePaisa,
    varianceBp,
    summary: `Stock adjustment ${number}`.trim(),
    requestedBy: row.createdBy ?? row.submittedBy ?? actorId,
    excludedUserIds: excluded.filter((id): id is string => id !== null),
  };
}

function assertStatus(row: AdjustmentRow, expected: AdjustmentStatus, action: string): void {
  if (row.status !== expected) {
    throw invalidState(`Only a ${expected} adjustment can be ${action}`, row.status);
  }
}

function assertDirections(reason: AdjustmentReason, lines: readonly { qtyMilli: number }[]): void {
  const issues = lines.flatMap((line, index) => {
    const message = adjustmentDirectionIssue(reason, line.qtyMilli);
    return message ? [{ path: `lines.${index}.qtyMilli`, message }] : [];
  });
  if (issues.length > 0) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", issues);
  }
}

/**
 * Checks the lines against the catalogue and the branch, and prices them at the current average
 * cost (an estimate until submission fixes it).
 */
async function prepareLines(
  branchId: string,
  adjustmentId: string,
  lines: readonly AdjustmentLineInput[],
): Promise<NewAdjustmentItem[]> {
  const variantIds = lines.map((line) => line.variantId);
  const [variants, batches, costs] = await Promise.all([
    stockVariants(db, variantIds),
    batchInfos(
      db,
      lines.map((line) => line.batchId),
    ),
    adjustmentsRepository.averageCosts(db, branchId, variantIds),
  ]);
  const locationIds = new Map<string | null, string>();
  const items: NewAdjustmentItem[] = [];
  for (const [index, line] of lines.entries()) {
    const variant = requireStockVariant(variants, line.variantId);
    assertWholeQty(variant, line.qtyMilli);
    let locationId = locationIds.get(line.locationId);
    if (!locationId) {
      locationId = (await resolveLocation(db, branchId, line.locationId)).id;
      locationIds.set(line.locationId, locationId);
    }
    if (line.batchId) {
      const batch = batches.get(line.batchId);
      if (!batch || batch.variantId !== line.variantId || batch.branchId !== branchId) {
        throw notFound("Batch");
      }
    } else if (line.qtyMilli > 0 && variant.trackExpiry) {
      throw ruleError(
        BUSINESS_RULES.EXPIRY_REQUIRED,
        `${variant.sku} is tracked by expiry date: choose the batch the stock belongs to`,
        { variantId: variant.id, sku: variant.sku, line: index },
      );
    }
    items.push({
      id: newId(),
      adjustmentId,
      lineNo: index + 1,
      variantId: line.variantId,
      locationId,
      batchId: line.batchId,
      qtyMilli: line.qtyMilli,
      unitCostPaisa: costs.get(line.variantId) ?? 0,
      note: line.note,
      serialNos: [...line.serialNos],
    });
  }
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

const itemValue = (items: readonly NewAdjustmentItem[]): Paisa =>
  totalValue(
    items.map((item) => ({ unitCostPaisa: item.unitCostPaisa ?? 0, qtyMilli: item.qtyMilli })),
  );

function snapshot(row: AdjustmentRow, lineCount: number) {
  return {
    number: row.number,
    status: row.status,
    reason: row.reason,
    businessDate: row.businessDate,
    notes: row.notes,
    attachmentFileId: row.attachmentFileId,
    valuePaisa: row.valuePaisa,
    requiresApproval: row.requiresApproval,
    lines: lineCount,
  };
}

export async function list(
  context: AuthedContext,
  query: Omit<adjustmentsRepository.AdjustmentListFilters, "branchIds"> & {
    branchId?: string | undefined;
  },
): Promise<{ rows: AdjustmentDto[]; total: number }> {
  const { branchId, ...filters } = query;
  const result = await adjustmentsRepository.listAdjustments(db, {
    ...filters,
    branchIds: listScope(context, branchId ?? context.branchId ?? undefined),
  });
  return { rows: await toDtos(context, result.rows), total: result.total };
}

export async function get(context: AuthedContext, id: string): Promise<AdjustmentDto> {
  return reload(context, id);
}

/** Starts a draft in the acting branch. Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: {
    id: string;
    reason: AdjustmentReason;
    notes: string | null;
    attachmentFileId: string | null;
    lines: readonly AdjustmentLineInput[];
  },
): Promise<{ adjustment: AdjustmentDto; created: boolean }> {
  const branchId = resolveBranchId(context);
  const existing = await adjustmentsRepository.findAdjustment(db, body.id);
  if (existing) {
    if (!isBranchVisible(context, existing.branchId)) throw idTaken();
    return { adjustment: await toDto(context, existing), created: false };
  }
  if (body.reason === "transit_loss") {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "reason", message: "Transit losses are raised by receiving a transfer short" },
    ]);
  }
  const items = await prepareLines(branchId, body.id, body.lines);
  if (body.attachmentFileId) {
    await requireFreeFileFor(body.attachmentFileId, "document_attachment", "attachmentFileId", {
      type: OWNER_TYPE,
      id: body.id,
    });
  }
  const businessDate = today();
  await db.transaction(async (tx) => {
    await ledger.assertPeriodOpen(tx, businessDate);
    await adjustmentsRepository.insertAdjustment(
      tx,
      {
        id: body.id,
        branchId,
        reason: body.reason,
        status: "draft",
        businessDate,
        notes: body.notes,
        attachmentFileId: body.attachmentFileId,
        valuePaisa: itemValue(items),
        createdBy: context.actor.id,
      },
      items,
    );
    if (body.attachmentFileId) {
      await attachToOwner(tx, body.attachmentFileId, OWNER_TYPE, body.id);
    }
    await audit.record(tx, context, {
      action: "adjustment.created",
      entityType: "adjustment",
      entityId: body.id,
      branchId,
      after: { reason: body.reason, lines: items.length, valuePaisa: itemValue(items) },
    });
  });
  return { adjustment: await reload(context, body.id), created: true };
}

/** Changes a draft: its reason, notes, evidence or (as a whole) its lines. */
export async function update(
  context: AuthedContext,
  id: string,
  body: {
    reason?: AdjustmentReason | undefined;
    notes?: string | null | undefined;
    attachmentFileId?: string | null | undefined;
    lines?: readonly AdjustmentLineInput[] | undefined;
    ifUnmodifiedSince?: string | undefined;
  },
): Promise<AdjustmentDto> {
  const seen = await loadVisible(context, id);
  assertStatus(seen, "draft", "edited");
  if (body.reason === "transit_loss" && seen.reason !== "transit_loss") {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "reason", message: "Transit losses are raised by receiving a transfer short" },
    ]);
  }
  const items = body.lines ? await prepareLines(seen.branchId, id, body.lines) : undefined;
  if (body.attachmentFileId) {
    await requireFreeFileFor(body.attachmentFileId, "document_attachment", "attachmentFileId", {
      type: OWNER_TYPE,
      id,
    });
  }
  await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    assertStatus(current, "draft", "edited");
    if (
      body.ifUnmodifiedSince &&
      current.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)
    ) {
      throw conflictError(
        CONFLICT_REASONS.STALE,
        "Someone else changed this adjustment. Reload and try again.",
      );
    }
    const before = await adjustmentsRepository.itemsOf(tx, [id]);
    const reason = body.reason ?? current.reason;
    assertDirections(reason, items ?? before);
    if (items) await adjustmentsRepository.replaceItems(tx, id, items);
    const attachmentFileId =
      body.attachmentFileId === undefined ? current.attachmentFileId : body.attachmentFileId;
    if (attachmentFileId !== current.attachmentFileId) {
      if (current.attachmentFileId) {
        await detachFromOwner(tx, current.attachmentFileId, OWNER_TYPE, id);
      }
      if (attachmentFileId) await attachToOwner(tx, attachmentFileId, OWNER_TYPE, id);
    }
    const values = {
      reason,
      notes: body.notes === undefined ? current.notes : body.notes,
      attachmentFileId,
      valuePaisa: items ? itemValue(items) : current.valuePaisa,
    };
    await adjustmentsRepository.updateAdjustment(tx, id, values);
    await audit.record(tx, context, {
      action: "adjustment.updated",
      entityType: "adjustment",
      entityId: id,
      branchId: current.branchId,
      before: snapshot(current, before.length),
      after: snapshot({ ...current, ...values }, items?.length ?? before.length),
    });
  });
  return reload(context, id);
}

/** Deletes a draft (it never had a number, so nothing is lost from a series — D-042). */
export async function remove(context: AuthedContext, id: string): Promise<void> {
  await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    assertStatus(current, "draft", "deleted");
    const items = await adjustmentsRepository.itemsOf(tx, [id]);
    if (current.attachmentFileId) {
      await detachFromOwner(tx, current.attachmentFileId, OWNER_TYPE, id);
    }
    await adjustmentsRepository.deleteDraft(tx, id);
    await audit.record(tx, context, {
      action: "adjustment.deleted",
      entityType: "adjustment",
      entityId: id,
      branchId: current.branchId,
      before: snapshot(current, items.length),
    });
  });
}

/**
 * Writes the stock movements of an adjustment: negative lines leave at the average cost, positive
 * lines come in at it. Each line keeps the cost it actually moved at.
 */
async function postStock(
  tx: Tx,
  context: AuthedContext,
  adjustment: AdjustmentRow,
  items: readonly AdjustmentItemRow[],
  businessDate: string,
): Promise<void> {
  await ledger.lockVariants(
    tx,
    adjustment.branchId,
    items.map((item) => item.variantId),
  );
  let valueOutPaisa = paisa(0);
  let valueInPaisa = paisa(0);
  for (const item of items) {
    const base = {
      branchId: adjustment.branchId,
      locationId: item.locationId,
      variantId: item.variantId,
      type: "adjustment" as const,
      batchId: item.batchId,
      ref: { refType: "adjustment", refId: adjustment.id, businessDate, note: item.note },
    };
    const moved =
      item.qtyMilli < 0
        ? await ledger.issue(tx, context, {
            ...base,
            qtyMilli: -item.qtyMilli,
            allowExpired: MAY_TAKE_EXPIRED.has(adjustment.reason),
          })
        : await ledger.receive(tx, context, {
            ...base,
            qtyMilli: item.qtyMilli,
            valuePaisa: "at_average",
          });
    await adjustmentsRepository.setItemCost(tx, item.id, moved.unitCostPaisa);
    if (item.qtyMilli < 0) valueOutPaisa = addPaisa(valueOutPaisa, paisa(moved.valuePaisa));
    else valueInPaisa = addPaisa(valueInPaisa, paisa(moved.valuePaisa));
  }
  // D-159 (Q-SER1): the named units leave (written off) or come in (found).
  const serialLines = (sign: 1 | -1) =>
    items
      .filter((item) => Math.sign(item.qtyMilli) === sign)
      .map((item) => ({
        id: item.id,
        lineNo: item.lineNo,
        variantId: item.variantId,
        qtyMilli: item.qtyMilli,
        serialNos: item.serialNos,
      }));
  const ref = { refType: "adjustment", refId: adjustment.id };
  await serials.issueOut(tx, context, {
    branchId: adjustment.branchId,
    lines: serialLines(-1),
    to: "scrapped",
    ...ref,
  });
  await serials.registerFound(tx, context, {
    branchId: adjustment.branchId,
    lines: serialLines(1),
    ...ref,
  });
  // ACC-02: the adjustment's value against shrinkage, drawings (own use) or general expenses.
  const lines = stockValueLines({
    valueOutPaisa,
    valueInPaisa,
    counterAccount: ADJUSTMENT_ACCOUNTS[adjustment.reason],
    memo: `Adjustment (${adjustment.reason})`,
  });
  if (lines.length > 0) {
    await posting.post(tx, context, {
      sourceType: "adjustment",
      sourceId: adjustment.id,
      businessDate,
      branchId: adjustment.branchId,
      memo: `Adjustment ${adjustment.number ?? ""}`.trim(),
      lines,
    });
  }
}

/** Where the value of each kind of adjustment goes (docs/07 §12, D-098). */
const ADJUSTMENT_ACCOUNTS: Readonly<Record<AdjustmentReason, SystemAccountKey>> = {
  damage: "shrinkage",
  theft: "shrinkage",
  expiry: "shrinkage",
  transit_loss: "shrinkage",
  other: "shrinkage",
  found: "shrinkage",
  own_use: "drawings",
  sample: "general_expenses",
};

/**
 * Submits a draft: it gets its number and its value at the average cost. It posts at once unless
 * the value is above the branch's approval threshold or the reason always needs a second person.
 */
export async function submit(context: AuthedContext, id: string): Promise<AdjustmentDto> {
  await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    assertStatus(current, "draft", "submitted");
    const items = await adjustmentsRepository.itemsOf(tx, [id]);
    assertDirections(current.reason, items);
    const businessDate = today();
    await ledger.assertPeriodOpen(tx, businessDate);
    const costs = await ledger.lockVariants(
      tx,
      current.branchId,
      items.map((item) => item.variantId),
    );
    const priced = items.map((item) => ({
      ...item,
      unitCostPaisa: costs.get(item.variantId)?.avgCostPaisa ?? 0,
    }));
    for (const item of priced) {
      await adjustmentsRepository.setItemCost(tx, item.id, item.unitCostPaisa);
    }
    const valuePaisa = totalValue(priced);
    const threshold = await getSetting(
      "inventory.adjustmentApprovalThresholdPaisa",
      current.branchId,
      tx,
    );
    const number = await issueNumber(tx, {
      branchId: current.branchId,
      docType: "adjustment",
      businessDate,
    });
    // WFL-01 (D-164): a matching approval rule always sends the adjustment for approval.
    const request = await workflow.sync(
      tx,
      context,
      adjustmentGateInput(
        current,
        number,
        valuePaisa,
        await adjustmentVarianceBp(tx, current.branchId, items),
        [current.createdBy, context.actor.id],
        context.actor.id,
      ),
    );
    const requiresApproval =
      valuePaisa > threshold || ALWAYS_APPROVED.has(current.reason) || request !== null;
    const now = new Date();
    const values = {
      number,
      businessDate,
      valuePaisa,
      requiresApproval,
      submittedBy: context.actor.id,
      submittedAt: now,
      status: requiresApproval ? ("pending" as const) : ("posted" as const),
      postedAt: requiresApproval ? null : now,
    };
    if (!requiresApproval) await postStock(tx, context, current, items, businessDate);
    await adjustmentsRepository.updateAdjustment(tx, id, values);
    await audit.record(tx, context, {
      action: requiresApproval ? "adjustment.submitted" : "adjustment.posted",
      entityType: "adjustment",
      entityId: id,
      branchId: current.branchId,
      before: snapshot(current, items.length),
      after: snapshot({ ...current, ...values }, items.length),
    });
  });
  return reload(context, id);
}

/**
 * Approves a pending adjustment and posts its stock in the same transaction. Never by the person
 * who created or submitted it — the owner included (docs/06-security.md §12a).
 */
export async function approve(
  context: AuthedContext,
  id: string,
  note: string | null,
): Promise<AdjustmentDto> {
  await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    assertStatus(current, "pending", "approved");
    await assertNotOwnDocument(tx, context, {
      makers: [current.createdBy, current.submittedBy],
      rule: BUSINESS_RULES.SELF_APPROVAL,
      message: "You created this adjustment; someone else must approve it",
      entityType: "adjustment",
      entityId: id,
      branchId: current.branchId,
    });
    const items = await adjustmentsRepository.itemsOf(tx, [id]);
    const gated = await workflow.gate(
      tx,
      context,
      adjustmentGateInput(
        current,
        current.number ?? "",
        current.valuePaisa,
        await adjustmentVarianceBp(tx, current.branchId, items),
        [current.createdBy, current.submittedBy],
        context.actor.id,
      ),
      note,
    );
    if (!gated.complete) return;
    const businessDate = today();
    await postStock(tx, context, current, items, businessDate);
    const now = new Date();
    const values = {
      status: "posted" as const,
      businessDate,
      approvedBy: context.actor.id,
      approvedAt: now,
      approvalNote: note,
      postedAt: now,
    };
    await adjustmentsRepository.updateAdjustment(tx, id, values);
    await audit.record(tx, context, {
      action: "adjustment.posted",
      entityType: "adjustment",
      entityId: id,
      branchId: current.branchId,
      before: snapshot(current, items.length),
      after: snapshot({ ...current, ...values }, items.length),
      reason: note,
    });
  });
  return reload(context, id);
}

/** Rejects a pending adjustment; stock is not touched. */
export async function reject(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<AdjustmentDto> {
  await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    assertStatus(current, "pending", "rejected");
    const items = await adjustmentsRepository.itemsOf(tx, [id]);
    const values = {
      status: "rejected" as const,
      rejectedBy: context.actor.id,
      rejectedAt: new Date(),
      rejectReason: reason,
    };
    await adjustmentsRepository.updateAdjustment(tx, id, values);
    await workflow.recordRejection(tx, context, "stock_adjustment", id, reason);
    await audit.record(tx, context, {
      action: "adjustment.rejected",
      entityType: "adjustment",
      entityId: id,
      branchId: current.branchId,
      before: snapshot(current, items.length),
      after: snapshot({ ...current, ...values }, items.length),
      reason,
    });
  });
  return reload(context, id);
}

export interface TransitLossLine {
  readonly variantId: string;
  readonly locationId: string;
  readonly batchId: string | null;
  /** Units dispatched but not found on receipt (positive). */
  readonly shortMilli: number;
  /** D-159 (Q-SER1): the serials of the missing units (serial-tracked products). */
  readonly serialNos?: readonly string[];
}

/**
 * Raises the pending `transit_loss` adjustment of a transfer received short (docs/07 §7.6), inside
 * the receipt's transaction. The receipt has already booked the full dispatched quantity into the
 * receiving branch; approving this adjustment writes the missing units off there, so every unit
 * that left the sender is accounted for by a movement.
 */
export async function raiseTransitLoss(
  tx: Tx,
  context: AuthedContext,
  input: {
    branchId: string;
    transferId: string;
    transferNumber: string;
    businessDate: string;
    lines: readonly TransitLossLine[];
  },
): Promise<{ id: string; number: string; valuePaisa: number }> {
  const id = newId();
  const costs = await ledger.lockVariants(
    tx,
    input.branchId,
    input.lines.map((line) => line.variantId),
  );
  const note = `Short on transfer ${input.transferNumber}`;
  const items = input.lines.map((line, index): NewAdjustmentItem => ({
    id: newId(),
    adjustmentId: id,
    lineNo: index + 1,
    variantId: line.variantId,
    locationId: line.locationId,
    batchId: line.batchId,
    qtyMilli: -line.shortMilli,
    unitCostPaisa: costs.get(line.variantId)?.avgCostPaisa ?? 0,
    note,
    serialNos: [...(line.serialNos ?? [])],
  }));
  const number = await issueNumber(tx, {
    branchId: input.branchId,
    docType: "adjustment",
    businessDate: input.businessDate,
  });
  const valuePaisa = itemValue(items);
  await adjustmentsRepository.insertAdjustment(
    tx,
    {
      id,
      branchId: input.branchId,
      number,
      reason: "transit_loss",
      status: "pending",
      businessDate: input.businessDate,
      notes: note,
      valuePaisa,
      requiresApproval: true,
      refType: "transfer",
      refId: input.transferId,
      createdBy: context.actor.id,
      submittedBy: context.actor.id,
      submittedAt: new Date(),
    },
    items,
  );
  await audit.record(tx, context, {
    action: "adjustment.submitted",
    entityType: "adjustment",
    entityId: id,
    branchId: input.branchId,
    after: {
      number,
      reason: "transit_loss",
      transferId: input.transferId,
      lines: items.length,
      valuePaisa,
    },
  });
  return { id, number, valuePaisa };
}
