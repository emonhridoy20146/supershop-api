/**
 * Purchase orders (PUR-03): draft → approved → partial → received, or closed / cancelled.
 * The number is issued at approval (D-042). An order has no effect on stock or money; goods
 * receipts against it raise `received_milli` through `applyReceipt()`.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  BUSINESS_RULES,
  businessDateOf,
  CONFLICT_REASONS,
  formatQty,
  milliQty,
  roundOrderQty,
  type PurchaseOrderWarningDto,
  type PurchaseOrderDto,
  type SupplierResponseDto,
  type PurchaseOrderLineDto,
  type PurchaseOrderListItemDto,
  type PurchaseOrderStatus,
} from "@supershop/shared";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext, RequestContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { purchaseOrderMarginBp } from "../workflow/facts";
import * as workflow from "../workflow/workflow.service";
import {
  assertBranchInScope,
  branchRef,
  isBranchVisible,
  lineVariants,
  requireLineVariant,
  resolveBranchId,
} from "../inventory/scope";
import { issueNumber } from "../org/number-series.service";
import { findBranch } from "../org/branches.repository";
import { findBusiness } from "../org/business.repository";
import { orderTermsOf } from "../suppliers/supplier-products.service";
import { findSupplier } from "../suppliers/suppliers.repository";
import { requireActiveSupplier } from "../suppliers/suppliers.service";
import {
  assertNotStale,
  canSeeCost,
  checkLineVariants,
  lineError,
  listBranchScope,
  requireRef,
  resolveLineCost,
  sumPaisa,
  supplierRefs,
  userRefs,
} from "./common";
import type { PurchaseOrderDocument } from "./purchase-order-pdf";
import * as openToBuy from "./open-to-buy.service";
import * as ordersRepository from "./purchase-orders.repository";
import type { PurchaseOrderItemRow, PurchaseOrderRow } from "./purchase-orders.repository";
import { sellerIdentity } from "../org/seller-identity";
import { assertNotOwnDocument } from "../workflow/self-approval";

export interface OrderLineInput {
  readonly variantId: string;
  readonly qtyMilli: number;
  readonly costPaisa?: number | undefined;
  readonly lineTotalPaisa?: number | undefined;
  readonly packId: string | null;
  readonly notes: string | null;
}

/** The link a supplier opens without signing in. The token is shown once and never stored. */
export interface PurchaseOrderShareDto {
  readonly token: string;
  readonly path: string;
  readonly pdfPath: string;
  readonly expiresAt: string;
}

/** The order as the supplier sees it through a share link. */
export interface PublicPurchaseOrderDto extends PurchaseOrderDocument {
  readonly linkExpiresAt: string;
}

const PUBLIC_PATH = "/api/v1/public/purchase-orders";

function invalidState(message: string, status: PurchaseOrderStatus) {
  return conflictError(CONFLICT_REASONS.INVALID_STATE, message, { status });
}

async function buildItems(
  database: DbOrTx,
  orderId: string,
  lines: readonly OrderLineInput[],
  now: Date,
) {
  await checkLineVariants(
    database,
    lines.map((line) => ({ variantId: line.variantId, quantities: [line.qtyMilli] })),
    { purchasable: true },
  );
  const packs = await ordersRepository.packsById(
    database,
    lines.flatMap((line) => (line.packId ? [line.packId] : [])),
  );
  return lines.map((line, index) => {
    if (line.packId) {
      const pack = packs.get(line.packId);
      if (!pack || pack.variantId !== line.variantId || !pack.isActive) {
        throw lineError(index, "packId", "This pack does not belong to the product");
      }
    }
    const cost = resolveLineCost(index, line);
    return {
      id: newId(),
      purchaseOrderId: orderId,
      lineNo: index + 1,
      variantId: line.variantId,
      packId: line.packId,
      qtyMilli: line.qtyMilli,
      costPaisa: cost.costPaisa,
      lineTotalPaisa: cost.lineTotalPaisa,
      notes: line.notes,
      createdAt: now,
      updatedAt: now,
    };
  });
}

function snapshot(row: PurchaseOrderRow, lineCount: number) {
  return {
    number: row.number,
    status: row.status,
    supplierId: row.supplierId,
    orderDate: row.orderDate,
    expectedDate: row.expectedDate,
    totalPaisa: row.totalPaisa,
    lines: lineCount,
  };
}

/**
 * Lines that break the supplier's terms (PUR-10): below the minimum order, or not in whole packs
 * of the supplier's pack. Each carries the quantity the supplier would accept.
 */
async function orderWarnings(
  database: DbOrTx,
  supplierId: string,
  items: readonly Pick<PurchaseOrderItemRow, "lineNo" | "variantId" | "qtyMilli">[],
): Promise<PurchaseOrderWarningDto[]> {
  const terms = await orderTermsOf(
    database,
    supplierId,
    items.map((item) => item.variantId),
  );
  const warnings: PurchaseOrderWarningDto[] = [];
  for (const item of items) {
    const term = terms.get(item.variantId);
    if (!term) continue;
    const suggestedQtyMilli = roundOrderQty(item.qtyMilli, term);
    if (suggestedQtyMilli === item.qtyMilli) continue;
    const base = {
      lineNo: item.lineNo,
      variantId: item.variantId,
      qtyMilli: item.qtyMilli,
      suggestedQtyMilli,
      minOrderMilli: term.minOrderMilli,
      packMilli: term.packMilli,
    };
    if (term.minOrderMilli !== null && item.qtyMilli < term.minOrderMilli) {
      warnings.push({
        ...base,
        kind: "below_min_order",
        message: `Line ${item.lineNo} is below the supplier's minimum order of ${formatQty(milliQty(term.minOrderMilli))}`,
      });
    } else {
      warnings.push({
        ...base,
        kind: "not_whole_packs",
        message: `Line ${item.lineNo} is not in whole ${term.packUnitCode ?? "pack"}s of ${formatQty(milliQty(term.packMilli ?? 0))}`,
      });
    }
  }
  return warnings;
}

async function loadVisible(context: AuthedContext, id: string): Promise<PurchaseOrderRow> {
  const row = await ordersRepository.findOrder(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Purchase order");
  return row;
}

/** Locks an order the actor may see; state changes decide on the locked row. */
async function lockVisible(tx: Tx, context: AuthedContext, id: string): Promise<PurchaseOrderRow> {
  const row = await ordersRepository.lockOrder(tx, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Purchase order");
  return row;
}

async function toDto(context: AuthedContext, row: PurchaseOrderRow): Promise<PurchaseOrderDto> {
  const items = await ordersRepository.orderItems(db, row.id);
  const [branch, suppliers, variants, packs, receipts, userRef, warnings] = await Promise.all([
    branchRef(db, row.branchId),
    supplierRefs(db, [row.supplierId]),
    lineVariants(
      db,
      items.map((item) => item.variantId),
    ),
    ordersRepository.packsById(
      db,
      items.flatMap((item) => (item.packId ? [item.packId] : [])),
    ),
    ordersRepository.receiptsOfOrder(db, row.id),
    userRefs(db, [row.createdBy, row.approvedBy, row.cancelledBy, row.closedBy]),
    row.status === "draft" ? orderWarnings(db, row.supplierId, items) : [],
  ]);
  const withCost = canSeeCost(context);
  const lines = items.map((item): PurchaseOrderLineDto => {
    const pack = item.packId ? packs.get(item.packId) : undefined;
    return {
      id: item.id,
      lineNo: item.lineNo,
      variant: requireLineVariant(variants, item.variantId),
      pack: pack ? { id: pack.id, unitCode: pack.unitCode, factorMilli: pack.factorMilli } : null,
      qtyMilli: item.qtyMilli,
      receivedMilli: item.receivedMilli,
      ...(withCost ? { costPaisa: item.costPaisa, lineTotalPaisa: item.lineTotalPaisa } : {}),
      notes: item.notes,
    };
  });
  return {
    id: row.id,
    number: row.number,
    status: row.status,
    branch,
    supplier: requireRef(suppliers, row.supplierId, "Supplier"),
    orderDate: row.orderDate,
    expectedDate: row.expectedDate,
    lineCount: lines.length,
    ...(withCost ? { totalPaisa: row.totalPaisa, subtotalPaisa: row.subtotalPaisa } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    notes: row.notes,
    lines,
    receipts,
    createdBy: userRef(row.createdBy),
    approvedBy: userRef(row.approvedBy),
    approvedAt: row.approvedAt?.toISOString() ?? null,
    cancelledBy: userRef(row.cancelledBy),
    cancelledAt: row.cancelledAt?.toISOString() ?? null,
    cancelReason: row.cancelReason,
    closedBy: userRef(row.closedBy),
    closedAt: row.closedAt?.toISOString() ?? null,
    closeReason: row.closeReason,
    shareExpiresAt: row.shareExpiresAt?.toISOString() ?? null,
    warnings,
    supplierResponse: await supplierResponseOf(db, row, items),
  };
}

/** SRM-08: the supplier's answer to an order, with its proposed lines numbered. */
export async function supplierResponseOf(
  database: DbOrTx,
  row: Pick<
    PurchaseOrderRow,
    | "supplierResponse"
    | "supplierResponseNote"
    | "supplierProposal"
    | "supplierRespondedAt"
    | "supplierRespondedBy"
  >,
  items: readonly Pick<PurchaseOrderItemRow, "id" | "lineNo">[],
): Promise<SupplierResponseDto | null> {
  if (!row.supplierResponse || !row.supplierRespondedAt) return null;
  const who = await userRefs(database, [row.supplierRespondedBy]);
  const lineNo = new Map(items.map((item) => [item.id, item.lineNo]));
  return {
    response: row.supplierResponse,
    note: row.supplierResponseNote,
    proposal: row.supplierProposal
      ? {
          expectedDate: row.supplierProposal.expectedDate,
          lines: row.supplierProposal.lines.map((line) => ({
            ...line,
            lineNo: lineNo.get(line.itemId) ?? 0,
          })),
        }
      : null,
    respondedAt: row.supplierRespondedAt.toISOString(),
    respondedBy: who(row.supplierRespondedBy)?.name ?? "Supplier",
  };
}

export async function list(
  context: AuthedContext,
  query: ordersRepository.OrderListPage &
    Omit<ordersRepository.OrderListFilters, "branchIds"> & { branchId?: string | undefined },
): Promise<{ rows: PurchaseOrderListItemDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { rows, total } = await ordersRepository.listOrders(
    db,
    { ...query, branchIds: listBranchScope(context, query.branchId) },
    query,
  );
  const withCost = canSeeCost(context);
  return {
    total,
    rows: rows.map(({ order, supplier, branch, lineCount }) => ({
      id: order.id,
      number: order.number,
      status: order.status,
      branch,
      supplier,
      orderDate: order.orderDate,
      expectedDate: order.expectedDate,
      lineCount,
      ...(withCost ? { totalPaisa: order.totalPaisa } : {}),
      createdAt: order.createdAt.toISOString(),
      updatedAt: order.updatedAt.toISOString(),
    })),
  };
}

export async function get(context: AuthedContext, id: string): Promise<PurchaseOrderDto> {
  return toDto(context, await loadVisible(context, id));
}

/** Creates a draft order in the acting branch. Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: {
    id: string;
    supplierId: string;
    expectedDate: string | null;
    notes: string | null;
    lines: readonly OrderLineInput[];
  },
): Promise<{ order: PurchaseOrderDto; created: boolean }> {
  const branchId = resolveBranchId(context);
  const existing = await ordersRepository.findOrder(db, body.id);
  if (existing) {
    if (!isBranchVisible(context, existing.branchId)) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "Another document already has this id");
    }
    return { order: await toDto(context, existing), created: false };
  }
  const row = await db.transaction((tx) => createIn(tx, context, { ...body, branchId }));
  return { order: await toDto(context, row), created: true };
}

/**
 * Drafts a purchase order inside the caller's transaction (requisitions and RFQ awards, SRM-01/02).
 */
export async function createIn(
  tx: Tx,
  context: AuthedContext,
  body: {
    id: string;
    branchId: string;
    supplierId: string;
    expectedDate: string | null;
    notes: string | null;
    lines: readonly OrderLineInput[];
  },
): Promise<PurchaseOrderRow> {
  await requireActiveSupplier(tx, body.supplierId);
  const now = new Date();
  const items = await buildItems(tx, body.id, body.lines, now);
  const subtotalPaisa = sumPaisa(items.map((item) => item.lineTotalPaisa));
  const order = await ordersRepository.insertOrder(
    tx,
    {
      id: body.id,
      branchId: body.branchId,
      supplierId: body.supplierId,
      status: "draft",
      orderDate: businessDateOf(now),
      expectedDate: body.expectedDate,
      notes: body.notes,
      subtotalPaisa,
      totalPaisa: subtotalPaisa,
      createdAt: now,
      updatedAt: now,
      createdBy: context.actor.id,
    },
    items,
  );
  await audit.record(tx, context, {
    action: "purchase_order.created",
    entityType: "purchase_order",
    entityId: order.id,
    branchId: body.branchId,
    after: snapshot(order, items.length),
  });
  // The approval request opens with the draft, so the inbox shows it at once.
  await workflow.sync(tx, context, await orderGateInput(tx, context, order));
  return order;
}

/** WFL-01 (D-164): what the approval rules see of an order. */
async function orderGateInput(
  tx: Tx,
  context: AuthedContext,
  order: PurchaseOrderRow,
): Promise<workflow.GateInput> {
  const supplier = await findSupplier(tx, order.supplierId);
  return {
    docType: "purchase_order",
    refId: order.id,
    branchId: order.branchId,
    amountPaisa: order.totalPaisa,
    marginBp: await purchaseOrderMarginBp(tx, await ordersRepository.orderItems(tx, order.id)),
    summary: `Purchase order to ${supplier?.name ?? "supplier"}`,
    requestedBy: order.createdBy ?? context.actor.id,
    excludedUserIds: order.createdBy ? [order.createdBy] : [],
  };
}

/** Changes a draft; `lines` replaces every line. */
export async function update(
  context: AuthedContext,
  id: string,
  body: {
    supplierId?: string | undefined;
    expectedDate?: string | null | undefined;
    notes?: string | null | undefined;
    lines?: readonly OrderLineInput[] | undefined;
    ifUnmodifiedSince?: string | undefined;
  },
): Promise<PurchaseOrderDto> {
  const row = await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    if (current.status !== "draft") {
      throw invalidState("Only a draft purchase order can be edited", current.status);
    }
    assertNotStale(current, body.ifUnmodifiedSince, "purchase order");
    if (body.supplierId && body.supplierId !== current.supplierId) {
      await requireActiveSupplier(tx, body.supplierId);
    }
    const now = new Date();
    const before = await ordersRepository.orderItems(tx, id);
    let lineCount = before.length;
    let subtotalPaisa = current.subtotalPaisa;
    if (body.lines) {
      const items = await buildItems(tx, id, body.lines, now);
      await ordersRepository.replaceItems(tx, id, items);
      subtotalPaisa = sumPaisa(items.map((item) => item.lineTotalPaisa));
      lineCount = items.length;
    }
    const updated = await ordersRepository.updateOrder(tx, id, {
      supplierId: body.supplierId ?? current.supplierId,
      expectedDate: body.expectedDate !== undefined ? body.expectedDate : current.expectedDate,
      notes: body.notes !== undefined ? body.notes : current.notes,
      subtotalPaisa,
      totalPaisa: subtotalPaisa,
      updatedAt: now,
    });
    await audit.record(tx, context, {
      action: "purchase_order.updated",
      entityType: "purchase_order",
      entityId: id,
      branchId: current.branchId,
      before: snapshot(current, before.length),
      after: snapshot(updated, lineCount),
    });
    // A changed order restarts its approval (D-164).
    await workflow.sync(tx, context, await orderGateInput(tx, context, updated));
    return updated;
  });
  return toDto(context, row);
}

/** Deletes a draft (it has no number yet, so nothing is lost — D-042). */
export async function remove(context: AuthedContext, id: string): Promise<void> {
  await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    if (current.status !== "draft") {
      throw invalidState(
        "Only a draft purchase order can be deleted; cancel this one instead",
        current.status,
      );
    }
    const items = await ordersRepository.orderItems(tx, id);
    await ordersRepository.deleteOrder(tx, id);
    await workflow.withdraw(tx, context, "purchase_order", id, "The draft was deleted");
    await audit.record(tx, context, {
      action: "purchase_order.deleted",
      entityType: "purchase_order",
      entityId: id,
      branchId: current.branchId,
      before: snapshot(current, items.length),
    });
  });
}

/**
 * Approves a draft: never by its creator, the owner included (docs/06-security.md §12a). The
 * number is issued here and the order date becomes the approval's business date.
 */
export async function approve(
  context: AuthedContext,
  id: string,
  options: { readonly acknowledgeWarnings: boolean; readonly comment?: string | null } = {
    acknowledgeWarnings: false,
  },
): Promise<PurchaseOrderDto> {
  const row = await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    if (current.status !== "draft") {
      throw invalidState("Only a draft purchase order can be approved", current.status);
    }
    await assertNotOwnDocument(tx, context, {
      makers: [current.createdBy],
      rule: BUSINESS_RULES.SELF_APPROVAL,
      message: "You created this purchase order; someone else must approve it",
      entityType: "purchase_order",
      entityId: id,
      branchId: current.branchId,
    });
    await requireActiveSupplier(tx, current.supplierId);
    const items = await ordersRepository.orderItems(tx, id);
    await checkLineVariants(
      tx,
      items.map((item) => ({ variantId: item.variantId, quantities: [item.qtyMilli] })),
      { purchasable: true },
    );
    const warnings = await orderWarnings(tx, current.supplierId, items);
    if (warnings.length > 0 && !options.acknowledgeWarnings) {
      throw ruleError(
        BUSINESS_RULES.PO_WARNINGS_UNACKNOWLEDGED,
        "Some lines break the supplier's minimum order or pack size; confirm them to approve",
        { warnings },
      );
    }
    // PUR-15 (D-194): an order past an open-to-buy budget is held.
    const otbBreaches = await openToBuy.enforce(tx, context, current, options.acknowledgeWarnings);
    // WFL-01 (D-164): an approval rule may ask for more levels before the order is approved.
    const gated = await workflow.gate(
      tx,
      context,
      await orderGateInput(tx, context, current),
      options.comment ?? null,
    );
    if (!gated.complete) return current;
    const now = new Date();
    const orderDate = businessDateOf(now);
    const number = await issueNumber(tx, {
      branchId: current.branchId,
      docType: "purchase_order",
      businessDate: orderDate,
    });
    const updated = await ordersRepository.updateOrder(tx, id, {
      status: "approved",
      number,
      orderDate,
      approvedBy: context.actor.id,
      approvedAt: now,
      updatedAt: now,
    });
    await audit.record(tx, context, {
      action: "purchase_order.approved",
      entityType: "purchase_order",
      entityId: id,
      branchId: current.branchId,
      before: snapshot(current, items.length),
      after: {
        ...snapshot(updated, items.length),
        acknowledgedWarnings: warnings.map((warning) => ({
          lineNo: warning.lineNo,
          kind: warning.kind,
        })),
        otbBreaches,
      },
    });
    return updated;
  });
  return toDto(context, row);
}

/** Cancels a draft, or an approved order nothing was received against. Any share link dies. */
export async function cancel(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<PurchaseOrderDto> {
  const row = await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    if (current.status !== "draft" && current.status !== "approved") {
      throw invalidState(
        current.status === "partial"
          ? "Goods were already received against this order; close it instead"
          : "This purchase order can no longer be cancelled",
        current.status,
      );
    }
    const items = await ordersRepository.lockOrderItems(tx, id);
    if (items.some((item) => item.receivedMilli > 0)) {
      throw invalidState("Goods were already received against this order", current.status);
    }
    const now = new Date();
    const updated = await ordersRepository.updateOrder(tx, id, {
      status: "cancelled",
      cancelledBy: context.actor.id,
      cancelledAt: now,
      cancelReason: reason,
      shareTokenHash: null,
      shareExpiresAt: null,
      updatedAt: now,
    });
    await workflow.withdraw(tx, context, "purchase_order", id, "The purchase order was cancelled");
    await audit.record(tx, context, {
      action: "purchase_order.cancelled",
      entityType: "purchase_order",
      entityId: id,
      branchId: current.branchId,
      before: snapshot(current, items.length),
      after: snapshot(updated, items.length),
      reason,
    });
    return updated;
  });
  return toDto(context, row);
}

/** Closes an approved or partly received order: nothing more will be received against it. */
export async function close(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<PurchaseOrderDto> {
  const row = await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    if (current.status !== "approved" && current.status !== "partial") {
      throw invalidState(
        "Only an approved or partly received purchase order can be closed",
        current.status,
      );
    }
    const items = await ordersRepository.orderItems(tx, id);
    const now = new Date();
    const updated = await ordersRepository.updateOrder(tx, id, {
      status: "closed",
      closedBy: context.actor.id,
      closedAt: now,
      closeReason: reason,
      updatedAt: now,
    });
    await audit.record(tx, context, {
      action: "purchase_order.closed",
      entityType: "purchase_order",
      entityId: id,
      branchId: current.branchId,
      before: snapshot(current, items.length),
      after: {
        ...snapshot(updated, items.length),
        openMilli: items.reduce(
          (sum, item) => sum + Math.max(item.qtyMilli - item.receivedMilli, 0),
          0,
        ),
      },
      reason,
    });
    return updated;
  });
  return toDto(context, row);
}

// ---------------------------------------------------------------------------------------------
// Receiving against an order (called by goods-receipt posting inside its transaction)

export interface ReceiptAgainstOrder {
  readonly purchaseOrderId: string;
  readonly supplierId: string;
  readonly branchId: string;
  /** Charged quantity per order line (free units are extra and do not count). */
  readonly lines: readonly { readonly purchaseOrderItemId: string; readonly qtyMilli: number }[];
}

/**
 * Locks an order for receiving and checks that it is open (approved or partly received) and of
 * the receipt's supplier and branch: `PO_NOT_OPEN`, `PO_SUPPLIER_MISMATCH`.
 */
export async function lockOpenOrder(
  tx: Tx,
  receipt: Pick<ReceiptAgainstOrder, "purchaseOrderId" | "supplierId" | "branchId">,
): Promise<PurchaseOrderRow> {
  const order = await ordersRepository.lockOrder(tx, receipt.purchaseOrderId);
  if (!order || order.branchId !== receipt.branchId) throw notFound("Purchase order");
  assertOpenFor(order, receipt.supplierId);
  return order;
}

export function assertOpenFor(order: PurchaseOrderRow, supplierId: string): void {
  if (order.status !== "approved" && order.status !== "partial") {
    throw ruleError(
      BUSINESS_RULES.PO_NOT_OPEN,
      order.status === "draft"
        ? "This purchase order is not approved yet"
        : `Purchase order ${order.number ?? ""} is ${order.status}; nothing more can be received against it`,
      { purchaseOrderId: order.id, status: order.status },
    );
  }
  if (order.supplierId !== supplierId) {
    throw ruleError(
      BUSINESS_RULES.PO_SUPPLIER_MISMATCH,
      "This purchase order belongs to another supplier",
      { purchaseOrderId: order.id },
    );
  }
}

/**
 * Books a posted receipt on its order: raises `received_milli` on each line under a row lock and
 * moves the order to `partial` or `received`. No tolerance: a line never receives more than is
 * still open (`PO_QTY_EXCEEDED`).
 */
export async function applyReceipt(
  tx: Tx,
  receipt: ReceiptAgainstOrder,
): Promise<{ status: PurchaseOrderStatus; number: string | null }> {
  const order = await lockOpenOrder(tx, receipt);
  const items = await ordersRepository.lockOrderItems(tx, order.id);
  const byId = new Map(items.map((item) => [item.id, item]));
  const received = new Map<string, number>();
  for (const line of receipt.lines) {
    if (!byId.has(line.purchaseOrderItemId)) throw notFound("Purchase order line");
    received.set(
      line.purchaseOrderItemId,
      (received.get(line.purchaseOrderItemId) ?? 0) + line.qtyMilli,
    );
  }
  const after = new Map<string, number>();
  for (const item of items) {
    const adding = received.get(item.id) ?? 0;
    const openMilli = Math.max(item.qtyMilli - item.receivedMilli, 0);
    if (adding > openMilli) {
      throw ruleError(
        BUSINESS_RULES.PO_QTY_EXCEEDED,
        `Line ${item.lineNo} of the purchase order has less open than is being received`,
        {
          purchaseOrderId: order.id,
          purchaseOrderItemId: item.id,
          variantId: item.variantId,
          orderedMilli: item.qtyMilli,
          receivedMilli: item.receivedMilli,
          openMilli,
          receivingMilli: adding,
        },
      );
    }
    after.set(item.id, item.receivedMilli + adding);
    if (adding > 0) await ordersRepository.setReceived(tx, item.id, item.receivedMilli + adding);
  }
  const complete = items.every((item) => (after.get(item.id) ?? 0) >= item.qtyMilli);
  const anything = items.some((item) => (after.get(item.id) ?? 0) > 0);
  const status: PurchaseOrderStatus = complete ? "received" : anything ? "partial" : order.status;
  if (status !== order.status) {
    await ordersRepository.updateOrder(tx, order.id, { status, updatedAt: new Date() });
  }
  return { status, number: order.number };
}

/** The lines of an order, for receipts that reference them. */
export function orderLines(database: DbOrTx, orderId: string): Promise<PurchaseOrderItemRow[]> {
  return ordersRepository.orderItems(database, orderId);
}

export function findOrder(database: DbOrTx, id: string): Promise<PurchaseOrderRow | undefined> {
  return ordersRepository.findOrder(database, id);
}

// ---------------------------------------------------------------------------------------------
// The document for the supplier: PDF and share link

/**
 * The order as the supplier receives it. `database` may be a supplier-portal transaction (RLS
 * scoped to the order's supplier, D-124).
 */
export async function documentOf(row: PurchaseOrderRow, withCosts: boolean, database: DbOrTx = db) {
  const [business, seller, branch, supplier, items] = await Promise.all([
    findBusiness(database),
    sellerIdentity(database, row.branchId),
    findBranch(database, row.branchId),
    findSupplier(database, row.supplierId),
    ordersRepository.orderItems(database, row.id),
  ]);
  if (!branch || !supplier) throw notFound("Purchase order");
  const [variants, packs] = await Promise.all([
    lineVariants(
      database,
      items.map((item) => item.variantId),
    ),
    ordersRepository.packsById(
      database,
      items.flatMap((item) => (item.packId ? [item.packId] : [])),
    ),
  ]);
  const document: PurchaseOrderDocument = {
    number: row.number,
    status: row.status,
    orderDate: row.orderDate,
    expectedDate: row.expectedDate,
    notes: row.notes,
    // ORG-13: the legal entity the ordering branch trades under.
    business: {
      name: seller.isDefault ? (business?.name ?? branch.name) : seller.name,
      legalName: seller.legalName,
      address: seller.address,
      phone: seller.phone,
      email: seller.isDefault ? (business?.email ?? null) : null,
      // A branch registered for VAT on its own orders under its own BIN (ORG-12).
      bin: branch.bin ?? seller.bin,
    },
    branch: { code: branch.code, name: branch.name, address: branch.address, phone: branch.phone },
    supplier: {
      code: supplier.code,
      name: supplier.name,
      contactPerson: supplier.contactPerson,
      address: supplier.address,
      phone: supplier.phone,
    },
    lines: items.map((item) => {
      const variant = requireLineVariant(variants, item.variantId);
      const pack = item.packId ? packs.get(item.packId) : undefined;
      return {
        lineNo: item.lineNo,
        sku: variant.sku,
        name: variant.name,
        productName: variant.productName,
        unitCode: variant.unitCode,
        pack: pack ? { unitCode: pack.unitCode, factorMilli: pack.factorMilli } : null,
        qtyMilli: item.qtyMilli,
        ...(withCosts ? { costPaisa: item.costPaisa, lineTotalPaisa: item.lineTotalPaisa } : {}),
      };
    }),
    ...(withCosts ? { subtotalPaisa: row.subtotalPaisa, totalPaisa: row.totalPaisa } : {}),
  };
  return document;
}

export function pdfFileName(order: { number: string | null }): string {
  return `purchase-order-${order.number ?? "draft"}.pdf`;
}

/** What the PDF of an order prints; costs only for callers with `cost.view`. */
export async function documentFor(
  context: AuthedContext,
  id: string,
): Promise<PurchaseOrderDocument> {
  return documentOf(await loadVisible(context, id), canSeeCost(context));
}

function hashShareToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Creates the share link of an open order (approved or partly received). 32 random bytes; only
 * the SHA-256 of the token is stored, so the token is returned exactly once. A new link replaces
 * the previous one.
 */
export async function share(
  context: AuthedContext,
  id: string,
  validDays: number,
): Promise<PurchaseOrderShareDto> {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + validDays * 24 * 60 * 60 * 1000);
  await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    if (current.status !== "approved" && current.status !== "partial") {
      throw invalidState(
        "Only an approved purchase order that is still open can be shared",
        current.status,
      );
    }
    const now = new Date();
    await ordersRepository.updateOrder(tx, id, {
      shareTokenHash: hashShareToken(token),
      shareExpiresAt: expiresAt,
      updatedAt: now,
    });
    await audit.record(tx, context, {
      action: "purchase_order.shared",
      entityType: "purchase_order",
      entityId: id,
      branchId: current.branchId,
      after: {
        number: current.number,
        validDays,
        expiresAt: expiresAt.toISOString(),
        replacedLink: current.shareTokenHash !== null,
      },
    });
  });
  return {
    token,
    path: `${PUBLIC_PATH}/${token}`,
    pdfPath: `${PUBLIC_PATH}/${token}/pdf`,
    expiresAt: expiresAt.toISOString(),
  };
}

/** Revokes the share link; the old token stops working at once. */
export async function revokeShare(context: AuthedContext, id: string): Promise<void> {
  await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    if (current.shareTokenHash === null) return;
    await ordersRepository.updateOrder(tx, id, {
      shareTokenHash: null,
      shareExpiresAt: null,
      updatedAt: new Date(),
    });
    await audit.record(tx, context, {
      action: "purchase_order.share_revoked",
      entityType: "purchase_order",
      entityId: id,
      branchId: current.branchId,
      before: { number: current.number, expiresAt: current.shareExpiresAt?.toISOString() ?? null },
    });
  });
}

/**
 * The order behind a share token. Unknown, revoked and expired links (and cancelled or draft
 * orders) all answer the same `404`; the lookup is by hash, so timing reveals nothing.
 */
export async function publicOrder(
  _context: RequestContext,
  token: string,
): Promise<PublicPurchaseOrderDto> {
  const row = await ordersRepository.findOrderByShareHash(db, hashShareToken(token));
  if (
    !row ||
    !row.shareExpiresAt ||
    row.shareExpiresAt.getTime() <= Date.now() ||
    row.status === "draft" ||
    row.status === "cancelled"
  ) {
    throw notFound("Purchase order");
  }
  return {
    ...(await documentOf(row, true)),
    linkExpiresAt: row.shareExpiresAt.toISOString(),
  };
}
