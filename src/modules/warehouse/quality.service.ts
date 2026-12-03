/**
 * Quality checks on receipt (WMS-09). Part or all of a posted receipt line is accepted (recorded
 * only), rejected (moved to the damaged-goods location, ready for a return to the supplier) or
 * quarantined (moved to the branch's quarantine location, never sellable) until someone with
 * `quality.release` releases it back to stock or to damaged goods. Each move is a stock
 * relocation, so branch stock and cost do not change.
 */
import {
  businessDateOf,
  BUSINESS_RULES,
  CONFLICT_REASONS,
  formatQty,
  milliQty,
  type QualityCheckDto,
  type QualityResult,
  type ReceiptQualityDto,
  type createQualityCheckBodySchema,
  type qualityCheckListQuerySchema,
  type releaseQualityCheckBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as returnsRepository from "../sales/returns.repository";
import {
  assertBranchInScope,
  branchRefs,
  isBranchVisible,
  lineVariants,
  requireLineVariant,
} from "../inventory/scope";
import * as ledger from "../inventory/stock-ledger.service";
import { batchRef } from "./bins.service";
import * as putaway from "./putaway.service";
import * as repository from "./warehouse.repository";
import type { QualityCheckRow } from "./warehouse.repository";

type ListQuery = z.output<typeof qualityCheckListQuerySchema>;

const QUARANTINE_CODE = "QUAR";

async function toDtos(
  database: DbOrTx,
  rows: readonly QualityCheckRow[],
): Promise<QualityCheckDto[]> {
  const [branchMap, lines, people] = await Promise.all([
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    repository.receiptLines(
      database,
      rows.map((row) => row.goodsReceiptItemId),
    ),
    repository.userRefs(
      database,
      rows.flatMap((row) => [row.checkedBy, row.releasedBy]),
    ),
  ]);
  const items = await Promise.all(
    [...new Set(rows.map((row) => row.goodsReceiptItemId))].map((id) =>
      repository.findReceiptItem(database, id),
    ),
  );
  const itemMap = new Map(
    items.flatMap((found) => (found ? [[found.item.id, found.item] as const] : [])),
  );
  const [variantMap, batchMap] = await Promise.all([
    lineVariants(
      database,
      [...itemMap.values()].map((item) => item.variantId),
    ),
    repository.batchRefs(
      database,
      [...itemMap.values()].map((item) => item.batchId),
    ),
  ]);
  return rows.map((row) => {
    const branch = branchMap.get(row.branchId);
    const line = lines.get(row.goodsReceiptItemId);
    const item = itemMap.get(row.goodsReceiptItemId);
    const checkedBy = people.get(row.checkedBy);
    if (!branch || !line || !item || !checkedBy) throw notFound("Quality check");
    return {
      id: row.id,
      branch,
      goodsReceipt: { id: line.receiptId, number: line.number },
      goodsReceiptItemId: row.goodsReceiptItemId,
      lineNo: line.lineNo,
      variant: requireLineVariant(variantMap, item.variantId),
      batch: batchRef(batchMap, item.batchId),
      result: row.result,
      qtyMilli: row.qtyMilli,
      reason: row.reason,
      checkedAt: row.checkedAt.toISOString(),
      checkedBy,
      releasedAt: row.releasedAt?.toISOString() ?? null,
      releasedBy: row.releasedBy ? (people.get(row.releasedBy) ?? null) : null,
      releaseNote: row.releaseNote,
      releasedTo: row.releasedTo,
    };
  });
}

async function toDto(database: DbOrTx, row: QualityCheckRow): Promise<QualityCheckDto> {
  const [dto] = await toDtos(database, [row]);
  if (!dto) throw notFound("Quality check");
  return dto;
}

async function loadVisible(context: AuthedContext, id: string): Promise<QualityCheckRow> {
  const row = await repository.findQualityCheck(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Quality check");
  return row;
}

export async function list(
  context: AuthedContext,
  query: ListQuery,
): Promise<{ rows: QualityCheckDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listQualityChecks(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, direction: sort.direction },
  );
  return { rows: await toDtos(db, result.rows), total: result.total };
}

export async function get(context: AuthedContext, id: string): Promise<QualityCheckDto> {
  return toDto(db, await loadVisible(context, id));
}

/** The branch's quarantine location, created (`QUAR`, not sellable) the first time it is needed. */
async function quarantineLocation(tx: Tx, context: AuthedContext, branchId: string) {
  const existing = await repository.quarantineLocation(tx, branchId);
  if (existing) return existing;
  const sameCode = await repository.findLocationByCode(tx, branchId, QUARANTINE_CODE);
  if (sameCode) {
    throw ruleError(
      BUSINESS_RULES.LOCATION_INACTIVE,
      `The branch has no active quarantine location, and code ${QUARANTINE_CODE} is taken: add or reactivate one`,
      { locationId: sameCode.id },
    );
  }
  const now = new Date();
  const created = await repository.insertLocation(tx, {
    id: newId(),
    branchId,
    code: QUARANTINE_CODE,
    name: "Quarantine",
    type: "quarantine",
    isSellable: false,
    isDefault: false,
    createdAt: now,
    updatedAt: now,
    createdBy: context.actor.id,
    updatedBy: context.actor.id,
  });
  if (!created) throw new AppError("INTERNAL", "quarantine location insert returned nothing");
  await audit.record(tx, context, {
    action: "location.created",
    entityType: "location",
    entityId: created.id,
    branchId,
    after: { code: created.code, name: created.name, type: created.type, isSellable: false },
  });
  return created;
}

async function damagedLocation(tx: Tx, branchId: string) {
  const damaged = await returnsRepository.damagedLocation(tx, branchId);
  if (!damaged) {
    throw ruleError(
      BUSINESS_RULES.LOCATION_INACTIVE,
      "The branch has no active damaged-goods location",
    );
  }
  return damaged;
}

/**
 * Records a quality check of a posted receipt line (WMS-09). The units checked over all checks of
 * a line never exceed what the line brought in. Idempotent on `id`.
 */
export async function create(
  context: AuthedContext,
  body: z.output<typeof createQualityCheckBodySchema>,
): Promise<{ check: QualityCheckDto; created: boolean }> {
  const existing = await repository.findQualityCheck(db, body.id);
  if (existing) {
    if (
      existing.goodsReceiptItemId !== body.goodsReceiptItemId ||
      existing.result !== body.result ||
      existing.qtyMilli !== body.qtyMilli
    ) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different check already has this id");
    }
    if (!isBranchVisible(context, existing.branchId)) throw notFound("Quality check");
    return { check: await toDto(db, existing), created: false };
  }
  const found = await repository.findReceiptItem(db, body.goodsReceiptItemId);
  if (!found || !isBranchVisible(context, found.receipt.branchId)) throw notFound("Receipt line");
  const { item, receipt } = found;
  assertBranchInScope(context, receipt.branchId);
  if (receipt.status !== "posted") {
    throw ruleError(BUSINESS_RULES.RECEIPT_NOT_POSTED, "Post the receipt before checking it");
  }
  const row = await db.transaction((tx) =>
    recordQualityCheck(tx, context, {
      id: body.id,
      itemId: item.id,
      result: body.result,
      qtyMilli: body.qtyMilli,
      reason: body.reason,
    }),
  );
  return { check: await toDto(db, row), created: true };
}

/**
 * Ends a quarantine (WMS-09): the units go back to the receiving location (with a put-away task
 * when it has bins) or to damaged goods.
 */
export async function release(
  context: AuthedContext,
  id: string,
  body: z.output<typeof releaseQualityCheckBodySchema>,
): Promise<QualityCheckDto> {
  const visible = await loadVisible(context, id);
  assertBranchInScope(context, visible.branchId);
  const found = await repository.findReceiptItem(db, visible.goodsReceiptItemId);
  if (!found) throw notFound("Receipt line");
  const { item, receipt } = found;
  const row = await db.transaction(async (tx) => {
    await ledger.lockVariants(tx, visible.branchId, [item.variantId]);
    const check = await repository.lockQualityCheck(tx, id);
    if (!check) throw notFound("Quality check");
    if (check.result !== "quarantine" || check.releasedAt !== null) {
      throw ruleError(
        BUSINESS_RULES.QUALITY_NOT_RELEASABLE,
        check.result !== "quarantine"
          ? "Only quarantined goods can be released"
          : "These goods were already released",
      );
    }
    const from = await quarantineLocation(tx, context, check.branchId);
    const target =
      body.to === "stock" ? { id: receipt.locationId } : await damagedLocation(tx, check.branchId);
    const now = new Date();
    await ledger.relocate(tx, context, {
      branchId: check.branchId,
      fromLocationId: from.id,
      toLocationId: target.id,
      variantId: item.variantId,
      qtyMilli: check.qtyMilli,
      batchId: item.batchId,
      ref: {
        refType: "quality_release",
        refId: check.id,
        businessDate: businessDateOf(now),
        note: body.note,
      },
    });
    const task =
      body.to === "stock"
        ? await putaway.openTask(tx, context, {
            branchId: check.branchId,
            locationId: receipt.locationId,
            variantId: item.variantId,
            batchId: item.batchId,
            qtyMilli: check.qtyMilli,
            refType: "quality_release",
            refId: check.id,
          })
        : null;
    const released = await repository.updateQualityCheck(tx, id, {
      releasedAt: now,
      releasedBy: context.actor.id,
      releaseNote: body.note,
      releasedTo: body.to,
    });
    await audit.record(tx, context, {
      action: "quality.released",
      entityType: "quality_check",
      entityId: id,
      branchId: check.branchId,
      before: { result: check.result, released: false },
      after: {
        released: true,
        to: body.to,
        qtyMilli: check.qtyMilli,
        putawayTaskId: task?.id ?? null,
      },
      reason: body.note,
    });
    return released;
  });
  return toDto(db, row);
}

/** How much of each line of a posted receipt has been checked, and with what result. */
export async function receiptSummary(
  context: AuthedContext,
  goodsReceiptId: string,
): Promise<ReceiptQualityDto> {
  const receipt = await repository.findReceipt(db, goodsReceiptId);
  if (!receipt || !isBranchVisible(context, receipt.branchId)) throw notFound("Goods receipt");
  const items = await repository.receiptItems(db, receipt.id);
  const [totals, variantMap] = await Promise.all([
    repository.checkedTotals(
      db,
      items.map((item) => item.id),
    ),
    lineVariants(
      db,
      items.map((item) => item.variantId),
    ),
  ]);
  const zero: Record<QualityResult, number> = { accept: 0, reject: 0, quarantine: 0 };
  return {
    goodsReceipt: { id: receipt.id, number: receipt.number },
    lines: items.map((item) => {
      const line = totals.get(item.id) ?? zero;
      const received = item.qtyMilli + item.freeQtyMilli;
      return {
        goodsReceiptItemId: item.id,
        lineNo: item.lineNo,
        variant: requireLineVariant(variantMap, item.variantId),
        receivedMilli: received,
        acceptedMilli: line.accept,
        rejectedMilli: line.reject,
        quarantinedMilli: line.quarantine,
        uncheckedMilli: received - line.accept - line.reject - line.quarantine,
      };
    }),
  };
}

/**
 * Records a check of a posted receipt line inside the caller's transaction (WMS-09): rejected
 * goods move to damaged, quarantined goods to the quarantine location. Also used when posting a
 * receipt quarantines lines whose label is not compliant (PUR-12).
 */
export async function recordQualityCheck(
  tx: Tx,
  context: AuthedContext,
  body: {
    readonly id: string;
    readonly itemId: string;
    readonly result: "accept" | "reject" | "quarantine";
    readonly qtyMilli: number;
    readonly reason: string | null;
  },
) {
  const found = await repository.findReceiptItem(tx, body.itemId);
  if (!found) throw notFound("Receipt line");
  const { item, receipt } = found;
  await ledger.lockVariants(tx, receipt.branchId, [item.variantId]);
  await repository.lockReceiptItem(tx, item.id);
  const received = item.qtyMilli + item.freeQtyMilli;
  const totals = (await repository.checkedTotals(tx, [item.id])).get(item.id);
  const checked = totals ? totals.accept + totals.reject + totals.quarantine : 0;
  if (checked + body.qtyMilli > received) {
    throw ruleError(
      BUSINESS_RULES.QUALITY_QTY_EXCEEDED,
      `Only ${formatQty(milliQty(received - checked))} of line ${item.lineNo} is left to check`,
      { receivedMilli: received, checkedMilli: checked },
    );
  }
  const now = new Date();
  const check = await repository.insertQualityCheck(tx, {
    id: body.id,
    branchId: receipt.branchId,
    goodsReceiptItemId: item.id,
    result: body.result,
    qtyMilli: body.qtyMilli,
    reason: body.reason,
    checkedAt: now,
    checkedBy: context.actor.id,
  });
  let movedTo: string | null = null;
  if (body.result !== "accept") {
    const target =
      body.result === "reject"
        ? await damagedLocation(tx, receipt.branchId)
        : await quarantineLocation(tx, context, receipt.branchId);
    await ledger.relocate(tx, context, {
      branchId: receipt.branchId,
      fromLocationId: receipt.locationId,
      toLocationId: target.id,
      variantId: item.variantId,
      qtyMilli: body.qtyMilli,
      batchId: item.batchId,
      ref: {
        refType: "quality_check",
        refId: check.id,
        businessDate: businessDateOf(now),
        note: `${body.result === "reject" ? "Rejected" : "Quarantined"} on receipt ${receipt.number ?? ""}`.trim(),
      },
    });
    await putaway.reduceForReceiptItem(tx, item.id, body.qtyMilli);
    movedTo = target.code;
  }
  await audit.record(tx, context, {
    action: "quality.checked",
    entityType: "quality_check",
    entityId: check.id,
    branchId: receipt.branchId,
    after: {
      goodsReceiptId: receipt.id,
      lineNo: item.lineNo,
      result: check.result,
      qtyMilli: check.qtyMilli,
      reason: check.reason,
      movedTo,
    },
  });
  return check;
}
