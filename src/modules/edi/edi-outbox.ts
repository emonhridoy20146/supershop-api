/**
 * The EDI outbox (SRM-12, D-213). `audit.record` calls `enqueueEdi` for every audited change, in
 * the same transaction, like the webhook outbox: an approved purchase order, its cancellation
 * (when the order itself went over EDI) and a posted goods receipt of a supplier with an active
 * EDI connection become one outbound message, rendered now (the document as it stood) and sent
 * by the `edi-deliver` job (push) or kept for the supplier to pull.
 */
import type {
  EdiOrderDocumentDto,
  EdiOutboundDocumentDto,
  EdiOutboundType,
  EdiReceiptAdviceDocumentDto,
} from "@supershop/shared";
import type { Tx } from "../../db/client";
import { newId } from "../../lib/ids";
import { lineVariants } from "../inventory/scope";
import { findBranch } from "../org/branches.repository";
import * as receiptsRepository from "../purchasing/goods-receipts.repository";
import * as ordersRepository from "../purchasing/purchase-orders.repository";
import { render } from "./edi-documents";
import * as repository from "./edi.repository";

const TRIGGERS: ReadonlySet<string> = new Set([
  "purchase_order.approved",
  "purchase_order.cancelled",
  "goods_receipt.posted",
]);

/** Our UNB sender id when the connection names none. */
const DEFAULT_SENDER = "SUPERSHOP";

export interface EdiOutboxEntry {
  readonly action: string;
  readonly entityId: string | null;
  readonly at: Date;
}

interface Built {
  readonly connection: repository.ConnectionRow;
  readonly document: EdiOutboundDocumentDto;
  readonly type: EdiOutboundType;
  readonly branchId: string;
  readonly purchaseOrderId: string | null;
  readonly entity: { readonly type: string; readonly id: string; readonly number: string | null };
}

async function activeConnection(tx: Tx, supplierId: string) {
  const connection = await repository.connectionOfSupplier(tx, supplierId);
  return connection?.isActive ? connection : undefined;
}

async function orderDocument(
  tx: Tx,
  orderId: string,
  type: "order" | "order_cancel",
): Promise<Built | null> {
  const order = await ordersRepository.findOrder(tx, orderId);
  if (!order) return null;
  const connection = await activeConnection(tx, order.supplierId);
  if (!connection) return null;
  if (type === "order_cancel" && !(await repository.orderWasSent(tx, order.id))) return null;
  // Loaded when needed: the purchasing service itself records audit rows.
  const { documentOf } = await import("../purchasing/purchase-orders.service");
  const printed = await documentOf(order, connection.sendPrices, tx);
  const items = await ordersRepository.orderItems(tx, order.id);
  const variantOfLine = new Map(items.map((item) => [item.lineNo, item.variantId]));
  const gtins = await repository.gtinsOf(
    tx,
    items.map((item) => item.variantId),
  );
  const document: EdiOrderDocumentDto = {
    type,
    ref: "",
    orderNumber: order.number ?? order.id,
    orderDate: printed.orderDate,
    expectedDate: printed.expectedDate,
    note: printed.notes,
    buyer: { id: connection.ourId, name: printed.business.name, bin: printed.business.bin },
    supplier: {
      id: connection.partnerId,
      name: printed.supplier.name,
      code: printed.supplier.code,
    },
    deliverTo: {
      code: printed.branch.code,
      name: printed.branch.name,
      address: printed.branch.address,
    },
    lines: printed.lines.map((line) => ({
      lineNo: line.lineNo,
      sku: line.sku,
      gtin: gtins.get(variantOfLine.get(line.lineNo) ?? "") ?? null,
      name: `${line.productName} ${line.name}`.trim(),
      unitCode: line.unitCode,
      pack: line.pack,
      qtyMilli: line.qtyMilli,
      ...(line.costPaisa === undefined
        ? {}
        : { costPaisa: line.costPaisa, lineTotalPaisa: line.lineTotalPaisa ?? 0 }),
    })),
    ...(printed.totalPaisa === undefined ? {} : { totalPaisa: printed.totalPaisa }),
    ...(type === "order_cancel" ? { cancelReason: order.cancelReason } : {}),
  };
  return {
    connection,
    document,
    type,
    branchId: order.branchId,
    purchaseOrderId: order.id,
    entity: { type: "purchase_order", id: order.id, number: order.number },
  };
}

async function receiptDocument(tx: Tx, receiptId: string): Promise<Built | null> {
  const receipt = await receiptsRepository.findReceipt(tx, receiptId);
  if (!receipt) return null;
  const connection = await activeConnection(tx, receipt.supplierId);
  if (!connection) return null;
  const [items, order] = await Promise.all([
    receiptsRepository.receiptItems(tx, receipt.id),
    receipt.purchaseOrderId
      ? ordersRepository.findOrder(tx, receipt.purchaseOrderId)
      : Promise.resolve(undefined),
  ]);
  const orderItems = order ? await ordersRepository.orderItems(tx, order.id) : [];
  const orderLineOf = new Map(orderItems.map((item) => [item.id, item.lineNo]));
  const variantIds = items.map((item) => item.variantId);
  const [variants, gtins, branch] = await Promise.all([
    lineVariants(tx, variantIds),
    repository.gtinsOf(tx, variantIds),
    findBranch(tx, receipt.branchId),
  ]);
  const document: EdiReceiptAdviceDocumentDto = {
    type: "receipt_advice",
    ref: "",
    receiptNumber: receipt.number ?? receipt.id,
    receivedDate: receipt.businessDate,
    orderNumber: order?.number ?? null,
    deliverTo: { code: branch?.code ?? "", name: branch?.name ?? "" },
    lines: items.map((item) => ({
      lineNo: item.lineNo,
      orderLineNo: item.purchaseOrderItemId
        ? (orderLineOf.get(item.purchaseOrderItemId) ?? null)
        : null,
      sku: variants.get(item.variantId)?.sku ?? "",
      gtin: gtins.get(item.variantId) ?? null,
      receivedMilli: item.qtyMilli + item.freeQtyMilli,
      batchNo: item.batchNo,
      expiryDate: item.expiryDate,
    })),
  };
  return {
    connection,
    document,
    type: "receipt_advice",
    branchId: receipt.branchId,
    purchaseOrderId: receipt.purchaseOrderId,
    entity: { type: "goods_receipt", id: receipt.id, number: receipt.number },
  };
}

const BUILDERS: Readonly<Record<string, (tx: Tx, id: string) => Promise<Built | null>>> = {
  "purchase_order.approved": (tx, id) => orderDocument(tx, id, "order"),
  "purchase_order.cancelled": (tx, id) => orderDocument(tx, id, "order_cancel"),
  "goods_receipt.posted": receiptDocument,
};

/** Writes the outbound message an audited change raises, if any. */
export async function enqueueEdi(tx: Tx, entry: EdiOutboxEntry): Promise<boolean> {
  if (!TRIGGERS.has(entry.action) || !entry.entityId) return false;
  const build = BUILDERS[entry.action];
  const built = build ? await build(tx, entry.entityId) : null;
  if (!built) return false;
  const { connection } = built;
  const controlRef = String(await repository.nextControlNo(tx, connection.id));
  const document = { ...built.document, ref: controlRef };
  const payload = render(
    document,
    connection.format,
    {
      senderId: connection.ourId ?? DEFAULT_SENDER,
      recipientId: connection.partnerId,
      controlRef,
      at: entry.at,
    },
    connection.sendPrices,
  );
  await repository.insertMessage(tx, {
    id: newId(),
    connectionId: connection.id,
    supplierId: connection.supplierId,
    branchId: built.branchId,
    direction: "out",
    documentType: built.type,
    format: connection.format,
    controlRef,
    payload,
    status: "pending",
    entityType: built.entity.type,
    entityId: built.entity.id,
    entityNumber: built.entity.number,
    purchaseOrderId: built.purchaseOrderId,
    // Push: due now. Pull: waits for the supplier.
    nextAttemptAt: connection.outboundUrl ? entry.at : null,
  });
  return true;
}
