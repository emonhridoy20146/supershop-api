/**
 * Purchase returns (PUR-07): goods sent back to the supplier. Posting, in one transaction, takes
 * the stock out at the branch's average cost (never below zero, expired batches allowed), lowers
 * what is owed to the supplier by the credited amount, raises `returned_milli` on the receipt
 * lines it names and issues the number (D-042).
 *
 * A line credits what the supplier refunds (`line_total`), which may differ from the average
 * cost at which the stock leaves (`stock_cost`); the difference is a purchase price variance
 * that the accounting module (phase 4) will post.
 */
import {
  addPaisa,
  BUSINESS_RULES,
  lineAmount,
  milliQty,
  CONFLICT_REASONS,
  paisa,
  type Paisa,
  type PurchaseReturnDto,
  type PurchaseReturnLineDto,
  type PurchaseReturnLineInput,
  type PurchaseReturnReason,
  returnedLineVat,
} from "@supershop/shared";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import { consignmentReturnLines, purchaseReturnLines } from "../accounting/document-postings";
import { batchInfos } from "../inventory/doc-support";
import * as suppliersRepository from "../suppliers/suppliers.repository";
import * as serials from "../warehouse/serials.service";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { findLocation } from "../inventory/locations.repository";
import { resolveLocation, toLocationRef } from "../inventory/locations.service";
import {
  assertBranchInScope,
  branchRef,
  isBranchVisible,
  lineVariants,
  requireLineVariant,
  resolveBranchId,
} from "../inventory/scope";
import * as ledger from "../inventory/stock-ledger.service";
import { issueNumber } from "../org/number-series.service";
import * as supplierLedger from "../suppliers/supplier-ledger.service";
import { findSupplier } from "../suppliers/suppliers.repository";
import {
  assertDraft,
  assertNotStale,
  canSeeCost,
  checkLineVariants,
  fieldError,
  lineError,
  listBranchScope,
  requireRef,
  resolveBusinessDate,
  resolveLineCost,
  sumPaisa,
  supplierRefs,
  userRefs,
} from "./common";
import * as goodsReceipts from "./goods-receipts.service";
import * as returnsRepository from "./purchase-returns.repository";
import type { PurchaseReturnRow } from "./purchase-returns.repository";

type ItemInsert = Parameters<typeof returnsRepository.insertReturn>[2][number];

async function loadVisible(context: AuthedContext, id: string): Promise<PurchaseReturnRow> {
  const row = await returnsRepository.findReturn(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Purchase return");
  return row;
}

async function lockVisible(tx: Tx, context: AuthedContext, id: string): Promise<PurchaseReturnRow> {
  const row = await returnsRepository.lockReturn(tx, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Purchase return");
  return row;
}

async function toDto(context: AuthedContext, row: PurchaseReturnRow): Promise<PurchaseReturnDto> {
  const items = await returnsRepository.returnItems(db, row.id);
  const [branch, suppliers, variants, receipt, location, userRef] = await Promise.all([
    branchRef(db, row.branchId),
    supplierRefs(db, [row.supplierId]),
    lineVariants(
      db,
      items.map(({ item }) => item.variantId),
    ),
    returnsRepository.receiptRef(db, row.goodsReceiptId),
    findLocation(db, row.locationId),
    userRefs(db, [row.createdBy, row.postedBy]),
  ]);
  if (!location) throw notFound("Location");
  const withCost = canSeeCost(context);
  return {
    id: row.id,
    number: row.number,
    status: row.status,
    consignment: row.consignment,
    branch,
    supplier: requireRef(suppliers, row.supplierId, "Supplier"),
    goodsReceipt: receipt,
    reason: row.reason,
    businessDate: row.businessDate,
    location: toLocationRef(location),
    ...(withCost ? { totalPaisa: row.totalPaisa } : {}),
    notes: row.notes,
    lines: items.map(({ item, batchNo, expiryDate }): PurchaseReturnLineDto => ({
      id: item.id,
      lineNo: item.lineNo,
      variant: requireLineVariant(variants, item.variantId),
      goodsReceiptItemId: item.goodsReceiptItemId,
      batch: item.batchId ? { id: item.batchId, batchNo, expiryDate } : null,
      qtyMilli: item.qtyMilli,
      ...(withCost
        ? {
            costPaisa: item.costPaisa,
            lineTotalPaisa: item.lineTotalPaisa,
            stockCostPaisa: item.stockCostPaisa,
          }
        : {}),
    })),
    createdBy: userRef(row.createdBy),
    postedBy: userRef(row.postedBy),
    postedAt: row.postedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function list(
  context: AuthedContext,
  query: returnsRepository.ReturnListPage &
    Omit<returnsRepository.ReturnListFilters, "branchIds"> & { branchId?: string | undefined },
): Promise<{ rows: PurchaseReturnDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { rows, total } = await returnsRepository.listReturns(
    db,
    { ...query, branchIds: listBranchScope(context, query.branchId) },
    query,
  );
  return { total, rows: await Promise.all(rows.map((row) => toDto(context, row))) };
}

export async function get(context: AuthedContext, id: string): Promise<PurchaseReturnDto> {
  return toDto(context, await loadVisible(context, id));
}

interface ReturnScope {
  readonly id: string;
  readonly branchId: string;
  readonly supplierId: string;
  readonly goodsReceiptId: string | null;
}

/** The receipt a return is made against: posted, of the same branch and supplier. */
async function requireReceipt(database: DbOrTx, scope: ReturnScope): Promise<void> {
  if (!scope.goodsReceiptId) return;
  const receipt = await goodsReceipts.findReceipt(database, scope.goodsReceiptId);
  if (!receipt || receipt.branchId !== scope.branchId) throw notFound("Goods receipt");
  if (receipt.status !== "posted") {
    throw fieldError("goodsReceiptId", "Post the goods receipt first");
  }
  if (receipt.supplierId !== scope.supplierId) {
    throw fieldError("goodsReceiptId", "This goods receipt is from another supplier");
  }
}

/**
 * Builds the lines of a draft. A line may name the receipt line the goods came in on (when the
 * return names a receipt, lines are linked to it by product). The credited cost is the one
 * entered, else what the supplier billed per unit of the receipt line (D-064), else the SKU's last
 * cost in the branch. A line of a receipt leaves from that line's batch unless another is named.
 * Quantities are checked against what is left to return here and again, under lock, on posting.
 */
async function buildItems(
  database: DbOrTx,
  scope: ReturnScope,
  lines: readonly PurchaseReturnLineInput[],
  now: Date,
): Promise<ItemInsert[]> {
  await checkLineVariants(
    database,
    lines.map((line) => ({ variantId: line.variantId, quantities: [line.qtyMilli] })),
    { purchasable: false, inbound: false },
  );
  await requireReceipt(database, scope);
  const headerLines = scope.goodsReceiptId
    ? await goodsReceipts.receiptLines(database, scope.goodsReceiptId)
    : [];
  const named = await goodsReceipts.findReceiptLines(
    database,
    lines.flatMap((line) => (line.goodsReceiptItemId ? [line.goodsReceiptItemId] : [])),
  );
  const receiptLineById = new Map([...headerLines, ...named].map((item) => [item.id, item]));
  const receiptOk = new Map<string, boolean>();
  const links: (string | null)[] = [];
  for (const [index, line] of lines.entries()) {
    if (line.goodsReceiptItemId) {
      const item = receiptLineById.get(line.goodsReceiptItemId);
      if (!item || item.variantId !== line.variantId) {
        throw lineError(index, "goodsReceiptItemId", "This is not a receipt line of this product");
      }
      if (scope.goodsReceiptId && item.goodsReceiptId !== scope.goodsReceiptId) {
        throw lineError(index, "goodsReceiptItemId", "This line is from another goods receipt");
      }
      if (!receiptOk.has(item.goodsReceiptId)) {
        const receipt = await goodsReceipts.findReceipt(database, item.goodsReceiptId);
        receiptOk.set(
          item.goodsReceiptId,
          receipt !== undefined &&
            receipt.status === "posted" &&
            receipt.branchId === scope.branchId &&
            receipt.supplierId === scope.supplierId,
        );
      }
      if (!receiptOk.get(item.goodsReceiptId)) {
        throw lineError(
          index,
          "goodsReceiptItemId",
          "The goods receipt of this line is not a posted receipt of this supplier and branch",
        );
      }
      links.push(item.id);
    } else if (scope.goodsReceiptId) {
      const candidates = headerLines.filter((item) => item.variantId === line.variantId);
      const [only] = candidates;
      if (!only) throw lineError(index, "variantId", "This product is not on the goods receipt");
      if (candidates.length > 1) {
        throw lineError(
          index,
          "goodsReceiptItemId",
          "The receipt has several lines of this product; choose one",
        );
      }
      links.push(only.id);
    } else {
      links.push(null);
    }
  }

  const batches = await returnsRepository.batchesById(
    database,
    lines.flatMap((line) => (line.batchId ? [line.batchId] : [])),
  );
  const lastCosts = await returnsRepository.lastCosts(
    database,
    scope.branchId,
    lines.map((line) => line.variantId),
  );
  const billed = await goodsReceipts.billedUnitValues(
    database,
    links.flatMap((link) => {
      const item = link ? receiptLineById.get(link) : undefined;
      return item ? [item.goodsReceiptId] : [];
    }),
  );
  const returning = new Map<string, number>();
  const pending: goodsReceipts.ReturnAgainstReceipt[] = [];
  const items = lines.map((line, index): ItemInsert => {
    if (line.batchId) {
      const batch = batches.get(line.batchId);
      if (!batch || batch.variantId !== line.variantId || batch.branchId !== scope.branchId) {
        throw lineError(index, "batchId", "This is not a batch of this product in this branch");
      }
    }
    const link = links[index] ?? null;
    const receiptLine = link ? receiptLineById.get(link) : undefined;
    if (link && receiptLine) {
      returning.set(link, (returning.get(link) ?? 0) + line.qtyMilli);
      pending.push({
        goodsReceiptItemId: link,
        variantId: line.variantId,
        qtyMilli: line.qtyMilli,
        lineNo: index + 1,
      });
    }
    let cost: { costPaisa: Paisa; lineTotalPaisa: Paisa };
    if (line.costPaisa !== undefined || line.lineTotalPaisa !== undefined) {
      cost = resolveLineCost(index, line);
    } else {
      const fallback =
        (receiptLine ? billed.get(receiptLine.id) : undefined) ?? lastCosts.get(line.variantId);
      if (fallback === undefined) {
        throw lineError(index, "costPaisa", "Enter what the supplier credits for this line");
      }
      cost = resolveLineCost(index, { qtyMilli: line.qtyMilli, costPaisa: fallback });
    }
    return {
      id: newId(),
      purchaseReturnId: scope.id,
      lineNo: index + 1,
      variantId: line.variantId,
      goodsReceiptItemId: link,
      // Goods sent back from a delivery leave its batch unless another one is named.
      batchId: line.batchId ?? receiptLine?.batchId ?? null,
      qtyMilli: line.qtyMilli,
      costPaisa: cost.costPaisa,
      lineTotalPaisa: cost.lineTotalPaisa,
      createdAt: now,
      updatedAt: now,
    };
  });
  goodsReceipts.assertReturnable(
    pending,
    new Map([...receiptLineById].filter(([id]) => returning.has(id))),
  );
  return items;
}

function snapshot(row: PurchaseReturnRow, lineCount: number) {
  return {
    number: row.number,
    status: row.status,
    supplierId: row.supplierId,
    goodsReceiptId: row.goodsReceiptId,
    reason: row.reason,
    businessDate: row.businessDate,
    totalPaisa: row.totalPaisa,
    lines: lineCount,
  };
}

/** Creates a draft return in the acting branch. Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: {
    id: string;
    supplierId: string;
    goodsReceiptId: string | null;
    reason: PurchaseReturnReason;
    businessDate?: string | undefined;
    locationId: string | null;
    notes: string | null;
    lines: readonly PurchaseReturnLineInput[];
  },
): Promise<{ purchaseReturn: PurchaseReturnDto; created: boolean }> {
  const branchId = resolveBranchId(context);
  const existing = await returnsRepository.findReturn(db, body.id);
  if (existing) {
    if (!isBranchVisible(context, existing.branchId)) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "Another document already has this id");
    }
    return { purchaseReturn: await toDto(context, existing), created: false };
  }
  // Goods also go back to suppliers that were deactivated since, so the supplier need not be active.
  if (!(await findSupplier(db, body.supplierId))) throw notFound("Supplier");
  const businessDate = resolveBusinessDate(body.businessDate);
  const location = await resolveLocation(db, branchId, body.locationId);
  const now = new Date();
  const items = await buildItems(
    db,
    {
      id: body.id,
      branchId,
      supplierId: body.supplierId,
      goodsReceiptId: body.goodsReceiptId,
    },
    body.lines,
    now,
  );
  const totalPaisa = sumPaisa(items.map((item) => item.lineTotalPaisa));
  const row = await db.transaction(async (tx) => {
    const created = await returnsRepository.insertReturn(
      tx,
      {
        id: body.id,
        branchId,
        supplierId: body.supplierId,
        goodsReceiptId: body.goodsReceiptId,
        status: "draft",
        reason: body.reason,
        businessDate,
        locationId: location.id,
        totalPaisa,
        notes: body.notes,
        createdAt: now,
        updatedAt: now,
        createdBy: context.actor.id,
      },
      items,
    );
    await audit.record(tx, context, {
      action: "purchase_return.created",
      entityType: "purchase_return",
      entityId: created.id,
      branchId,
      after: snapshot(created, items.length),
    });
    return created;
  });
  return { purchaseReturn: await toDto(context, row), created: true };
}

/** Changes a draft; `lines` replaces every line. The supplier and the receipt stay as created. */
export async function update(
  context: AuthedContext,
  id: string,
  body: {
    reason?: PurchaseReturnReason | undefined;
    businessDate?: string | undefined;
    locationId?: string | null | undefined;
    notes?: string | null | undefined;
    lines?: readonly PurchaseReturnLineInput[] | undefined;
    ifUnmodifiedSince?: string | undefined;
  },
): Promise<PurchaseReturnDto> {
  const row = await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    assertDraft(current, "purchase return");
    assertNotStale(current, body.ifUnmodifiedSince, "purchase return");
    const now = new Date();
    const before = await returnsRepository.returnItems(tx, id);
    let lineCount = before.length;
    let totalPaisa = current.totalPaisa;
    if (body.lines) {
      const items = await buildItems(tx, current, body.lines, now);
      await returnsRepository.replaceItems(tx, id, items);
      totalPaisa = sumPaisa(items.map((item) => item.lineTotalPaisa));
      lineCount = items.length;
    }
    const locationId =
      body.locationId !== undefined
        ? (await resolveLocation(tx, current.branchId, body.locationId)).id
        : current.locationId;
    const updated = await returnsRepository.updateReturn(tx, id, {
      reason: body.reason ?? current.reason,
      businessDate:
        body.businessDate !== undefined
          ? resolveBusinessDate(body.businessDate)
          : current.businessDate,
      locationId,
      notes: body.notes !== undefined ? body.notes : current.notes,
      totalPaisa,
      updatedAt: now,
    });
    await audit.record(tx, context, {
      action: "purchase_return.updated",
      entityType: "purchase_return",
      entityId: id,
      branchId: current.branchId,
      before: snapshot(current, before.length),
      after: snapshot(updated, lineCount),
    });
    return updated;
  });
  return toDto(context, row);
}

export async function remove(context: AuthedContext, id: string): Promise<void> {
  await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    assertDraft(current, "purchase return");
    const items = await returnsRepository.returnItems(tx, id);
    await returnsRepository.deleteReturn(tx, id);
    await audit.record(tx, context, {
      action: "purchase_return.deleted",
      entityType: "purchase_return",
      entityId: id,
      branchId: current.branchId,
      before: snapshot(current, items.length),
    });
  });
}

/**
 * Posts a draft in one transaction: receipt lines' returned quantities (row-locked, limited to
 * received − returned), stock out at average cost from the return's location (the named batch,
 * else first-expiry-first-out with expired batches allowed; never below zero), the supplier
 * ledger debit for the credited total, the number and the audit row. Posting a posted return
 * again returns it unchanged.
 */
export async function post(
  context: AuthedContext,
  id: string,
  options: { serials?: readonly { itemId: string; serialNos: readonly string[] }[] } = {},
): Promise<PurchaseReturnDto> {
  const row = await db.transaction(async (tx) => {
    const current = await lockVisible(tx, context, id);
    if (current.status === "posted") return current;
    const items = (await returnsRepository.returnItems(tx, id)).map(({ item }) => item);
    // SRM-09 (D-137): a consignment supplier gets back its own batches; an own supplier never
    // gets a consignment supplier's goods.
    const consignment =
      (await suppliersRepository.findSupplier(tx, current.supplierId))?.isConsignment === true;
    const batches = await batchInfos(
      tx,
      items.map((item) => item.batchId),
    );
    for (const item of items) {
      const batch = item.batchId ? batches.get(item.batchId) : undefined;
      const fits = consignment
        ? batch?.ownership === "consignment" && batch.consignmentSupplierId === current.supplierId
        : batch === undefined || batch.ownership === "own";
      if (!fits) {
        throw ruleError(
          BUSINESS_RULES.CONSIGNMENT_BATCH,
          consignment
            ? `Line ${item.lineNo}: choose a batch of this supplier's consignment goods`
            : `Line ${item.lineNo}: this batch is a consignment supplier's goods`,
          { line: item.lineNo, batchId: item.batchId },
        );
      }
    }
    await goodsReceipts.applyReturn(
      tx,
      current,
      items.flatMap((item) =>
        item.goodsReceiptItemId
          ? [
              {
                goodsReceiptItemId: item.goodsReceiptItemId,
                variantId: item.variantId,
                qtyMilli: item.qtyMilli,
                lineNo: item.lineNo,
              },
            ]
          : [],
      ),
    );
    await ledger.lockVariants(
      tx,
      current.branchId,
      items.map((item) => item.variantId),
    );
    const ref = { refType: "purchase_return", refId: id, businessDate: current.businessDate };
    let stockValuePaisa = paisa(0);
    let batchValuePaisa = paisa(0);
    // VAT-05: each line's share of its receipt line's VAT; input VAT goes back only when the
    // receipt's VAT was claimed.
    const receiptLines = await returnsRepository.receiptLineVat(
      tx,
      items.flatMap((item) => (item.goodsReceiptItemId ? [item.goodsReceiptItemId] : [])),
    );
    const claimable = await returnsRepository.receiptVatClaimable(tx, current.goodsReceiptId);
    let vatPaisa = paisa(0);
    for (const item of items) {
      const receiptLine = item.goodsReceiptItemId
        ? receiptLines.get(item.goodsReceiptItemId)
        : undefined;
      const lineVat = receiptLine
        ? returnedLineVat({
            returnedTotalPaisa: paisa(item.lineTotalPaisa),
            receiptLineTotalPaisa: paisa(receiptLine.lineTotalPaisa),
            receiptLineVatPaisa: paisa(receiptLine.vatPaisa),
          })
        : paisa(0);
      vatPaisa = addPaisa(vatPaisa, lineVat);
      const issued = await ledger.issue(tx, context, {
        branchId: current.branchId,
        locationId: current.locationId,
        variantId: item.variantId,
        type: "purchase_return",
        qtyMilli: item.qtyMilli,
        batchId: item.batchId,
        allowExpired: true,
        ownStockOnly: !consignment,
        ref,
      });
      await returnsRepository.setItemStockCost(tx, item.id, issued.unitCostPaisa, lineVat);
      stockValuePaisa = addPaisa(stockValuePaisa, paisa(issued.valuePaisa));
      const batch = item.batchId ? batches.get(item.batchId) : undefined;
      if (consignment && batch) {
        batchValuePaisa = addPaisa(
          batchValuePaisa,
          lineAmount(paisa(batch.costPaisa), milliQty(item.qtyMilli)),
        );
      }
    }
    // D-159 (Q-SER1): serial-tracked units go back to the supplier by serial.
    const given = new Map((options.serials ?? []).map((entry) => [entry.itemId, entry.serialNos]));
    for (const [index, entry] of (options.serials ?? []).entries()) {
      if (!items.some((item) => item.id === entry.itemId)) {
        throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
          { path: `serials.${index}.itemId`, message: "This line is not on the return" },
        ]);
      }
    }
    await serials.issueOut(tx, context, {
      branchId: current.branchId,
      lines: items.map((item) => ({
        id: item.id,
        lineNo: item.lineNo,
        variantId: item.variantId,
        qtyMilli: item.qtyMilli,
        serialNos: given.get(item.id) ?? [],
      })),
      to: "supplier_returned",
      refType: "purchase_return",
      refId: id,
    });
    const totalPaisa = sumPaisa(items.map((item) => item.lineTotalPaisa));
    if (consignment && vatPaisa > 0) {
      throw ruleError(BUSINESS_RULES.CONSIGNMENT_VAT, "Consignment goods go back without VAT", {
        vatPaisa,
      });
    }
    // Consignment goods were never owed on the ledger, so sending them back owes nothing back.
    if (!consignment) {
      await supplierLedger.post(tx, context, {
        supplierId: current.supplierId,
        branchId: current.branchId,
        businessDate: current.businessDate,
        type: "return",
        refType: "purchase_return",
        refId: id,
        debitPaisa: totalPaisa,
      });
    }
    const now = new Date();
    const number = await issueNumber(tx, {
      branchId: current.branchId,
      docType: "purchase_return",
      businessDate: current.businessDate,
    });
    // ACC-02 (docs/07 §12, D-098).
    await posting.post(tx, context, {
      sourceType: "purchase_return",
      sourceId: id,
      businessDate: current.businessDate,
      branchId: current.branchId,
      memo: `Purchase return ${number}`,
      lines: consignment
        ? consignmentReturnLines({ batchValuePaisa, stockValuePaisa })
        : purchaseReturnLines({
            totalPaisa,
            stockValuePaisa,
            inputVatPaisa: claimable ? vatPaisa : 0,
          }),
    });
    const posted = await returnsRepository.updateReturn(tx, id, {
      status: "posted",
      consignment,
      number,
      totalPaisa,
      vatPaisa,
      postedBy: context.actor.id,
      postedAt: now,
      updatedAt: now,
    });
    await audit.record(tx, context, {
      action: "purchase_return.posted",
      entityType: "purchase_return",
      entityId: id,
      branchId: current.branchId,
      before: snapshot(current, items.length),
      after: { ...snapshot(posted, items.length), stockValuePaisa },
    });
    return posted;
  });
  return toDto(context, row);
}
