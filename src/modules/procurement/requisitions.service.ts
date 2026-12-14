/**
 * Purchase requisitions (SRM-01). A branch drafts what it needs and sends it; someone with
 * `requisition.approve` approves each line (zero declines it) or rejects the lot. Approved lines
 * of one or more requisitions are put on draft purchase orders — one per branch and supplier,
 * quantities of a product added up — at the supplier's expected cost (D-134).
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  businessDateOf,
  type ConsolidationResultDto,
  type RequisitionDto,
  type approveRequisitionBodySchema,
  type consolidateRequisitionsBodySchema,
  type createRequisitionBodySchema,
  type requisitionListQuerySchema,
  type updateRequisitionBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { requisitionValuePaisa } from "../workflow/facts";
import * as workflow from "../workflow/workflow.service";
import { idTaken, invalidState } from "../inventory/doc-support";
import {
  assertBranchInScope,
  branchRefs,
  isBranchVisible,
  lineVariants,
  requireLineVariant,
  resolveBranchId,
} from "../inventory/scope";
import { issueNumber } from "../org/number-series.service";
import { checkLineVariants, supplierRefs, userRefs } from "../purchasing/common";
import * as purchaseOrders from "../purchasing/purchase-orders.service";
import * as repository from "./procurement.repository";
import type { RequisitionRow } from "./procurement.repository";
import { assertNotOwnDocument } from "../workflow/self-approval";

type ListQuery = z.output<typeof requisitionListQuerySchema>;

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

async function toDtos(
  database: DbOrTx,
  rows: readonly RequisitionRow[],
): Promise<RequisitionDto[]> {
  const items = await repository.requisitionItemsOf(
    database,
    rows.map((row) => row.id),
  );
  const variantIds = items.map((item) => item.variantId);
  const [branchMap, variantMap, user, orders, preferred] = await Promise.all([
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    lineVariants(database, variantIds),
    userRefs(
      database,
      rows.flatMap((row) => [row.requestedBy, row.decidedBy]),
    ),
    repository.orderNumbers(
      database,
      items.map((item) => item.purchaseOrderId),
    ),
    repository.preferredSuppliers(database, variantIds),
  ]);
  const suppliers = await supplierRefs(database, [...preferred.values()]);
  return rows.map((row) => {
    const branch = branchMap.get(row.branchId);
    const requestedBy = user(row.requestedBy);
    if (!branch || !requestedBy) throw notFound("Requisition");
    return {
      id: row.id,
      number: row.number,
      branch,
      status: row.status,
      neededBy: row.neededBy,
      note: row.note,
      lines: items
        .filter((item) => item.requisitionId === row.id)
        .map((item) => {
          const supplierId = preferred.get(item.variantId);
          return {
            id: item.id,
            lineNo: item.lineNo,
            variant: requireLineVariant(variantMap, item.variantId),
            qtyMilli: item.qtyMilli,
            approvedMilli: item.approvedMilli,
            note: item.note,
            purchaseOrder: item.purchaseOrderId
              ? { id: item.purchaseOrderId, number: orders.get(item.purchaseOrderId) ?? null }
              : null,
            preferredSupplier: supplierId ? (suppliers.get(supplierId) ?? null) : null,
          };
        }),
      requestedBy,
      submittedAt: row.submittedAt?.toISOString() ?? null,
      decidedAt: row.decidedAt?.toISOString() ?? null,
      decidedBy: user(row.decidedBy),
      decisionNote: row.decisionNote,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  });
}

async function reload(context: AuthedContext, id: string): Promise<RequisitionDto> {
  const row = await repository.findRequisition(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Requisition");
  const [dto] = await toDtos(db, [row]);
  if (!dto) throw notFound("Requisition");
  return dto;
}

async function lockVisible(tx: Tx, context: AuthedContext, id: string) {
  const row = await repository.lockRequisition(tx, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Requisition");
  assertBranchInScope(context, row.branchId);
  return row;
}

export async function list(
  context: AuthedContext,
  query: ListQuery,
): Promise<{ rows: RequisitionDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listRequisitions(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: await toDtos(db, result.rows), total: result.total };
}

export function get(context: AuthedContext, id: string): Promise<RequisitionDto> {
  return reload(context, id);
}

type Lines = z.output<typeof createRequisitionBodySchema>["lines"];

async function checkLines(database: DbOrTx, lines: Lines) {
  await checkLineVariants(
    database,
    lines.map((line) => ({ variantId: line.variantId, quantities: [line.qtyMilli] })),
    { purchasable: true },
  );
}

const itemRows = (requisitionId: string, lines: Lines) =>
  lines.map((line, index) => ({
    id: newId(),
    requisitionId,
    lineNo: index + 1,
    variantId: line.variantId,
    qtyMilli: line.qtyMilli,
    note: line.note,
  }));

/** Drafts a requisition for the acting branch. Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: z.output<typeof createRequisitionBodySchema>,
): Promise<{ requisition: RequisitionDto; created: boolean }> {
  const existing = await repository.findRequisition(db, body.id);
  if (existing) {
    if (!isBranchVisible(context, existing.branchId)) throw idTaken();
    return { requisition: await reload(context, body.id), created: false };
  }
  const branchId = resolveBranchId(context);
  await checkLines(db, body.lines);
  await db.transaction(async (tx) => {
    const number = await issueNumber(tx, {
      branchId,
      docType: "requisition",
      businessDate: businessDateOf(new Date()),
    });
    await repository.insertRequisition(
      tx,
      {
        id: body.id,
        number,
        branchId,
        status: "draft",
        neededBy: body.neededBy,
        note: body.note,
        requestedBy: context.actor.id,
      },
      itemRows(body.id, body.lines),
    );
    await audit.record(tx, context, {
      action: "requisition.created",
      entityType: "requisition",
      entityId: body.id,
      branchId,
      after: { number, lines: body.lines.length, neededBy: body.neededBy },
    });
  });
  return { requisition: await reload(context, body.id), created: true };
}

/** WFL-01: what the approval rules see of a requisition (its value at average cost). */
async function requisitionGateInput(
  tx: Tx,
  row: { id: string; branchId: string; number: string | null; requestedBy: string },
): Promise<workflow.GateInput> {
  const items = await repository.requisitionItemsOf(tx, [row.id]);
  return {
    docType: "requisition",
    refId: row.id,
    branchId: row.branchId,
    amountPaisa: await requisitionValuePaisa(tx, row.branchId, items),
    summary: `Requisition ${row.number ?? ""}`.trim(),
    requestedBy: row.requestedBy,
    excludedUserIds: [row.requestedBy],
  };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateRequisitionBodySchema>,
): Promise<RequisitionDto> {
  if (body.lines) await checkLines(db, body.lines);
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    if (row.status !== "draft") throw invalidState("Only a draft can be changed", row.status);
    if (body.ifUnmodifiedSince && row.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)) {
      throw conflictError(
        CONFLICT_REASONS.STALE,
        "Someone else changed this requisition. Reload and try again.",
      );
    }
    if (body.lines) await repository.replaceRequisitionItems(tx, id, itemRows(id, body.lines));
    await repository.updateRequisition(tx, id, {
      ...(body.neededBy !== undefined ? { neededBy: body.neededBy } : {}),
      ...(body.note !== undefined ? { note: body.note } : {}),
    });
    await audit.record(tx, context, {
      action: "requisition.updated",
      entityType: "requisition",
      entityId: id,
      branchId: row.branchId,
      after: { neededBy: body.neededBy, note: body.note, lines: body.lines?.length },
    });
  });
  return reload(context, id);
}

export async function submit(context: AuthedContext, id: string): Promise<RequisitionDto> {
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    if (row.status === "submitted") return;
    if (row.status !== "draft") throw invalidState("Only a draft can be sent", row.status);
    await repository.updateRequisition(tx, id, { status: "submitted", submittedAt: new Date() });
    await workflow.sync(tx, context, await requisitionGateInput(tx, row));
    await audit.record(tx, context, {
      action: "requisition.submitted",
      entityType: "requisition",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: { status: "submitted" },
    });
  });
  return reload(context, id);
}

/** Approves each line (zero declines it); someone other than the requester decides. */
export async function approve(
  context: AuthedContext,
  id: string,
  body: z.output<typeof approveRequisitionBodySchema>,
): Promise<RequisitionDto> {
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    if (row.status !== "submitted")
      throw invalidState("Only a sent requisition can be approved", row.status);
    await assertNotOwnDocument(tx, context, {
      makers: [row.requestedBy],
      rule: BUSINESS_RULES.SELF_APPROVAL,
      message: "Someone other than the requester approves a requisition",
      entityType: "requisition",
      entityId: id,
      branchId: row.branchId,
    });
    const items = await repository.requisitionItemsOf(tx, [id]);
    const given = new Map(body.lines.map((line) => [line.itemId, line.approvedMilli]));
    for (const [index, line] of body.lines.entries()) {
      const item = items.find((candidate) => candidate.id === line.itemId);
      if (!item) throw invalid(`lines.${index}.itemId`, "This line is not on the requisition");
      if (line.approvedMilli > item.qtyMilli) {
        throw invalid(`lines.${index}.approvedMilli`, "More than was asked for");
      }
    }
    if (items.some((item) => !given.has(item.id))) {
      throw invalid("lines", "Every line needs an approved quantity");
    }
    if (items.every((item) => (given.get(item.id) ?? 0) === 0)) {
      throw invalid("lines", "Nothing is approved; reject it instead");
    }
    // WFL-01 (D-164): more levels may be needed; the quantities apply at the last one.
    const gated = await workflow.gate(tx, context, await requisitionGateInput(tx, row), body.note);
    if (!gated.complete) return;
    for (const item of items) {
      await repository.updateRequisitionItem(tx, item.id, {
        approvedMilli: given.get(item.id) ?? 0,
      });
    }
    await repository.updateRequisition(tx, id, {
      status: "approved",
      decidedAt: new Date(),
      decidedBy: context.actor.id,
      decisionNote: body.note,
    });
    await audit.record(tx, context, {
      action: "requisition.approved",
      entityType: "requisition",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: {
        status: "approved",
        approvedLines: items.filter((item) => (given.get(item.id) ?? 0) > 0).length,
        declinedLines: items.filter((item) => (given.get(item.id) ?? 0) === 0).length,
      },
      reason: body.note,
    });
  });
  return reload(context, id);
}

export async function reject(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<RequisitionDto> {
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    if (row.status !== "submitted")
      throw invalidState("Only a sent requisition can be rejected", row.status);
    await repository.updateRequisition(tx, id, {
      status: "rejected",
      decidedAt: new Date(),
      decidedBy: context.actor.id,
      decisionNote: reason,
    });
    await workflow.recordRejection(tx, context, "requisition", id, reason);
    await audit.record(tx, context, {
      action: "requisition.rejected",
      entityType: "requisition",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: { status: "rejected" },
      reason,
    });
  });
  return reload(context, id);
}

export async function cancel(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<RequisitionDto> {
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    const items = await repository.requisitionItemsOf(tx, [id]);
    const ordered = items.some((item) => item.purchaseOrderId !== null);
    if (!["draft", "submitted", "approved"].includes(row.status) || ordered) {
      throw invalidState(
        ordered
          ? "Lines of this requisition are already on purchase orders"
          : `This requisition is ${row.status}`,
        row.status,
      );
    }
    await repository.updateRequisition(tx, id, { status: "cancelled" });
    await workflow.withdraw(tx, context, "requisition", id, "The requisition was cancelled");
    await audit.record(tx, context, {
      action: "requisition.cancelled",
      entityType: "requisition",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: { status: "cancelled" },
      reason,
    });
  });
  return reload(context, id);
}

/** SRM-01: approved, not yet ordered lines of the requisitions onto draft purchase orders. */
export async function consolidate(
  context: AuthedContext,
  body: z.output<typeof consolidateRequisitionsBodySchema>,
): Promise<ConsolidationResultDto> {
  const created = await db.transaction(async (tx) => {
    const rows: RequisitionRow[] = [];
    for (const [index, id] of body.requisitionIds.entries()) {
      const row = await repository.lockRequisition(tx, id);
      if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Requisition");
      assertBranchInScope(context, row.branchId);
      if (row.status !== "approved") {
        throw invalid(
          `requisitionIds.${index}`,
          `Requisition ${row.number ?? ""} is ${row.status}, not approved`,
        );
      }
      rows.push(row);
    }
    const items = (await repository.requisitionItemsOf(tx, body.requisitionIds)).filter(
      (item) => (item.approvedMilli ?? 0) > 0 && item.purchaseOrderId === null,
    );
    if (items.length === 0) {
      throw ruleError(BUSINESS_RULES.NOTHING_TO_ORDER, "Every approved line is already ordered");
    }
    const variantIds = [...new Set(items.map((item) => item.variantId))];
    const chosen = new Map(body.suppliers.map((entry) => [entry.variantId, entry.supplierId]));
    const preferred = await repository.preferredSuppliers(tx, variantIds);
    const variants = await lineVariants(tx, variantIds);
    const branchOf = new Map(rows.map((row) => [row.id, row.branchId]));
    // branch → supplier → variant → { qty, items }
    const groups = new Map<string, Map<string, Map<string, { qty: number; itemIds: string[] }>>>();
    for (const item of items) {
      const supplierId = chosen.get(item.variantId) ?? preferred.get(item.variantId);
      if (!supplierId) {
        throw ruleError(
          BUSINESS_RULES.SUPPLIER_NOT_CHOSEN,
          `${requireLineVariant(variants, item.variantId).sku} has no preferred supplier; choose one`,
          { variantId: item.variantId },
        );
      }
      const branchId = branchOf.get(item.requisitionId) ?? "";
      const bySupplier = groups.get(branchId) ?? new Map();
      const byVariant = bySupplier.get(supplierId) ?? new Map();
      const entry = byVariant.get(item.variantId) ?? { qty: 0, itemIds: [] };
      entry.qty += item.approvedMilli ?? 0;
      entry.itemIds.push(item.id);
      byVariant.set(item.variantId, entry);
      bySupplier.set(supplierId, byVariant);
      groups.set(branchId, bySupplier);
    }
    const given = new Map(
      body.costs.map((entry) => [`${entry.supplierId}:${entry.variantId}`, entry.costPaisa]),
    );
    const today = businessDateOf(new Date());
    const out: {
      id: string;
      branchId: string;
      supplierId: string;
      lines: number;
      totalPaisa: number;
    }[] = [];
    for (const [branchId, bySupplier] of groups) {
      for (const [supplierId, byVariant] of bySupplier) {
        const expected = await repository.expectedCosts(
          tx,
          supplierId,
          [...byVariant.keys()],
          today,
        );
        const lines = [...byVariant].map(([variantId, entry]) => {
          const cost =
            given.get(`${supplierId}:${variantId}`) ?? expected.get(variantId)?.costPaisa;
          if (cost === undefined) {
            throw ruleError(
              BUSINESS_RULES.COST_UNKNOWN,
              `No cost is known for ${requireLineVariant(variants, variantId).sku} from this supplier; give one`,
              { supplierId, variantId },
            );
          }
          return {
            variantId,
            qtyMilli: entry.qty,
            costPaisa: cost,
            packId: null,
            notes: null,
          };
        });
        const orderId = newId();
        const orderRow = await purchaseOrders.createIn(tx, context, {
          id: orderId,
          branchId,
          supplierId,
          expectedDate: body.expectedDate,
          notes: `From requisitions ${rows
            .filter((row) => row.branchId === branchId)
            .map((row) => row.number ?? "")
            .join(", ")}`.slice(0, 2000),
          lines,
        });
        for (const entry of byVariant.values()) {
          for (const itemId of entry.itemIds) {
            await repository.updateRequisitionItem(tx, itemId, { purchaseOrderId: orderId });
          }
        }
        out.push({
          id: orderId,
          branchId,
          supplierId,
          lines: lines.length,
          totalPaisa: orderRow.totalPaisa,
        });
      }
    }
    // A requisition whose approved lines are all on orders is ordered.
    const after = await repository.requisitionItemsOf(tx, body.requisitionIds);
    for (const row of rows) {
      const open = after.filter(
        (item) =>
          item.requisitionId === row.id &&
          (item.approvedMilli ?? 0) > 0 &&
          item.purchaseOrderId === null,
      );
      if (open.length === 0) await repository.updateRequisition(tx, row.id, { status: "ordered" });
    }
    await audit.record(tx, context, {
      action: "requisition.consolidated",
      entityType: "requisition",
      entityId: body.requisitionIds[0] ?? "",
      branchId: rows[0]?.branchId ?? null,
      after: {
        requisitions: rows.map((row) => row.number),
        purchaseOrders: out.map((order) => order.id),
      },
    });
    return out;
  });
  const [branchMap, supplierMap] = await Promise.all([
    branchRefs(
      db,
      created.map((order) => order.branchId),
    ),
    supplierRefs(
      db,
      created.map((order) => order.supplierId),
    ),
  ]);
  const requisitionRows = await Promise.all(
    body.requisitionIds.map((id) => repository.findRequisition(db, id)),
  );
  return {
    purchaseOrders: created.map((order) => {
      const branch = branchMap.get(order.branchId);
      const supplier = supplierMap.get(order.supplierId);
      if (!branch || !supplier) throw notFound("Purchase order");
      return {
        id: order.id,
        branch,
        supplier,
        lineCount: order.lines,
        totalPaisa: order.totalPaisa,
      };
    }),
    requisitions: await toDtos(
      db,
      requisitionRows.filter((row): row is RequisitionRow => row !== undefined),
    ),
  };
}
