/**
 * Branch-to-branch transfers (INV-04): requested → dispatched (in transit) → received.
 * Dispatch takes the stock out of the sender at its average cost; receipt brings the whole
 * dispatched quantity in at that cost. Units missing on receipt stay on the receiver's books
 * until the pending `transit_loss` adjustment raised by the receipt is approved, which writes
 * them off there (docs/07-business-rules.md §7.6).
 */
import {
  addPaisa,
  subtractPaisa,
  BUSINESS_RULES,
  lineAmount,
  milliQty,
  paisa,
  type Paisa,
  type TransferDto,
  type TransferLineDto,
} from "@supershop/shared";
import { db, type Tx } from "../../db/client";
import { AppError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as posting from "../accounting/posting.service";
import * as audit from "../audit/audit.service";
import { issueNumber } from "../org/number-series.service";
import { adjustmentSummaries } from "./adjustments.repository";
import { raiseTransitLoss, type TransitLossLine } from "./adjustments.service";
import {
  assertWholeQty,
  batchInfos,
  canSeeCost,
  idTaken,
  invalidState,
  requireStockVariant,
  stockVariants,
  toBatchRef,
  today,
  userRefs,
} from "./doc-support";
import { resolveLocation } from "./locations.service";
import { branchRefs, isBranchVisible, lineVariants, requireLineVariant } from "./scope";
import * as serials from "../warehouse/serials.service";
import * as ledger from "./stock-ledger.service";
import * as links from "../warehouse/transfer-links.repository";
import * as transfersRepository from "./transfers.repository";
import type { TransferItemBatchRow, TransferItemRow, TransferRow } from "./transfers.repository";
import { entityOfBranches } from "../org/legal-entities.repository";
import * as intercompany from "./intercompany.service";

const REF_TYPE = "transfer";

const isVisible = (context: AuthedContext, row: TransferRow): boolean =>
  isBranchVisible(context, row.fromBranchId) || isBranchVisible(context, row.toBranchId);

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

function movedValue(items: readonly TransferItemRow[]): Paisa {
  return addPaisa(
    ...items.map((item) =>
      lineAmount(paisa(item.unitCostPaisa ?? 0), milliQty(item.dispatchedMilli ?? 0)),
    ),
  );
}

/** Stock without an expiry date first, then the latest expiry. */
function latestExpiryFirst(
  a: { expiryDate: string | null },
  b: { expiryDate: string | null },
): number {
  if (a.expiryDate === b.expiryDate) return 0;
  if (a.expiryDate === null) return -1;
  if (b.expiryDate === null) return 1;
  return a.expiryDate > b.expiryDate ? -1 : 1;
}

async function toDtos(context: AuthedContext, rows: readonly TransferRow[]) {
  const items = await transfersRepository.itemsOf(
    db,
    rows.map((row) => row.id),
  );
  const parts = await transfersRepository.itemBatchesOf(
    db,
    items.map((item) => item.id),
  );
  const [branches, variants, batches, user, shortages] = await Promise.all([
    branchRefs(
      db,
      rows.flatMap((row) => [row.fromBranchId, row.toBranchId]),
    ),
    lineVariants(
      db,
      items.map((item) => item.variantId),
    ),
    batchInfos(
      db,
      parts.map((part) => part.batchId),
    ),
    userRefs(
      db,
      rows.flatMap((row) => [row.requestedBy, row.dispatchedBy, row.receivedBy, row.cancelledBy]),
    ),
    adjustmentSummaries(
      db,
      rows.flatMap((row) => (row.shortageAdjustmentId ? [row.shortageAdjustmentId] : [])),
    ),
  ]);
  const withCost = canSeeCost(context);
  const sales = await intercompany.salesOf(db, rows);
  const partsByItem = new Map<string, TransferItemBatchRow[]>();
  for (const part of parts) {
    const list = partsByItem.get(part.transferItemId) ?? [];
    list.push(part);
    partsByItem.set(part.transferItemId, list);
  }
  const itemsByTransfer = new Map<string, TransferItemRow[]>();
  for (const item of items) {
    const list = itemsByTransfer.get(item.transferId) ?? [];
    list.push(item);
    itemsByTransfer.set(item.transferId, list);
  }
  return rows.map((row): TransferDto => {
    const fromBranch = branches.get(row.fromBranchId);
    const toBranch = branches.get(row.toBranchId);
    if (!fromBranch || !toBranch) throw notFound("Branch");
    const own = itemsByTransfer.get(row.id) ?? [];
    const moved = row.status === "dispatched" || row.status === "received";
    return {
      id: row.id,
      number: row.number,
      status: row.status,
      fromBranch,
      toBranch,
      notes: row.notes,
      lines: own.map((item): TransferLineDto => ({
        id: item.id,
        lineNo: item.lineNo,
        variant: requireLineVariant(variants, item.variantId),
        requestedMilli: item.qtyMilli,
        dispatchedMilli: item.dispatchedMilli,
        receivedMilli: item.receivedMilli,
        shortageMilli:
          item.receivedMilli === null ? 0 : (item.dispatchedMilli ?? 0) - item.receivedMilli,
        ...(withCost ? { unitCostPaisa: item.unitCostPaisa } : {}),
        batches: (partsByItem.get(item.id) ?? []).map((part) => ({
          batch: toBatchRef(batches, part.batchId),
          qtyMilli: part.qtyMilli,
        })),
        ...(row.sellerEntityId
          ? {
              unitPricePaisa: item.unitPricePaisa,
              vatRateBp: item.vatRateBp,
              netPaisa: item.netPaisa,
              vatPaisa: item.vatPaisa,
            }
          : {}),
      })),
      ...(withCost ? { valuePaisa: moved ? movedValue(own) : null } : {}),
      shortageAdjustment: row.shortageAdjustmentId
        ? (shortages.get(row.shortageAdjustmentId) ?? null)
        : null,
      requestedBy: user(row.requestedBy),
      requestedAt: row.createdAt.toISOString(),
      dispatchedBy: user(row.dispatchedBy),
      dispatchedAt: row.dispatchedAt?.toISOString() ?? null,
      receivedBy: user(row.receivedBy),
      receivedAt: row.receivedAt?.toISOString() ?? null,
      cancelledBy: user(row.cancelledBy),
      cancelledAt: row.cancelledAt?.toISOString() ?? null,
      cancelReason: row.cancelReason,
      challanNo: row.challanNo,
      vehicleNo: row.vehicleNo,
      carrierName: row.carrierName,
      intercompany: sales.get(row.id) ?? null,
      updatedAt: row.updatedAt.toISOString(),
    };
  });
}

async function reload(context: AuthedContext, id: string): Promise<TransferDto> {
  const row = await transfersRepository.findTransfer(db, id);
  if (!row || !isVisible(context, row)) throw notFound("Transfer");
  const [dto] = await toDtos(context, [row]);
  if (!dto) throw notFound("Transfer");
  return dto;
}

/** Locks the transfer; 404 unless it touches one of the actor's branches. */
async function lockVisible(tx: Tx, context: AuthedContext, id: string): Promise<TransferRow> {
  const row = await transfersRepository.lockTransfer(tx, id);
  if (!row || !isVisible(context, row)) throw notFound("Transfer");
  return row;
}

/** WMS-06/07: a transfer travelling with a shipment is dispatched and received there. */
async function assertNoShipment(transferId: string, action: "dispatch" | "receive" | "cancel") {
  const shipment = await links.shipmentOfTransfer(db, transferId);
  if (shipment) {
    throw ruleError(
      BUSINESS_RULES.TRANSFER_HAS_SHIPMENT,
      `This transfer travels with shipment ${shipment.number}; ${action} it there`,
      { shipmentId: shipment.id },
    );
  }
}

async function requireActiveBranches(database: Tx | typeof db, ids: readonly string[]) {
  const states = await transfersRepository.branchStates(database, ids);
  return ids.map((id) => {
    const branch = states.get(id);
    if (!branch) throw notFound("Branch");
    if (!branch.isActive) {
      throw ruleError(BUSINESS_RULES.BRANCH_INACTIVE, `Branch ${branch.code} is deactivated`, {
        branchId: id,
      });
    }
    return branch;
  });
}

export async function list(
  context: AuthedContext,
  query: Omit<transfersRepository.TransferListFilters, "scope">,
): Promise<{ rows: TransferDto[]; total: number }> {
  const branchId = query.branchId ?? context.branchId ?? undefined;
  if (branchId && !isBranchVisible(context, branchId)) {
    throw forbidden("You do not have access to this branch");
  }
  if (query.direction !== "all" && !branchId) {
    throw invalid("query.branchId", "Choose a branch to list incoming or outgoing transfers");
  }
  const scope = context.actor.branchIds;
  const result = await transfersRepository.listTransfers(db, {
    ...query,
    branchId,
    scope: scope === "all" ? null : [...scope],
  });
  return { rows: await toDtos(context, result.rows), total: result.total };
}

export function get(context: AuthedContext, id: string): Promise<TransferDto> {
  return reload(context, id);
}

/**
 * Requests a transfer. Either side may raise it — the branch that needs the stock or the branch
 * that sends it — so the requester must work in one of the two branches. Idempotent on `id`.
 */
export interface CreateTransferInput {
  id: string;
  fromBranchId: string;
  toBranchId: string;
  notes: string | null;
  lines: readonly {
    variantId: string;
    qtyMilli: number;
    unitPricePaisa?: number | null | undefined;
  }[];
}

export async function create(
  context: AuthedContext,
  body: CreateTransferInput,
): Promise<{ transfer: TransferDto; created: boolean }> {
  const existing = await transfersRepository.findTransfer(db, body.id);
  if (existing) {
    if (!isVisible(context, existing)) throw idTaken();
    return { transfer: await reload(context, body.id), created: false };
  }
  if (!isBranchVisible(context, body.fromBranchId) && !isBranchVisible(context, body.toBranchId)) {
    throw forbidden("You can only request transfers from or to your own branches");
  }
  await db.transaction((tx) => createIn(tx, context, body));
  return { transfer: await reload(context, body.id), created: true };
}

/** Requests a transfer inside the caller's transaction (replenishment, cross-dock). */
export async function createIn(
  tx: Tx,
  context: AuthedContext,
  body: CreateTransferInput,
): Promise<{ number: string }> {
  await requireActiveBranches(tx, [body.fromBranchId, body.toBranchId]);
  // ORG-13, D-159 (Q-ORG13): goods moving to another company are sold to it.
  const entities = await entityOfBranches(tx, [body.fromBranchId, body.toBranchId]);
  const sellerEntityId = entities.get(body.fromBranchId) ?? null;
  const buyerEntityId = entities.get(body.toBranchId) ?? null;
  const intercompany = sellerEntityId !== buyerEntityId;
  const variants = await stockVariants(
    tx,
    body.lines.map((line) => line.variantId),
  );
  for (const line of body.lines) {
    assertWholeQty(requireStockVariant(variants, line.variantId), line.qtyMilli);
  }
  const number = await issueNumber(tx, {
    branchId: body.fromBranchId,
    docType: "transfer",
    businessDate: today(),
  });
  await transfersRepository.insertTransfer(
    tx,
    {
      id: body.id,
      number,
      fromBranchId: body.fromBranchId,
      toBranchId: body.toBranchId,
      status: "requested",
      notes: body.notes,
      requestedBy: context.actor.id,
      ...(intercompany ? { sellerEntityId, buyerEntityId } : {}),
    },
    body.lines.map((line, index) => ({
      id: newId(),
      transferId: body.id,
      lineNo: index + 1,
      variantId: line.variantId,
      qtyMilli: line.qtyMilli,
      unitPricePaisa: intercompany ? (line.unitPricePaisa ?? null) : null,
    })),
  );
  await audit.record(tx, context, {
    action: "transfer.requested",
    entityType: "transfer",
    entityId: body.id,
    branchId: body.fromBranchId,
    after: {
      number,
      fromBranchId: body.fromBranchId,
      toBranchId: body.toBranchId,
      lines: body.lines.length,
    },
  });
  return { number };
}

/** Matches the body's lines to the transfer's lines; every expected line must be listed once. */
function matchLines<L extends { itemId: string }>(
  items: readonly TransferItemRow[],
  lines: readonly L[],
  isExpected: (item: TransferItemRow) => boolean,
): Map<string, L> {
  const byId = new Map(items.map((item) => [item.id, item]));
  const matched = new Map<string, L>();
  for (const [index, line] of lines.entries()) {
    if (!byId.has(line.itemId)) {
      throw invalid(`lines.${index}.itemId`, "This line is not on the transfer");
    }
    matched.set(line.itemId, line);
  }
  const missing = items.filter((item) => isExpected(item) && !matched.has(item.id));
  if (missing.length > 0) {
    throw new AppError("VALIDATION_FAILED", "Every line of the transfer needs a quantity", [
      {
        path: "lines",
        message: `Missing line ${missing.map((item) => item.lineNo).join(", ")}`,
      },
    ]);
  }
  return matched;
}

/**
 * Dispatches a requested transfer from the sending branch: each line leaves at the sender's
 * average cost (`transfer_out`), from the batch named or first-expiry-first-out.
 */
export interface DispatchTransferInput {
  fromLocationId: string | null;
  vehicleNo?: string | null | undefined;
  carrierName?: string | null | undefined;
  lines: readonly {
    itemId: string;
    qtyMilli: number;
    batchId: string | null;
    /** D-159 (Q-SER1): one per piece of a serial-tracked product. */
    serialNos?: readonly string[];
    /** D-159 (Q-ORG13): an inter-company sale's unit price excluding VAT. */
    unitPricePaisa?: number | null | undefined;
  }[];
}

export async function dispatch(
  context: AuthedContext,
  id: string,
  body: DispatchTransferInput,
): Promise<TransferDto> {
  await assertNoShipment(id, "dispatch");
  await db.transaction((tx) => dispatchIn(tx, context, id, body));
  return reload(context, id);
}

/** Dispatches inside the caller's transaction (a shipment dispatches its transfer). */
export async function dispatchIn(
  tx: Tx,
  context: AuthedContext,
  id: string,
  body: DispatchTransferInput,
): Promise<{ challanNo: string | null; invoiceNo: string | null }> {
  const transfer = await lockVisible(tx, context, id);
  if (!isBranchVisible(context, transfer.fromBranchId)) {
    throw forbidden("Only the sending branch can dispatch this transfer");
  }
  if (transfer.status !== "requested") {
    throw invalidState("Only a requested transfer can be dispatched", transfer.status);
  }
  const [, toBranch] = await requireActiveBranches(tx, [
    transfer.fromBranchId,
    transfer.toBranchId,
  ]);
  const items = await transfersRepository.itemsOf(tx, [id]);
  const lines = matchLines(items, body.lines, () => true);
  for (const [index, line] of body.lines.entries()) {
    const item = items.find((candidate) => candidate.id === line.itemId);
    if (item && line.qtyMilli > item.qtyMilli) {
      throw invalid(`lines.${index}.qtyMilli`, "More than was requested");
    }
  }
  if (body.lines.every((line) => line.qtyMilli === 0)) {
    throw invalid("lines", "Nothing is being sent; cancel the transfer instead");
  }
  const location = await resolveLocation(tx, transfer.fromBranchId, body.fromLocationId);
  const businessDate = today();
  await ledger.lockVariants(
    tx,
    transfer.fromBranchId,
    items.map((item) => item.variantId),
  );
  let valuePaisa = paisa(0);
  for (const item of items) {
    const line = lines.get(item.id);
    if (!line || line.qtyMilli === 0) {
      await transfersRepository.updateItem(tx, item.id, { dispatchedMilli: 0 });
      continue;
    }
    const issued = await ledger.issue(tx, context, {
      branchId: transfer.fromBranchId,
      locationId: location.id,
      variantId: item.variantId,
      type: "transfer_out",
      qtyMilli: line.qtyMilli,
      batchId: line.batchId,
      ref: {
        refType: REF_TYPE,
        refId: id,
        businessDate,
        note: `To ${toBranch?.code ?? "branch"}`,
      },
    });
    await transfersRepository.updateItem(tx, item.id, {
      dispatchedMilli: line.qtyMilli,
      unitCostPaisa: issued.unitCostPaisa,
    });
    await transfersRepository.insertItemBatches(
      tx,
      issued.parts.map((part) => ({
        id: newId(),
        transferItemId: item.id,
        batchId: part.batchId,
        qtyMilli: part.qtyMilli,
      })),
    );
    valuePaisa = addPaisa(valuePaisa, issued.valuePaisa as Paisa);
  }
  // D-159 (Q-SER1): serial-tracked units travel named, one serial per piece.
  await serials.issueOut(tx, context, {
    branchId: transfer.fromBranchId,
    lines: items.flatMap((item) => {
      const line = lines.get(item.id);
      return line && line.qtyMilli > 0
        ? [
            {
              id: item.id,
              lineNo: item.lineNo,
              variantId: item.variantId,
              qtyMilli: line.qtyMilli,
              serialNos: line.serialNos ?? [],
            },
          ]
        : [];
    }),
    to: "in_transit",
    refType: REF_TYPE,
    refId: id,
    transferId: id,
  });
  // D-159 (Q-ORG13): to another legal entity the goods are sold, with the seller's Mushak-6.3.
  const sale = intercompany.isIntercompany(transfer)
    ? await intercompany.dispatch(tx, context, {
        transfer,
        prices: new Map(body.lines.map((line) => [line.itemId, line.unitPricePaisa])),
        businessDate,
        costPaisa: valuePaisa,
      })
    : null;
  // ACC-02: the goods leave the sender's inventory and are in transit (no branch) at cost.
  if (!sale && valuePaisa > 0) {
    await posting.post(tx, context, {
      sourceType: "transfer_dispatch",
      sourceId: id,
      businessDate,
      branchId: transfer.fromBranchId,
      memo: `Transfer ${transfer.number} dispatched`,
      lines: [
        { account: "inventory", debitPaisa: valuePaisa, branchId: null, memo: "In transit" },
        { account: "inventory", creditPaisa: valuePaisa },
      ],
    });
  }
  // VAT-10: the Mushak-6.5 challan that travels with the goods, numbered by the sender (a sale to
  // another entity travels with its Mushak-6.3 instead).
  const challanNo = sale
    ? null
    : await issueNumber(tx, {
        branchId: transfer.fromBranchId,
        docType: "vat_transfer_challan",
        businessDate,
      });
  await transfersRepository.updateTransfer(tx, id, {
    status: "dispatched",
    challanNo,
    vehicleNo: body.vehicleNo ?? null,
    carrierName: body.carrierName ?? null,
    fromLocationId: location.id,
    dispatchDate: businessDate,
    dispatchedBy: context.actor.id,
    dispatchedAt: new Date(),
  });
  await audit.record(tx, context, {
    action: "transfer.dispatched",
    entityType: "transfer",
    entityId: id,
    branchId: transfer.fromBranchId,
    before: { status: transfer.status },
    after: {
      status: "dispatched",
      number: transfer.number,
      challanNo,
      invoiceNo: sale?.invoiceNo ?? null,
      location: location.code,
      valuePaisa,
      lines: body.lines.filter((line) => line.qtyMilli > 0).length,
    },
  });
  await links.syncReplenishment(tx, id, "dispatched");
  return { challanNo, invoiceNo: sale?.invoiceNo ?? null };
}

/**
 * Receives a dispatched transfer at the receiving branch. The whole dispatched quantity comes in
 * at the sender's dispatch cost (`transfer_in`), batch for batch. What the receiver did not find
 * is raised as ONE pending `transit_loss` adjustment at the receiving branch; approving it writes
 * the missing units off, rejecting it leaves them on the books to be looked for.
 */
export interface ReceiveTransferInput {
  toLocationId: string | null;
  lines: readonly { itemId: string; receivedMilli: number; serialNos?: readonly string[] }[];
  note: string | null;
}

export async function receive(
  context: AuthedContext,
  id: string,
  body: ReceiveTransferInput,
): Promise<TransferDto> {
  await assertNoShipment(id, "receive");
  await db.transaction((tx) => receiveIn(tx, context, id, body));
  return reload(context, id);
}

/** Receives inside the caller's transaction (a shipment receives its transfer). */
export async function receiveIn(
  tx: Tx,
  context: AuthedContext,
  id: string,
  body: ReceiveTransferInput,
): Promise<{ locationId: string }> {
  const transfer = await lockVisible(tx, context, id);
  if (!isBranchVisible(context, transfer.toBranchId)) {
    throw forbidden("Only the receiving branch can receive this transfer");
  }
  if (transfer.status !== "dispatched") {
    throw invalidState("Only a dispatched transfer can be received", transfer.status);
  }
  const items = await transfersRepository.itemsOf(tx, [id]);
  const lines = matchLines(items, body.lines, (item) => (item.dispatchedMilli ?? 0) > 0);
  const variants = await stockVariants(
    tx,
    items.map((item) => item.variantId),
  );
  for (const [index, line] of body.lines.entries()) {
    const item = items.find((candidate) => candidate.id === line.itemId);
    if (!item) continue;
    if (line.receivedMilli > (item.dispatchedMilli ?? 0)) {
      throw invalid(`lines.${index}.receivedMilli`, "More than was dispatched");
    }
    assertWholeQty(requireStockVariant(variants, item.variantId), line.receivedMilli);
  }
  const location = await resolveLocation(tx, transfer.toBranchId, body.toLocationId);
  const businessDate = today();
  const sold = intercompany.isIntercompany(transfer);
  const parts = await transfersRepository.itemBatchesOf(
    tx,
    items.map((item) => item.id),
  );
  const senderBatches = await batchInfos(
    tx,
    parts.map((part) => part.batchId),
  );
  await ledger.lockVariants(
    tx,
    transfer.toBranchId,
    items.map((item) => item.variantId),
  );
  // D-159 (Q-SER1): the units travelling with it arrive; the receiver names them when short.
  const missingSerials = await serials.arrive(tx, context, {
    transferId: id,
    toBranchId: transfer.toBranchId,
    lines: items
      .filter((item) => (item.dispatchedMilli ?? 0) > 0)
      .map((item) => ({
        id: item.id,
        lineNo: item.lineNo,
        variantId: item.variantId,
        receivedMilli: lines.get(item.id)?.receivedMilli ?? 0,
        serialNos: lines.get(item.id)?.serialNos ?? [],
      })),
  });
  const shortages: TransitLossLine[] = [];
  let shortMilli = 0;
  let receivedValuePaisa = paisa(0);
  for (const item of items) {
    const dispatched = item.dispatchedMilli ?? 0;
    const received = lines.get(item.id)?.receivedMilli ?? 0;
    const arrived: { batchId: string | null; qtyMilli: number; expiryDate: string | null }[] = [];
    const ownParts = parts.filter((candidate) => candidate.transferItemId === item.id);
    // D-159 (Q-ORG13): bought goods come in at the inter-company price, not the seller's cost.
    const boughtAt = sold ? intercompany.partValues(item, ownParts) : null;
    for (const part of ownParts) {
      const senderBatch = part.batchId ? senderBatches.get(part.batchId) : undefined;
      const result = await ledger.receive(tx, context, {
        branchId: transfer.toBranchId,
        locationId: location.id,
        variantId: item.variantId,
        type: "transfer_in",
        qtyMilli: part.qtyMilli,
        valuePaisa: boughtAt?.get(part.id) ?? partValue(item.unitCostPaisa, part.qtyMilli),
        newBatch: senderBatch
          ? {
              batchNo: senderBatch.batchNo,
              expiryDate: senderBatch.expiryDate,
              manufactureDate: senderBatch.manufactureDate,
              mrpPaisa: senderBatch.mrpPaisa,
              // SRM-09: a consignment supplier's goods stay its own at the receiving branch.
              ownership: senderBatch.ownership,
              consignmentSupplierId: senderBatch.consignmentSupplierId,
            }
          : null,
        ref: { refType: REF_TYPE, refId: id, businessDate, note: body.note },
      });
      receivedValuePaisa = addPaisa(receivedValuePaisa, paisa(result.valuePaisa));
      if (result.batchId) {
        await transfersRepository.setReceivedBatch(tx, part.id, result.batchId);
      }
      arrived.push({
        batchId: result.batchId,
        qtyMilli: part.qtyMilli,
        expiryDate: senderBatch?.expiryDate ?? null,
      });
    }
    await transfersRepository.updateItem(tx, item.id, { receivedMilli: received });
    // The receiver reports one quantity per line; a shortage is taken from the batches that
    // expire last, so the stock that stays on the books is the stock to sell first.
    let missing = dispatched - received;
    shortMilli += missing;
    for (const part of arrived.sort(latestExpiryFirst)) {
      if (missing === 0) break;
      const take = Math.min(missing, part.qtyMilli);
      shortages.push({
        variantId: item.variantId,
        locationId: location.id,
        batchId: part.batchId,
        shortMilli: take,
        serialNos: (missingSerials.get(item.variantId) ?? []).splice(0, Math.floor(take / 1000)),
      });
      missing -= take;
    }
  }
  const shortage =
    shortages.length > 0
      ? await raiseTransitLoss(tx, context, {
          branchId: transfer.toBranchId,
          transferId: id,
          transferNumber: transfer.number,
          businessDate,
          lines: shortages,
        })
      : null;
  // ACC-02: the goods in transit join the receiver's inventory; a paisa of rounding between the
  // dispatched and received values goes to COGS. Shortages are written off by their adjustment.
  const inTransit = sold
    ? intercompany.inTransitValue(items.filter((item) => (item.dispatchedMilli ?? 0) > 0))
    : await posting.postedAmount(tx, "transfer_dispatch", id);
  if (inTransit > 0 || receivedValuePaisa > 0) {
    const rounding = subtractPaisa(receivedValuePaisa, paisa(inTransit));
    await posting.post(tx, context, {
      sourceType: "transfer_receipt",
      sourceId: id,
      businessDate,
      branchId: transfer.toBranchId,
      memo: `Transfer ${transfer.number} received`,
      lines: [
        { account: "inventory", debitPaisa: receivedValuePaisa },
        { account: "inventory", creditPaisa: inTransit, branchId: null, memo: "In transit" },
        rounding > 0
          ? { account: "cogs", creditPaisa: rounding, memo: "Transfer rounding" }
          : { account: "cogs", debitPaisa: -rounding, memo: "Transfer rounding" },
      ],
    });
  }
  await transfersRepository.updateTransfer(tx, id, {
    status: "received",
    toLocationId: location.id,
    receiveDate: businessDate,
    receiveNote: body.note,
    shortageAdjustmentId: shortage?.id ?? null,
    receivedBy: context.actor.id,
    receivedAt: new Date(),
  });
  await audit.record(tx, context, {
    action: "transfer.received",
    entityType: "transfer",
    entityId: id,
    branchId: transfer.toBranchId,
    before: { status: transfer.status },
    after: {
      status: "received",
      number: transfer.number,
      location: location.code,
      shortMilli,
      shortageAdjustmentId: shortage?.id ?? null,
      shortageAdjustmentNumber: shortage?.number ?? null,
      shortageValuePaisa: shortage?.valuePaisa ?? 0,
    },
    reason: body.note,
  });
  await links.syncReplenishment(tx, id, "received");
  return { locationId: location.id };
}

/** Cancels a transfer nobody has dispatched yet; either branch may. */
export async function cancel(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<TransferDto> {
  await assertNoShipment(id, "cancel");
  await db.transaction(async (tx) => {
    const transfer = await lockVisible(tx, context, id);
    if (transfer.status !== "requested") {
      throw invalidState("Only a requested transfer can be cancelled", transfer.status);
    }
    const pickList = await links.livePickListOfTransfer(tx, id);
    if (pickList) {
      throw invalidState(`Cancel pick list ${pickList.number} first`, transfer.status);
    }
    await transfersRepository.updateTransfer(tx, id, {
      status: "cancelled",
      cancelledBy: context.actor.id,
      cancelledAt: new Date(),
      cancelReason: reason,
    });
    await audit.record(tx, context, {
      action: "transfer.cancelled",
      entityType: "transfer",
      entityId: id,
      branchId: transfer.fromBranchId,
      before: { status: transfer.status },
      after: { status: "cancelled", number: transfer.number },
      reason,
    });
    await links.syncReplenishment(tx, id, "cancelled");
  });
  return reload(context, id);
}

function partValue(unitCostPaisa: number | null, qtyMilli: number): Paisa {
  return lineAmount(paisa(unitCostPaisa ?? 0), milliQty(qtyMilli));
}
