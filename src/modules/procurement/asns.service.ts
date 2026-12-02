/**
 * Advance shipping notices (SRM-07). The supplier sends one from the portal against an open
 * purchase order (supplier-portal/collaboration.service); staff see what is coming and receive
 * against it — a draft goods receipt filled from the notice at the order's costs. Posting that
 * receipt marks the notice received (D-136).
 */
import {
  milliQty,
  paisa,
  type AsnDto,
  type asnListQuerySchema,
  type GoodsReceiptDto,
  type receiveAsnBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { notFound } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { invalidState } from "../inventory/doc-support";
import { assertBranchInScope, branchRefs, isBranchVisible, lineVariants } from "../inventory/scope";
import { supplierRefs } from "../purchasing/common";
import * as receipts from "../purchasing/goods-receipts.service";
import * as ordersRepository from "../purchasing/purchase-orders.repository";
import * as repository from "./collaboration.repository";
import type { AsnRow } from "./collaboration.repository";

/** Builds ASN DTOs; `database` must be able to read the orders and receipts named. */
export async function asnDtos(database: DbOrTx, rows: readonly AsnRow[]): Promise<AsnDto[]> {
  const items = await repository.asnItemsOf(
    database,
    rows.map((row) => row.id),
  );
  const orders = await Promise.all(
    [...new Set(rows.map((row) => row.purchaseOrderId))].map((id) =>
      ordersRepository.findOrder(database, id),
    ),
  );
  const orderMap = new Map(orders.flatMap((order) => (order ? [[order.id, order] as const] : [])));
  const [suppliers, branchMap, variantMap] = await Promise.all([
    supplierRefs(
      database,
      rows.map((row) => row.supplierId),
    ),
    branchRefs(
      database,
      [...orderMap.values()].map((order) => order.branchId),
    ),
    lineVariants(
      database,
      items.map((item) => item.variantId),
    ),
  ]);
  const receiptNumbers = new Map<string, string | null>();
  for (const row of rows) {
    if (!row.goodsReceiptId) continue;
    const receipt = await receipts.receiptNumber(database, row.goodsReceiptId);
    receiptNumbers.set(row.goodsReceiptId, receipt);
  }
  return rows.map((row) => {
    const supplier = suppliers.get(row.supplierId);
    const order = orderMap.get(row.purchaseOrderId);
    const branch = order ? branchMap.get(order.branchId) : undefined;
    if (!supplier || !order || !branch) throw notFound("ASN");
    return {
      id: row.id,
      number: row.number,
      supplier,
      branch,
      purchaseOrder: { id: order.id, number: order.number },
      status: row.status,
      expectedAt: row.expectedAt?.toISOString() ?? null,
      vehicleNo: row.vehicleNo,
      note: row.note,
      lines: items
        .filter((item) => item.asnId === row.id)
        .map((item) => {
          const variant = variantMap.get(item.variantId);
          return {
            lineNo: item.lineNo,
            purchaseOrderItemId: item.purchaseOrderItemId,
            variant: {
              sku: variant?.sku ?? "",
              name: variant?.name ?? "",
              productName: variant?.productName ?? "",
            },
            qtyMilli: item.qtyMilli,
            batchNo: item.batchNo,
            expiryDate: item.expiryDate,
          };
        }),
      goodsReceipt: row.goodsReceiptId
        ? { id: row.goodsReceiptId, number: receiptNumbers.get(row.goodsReceiptId) ?? null }
        : null,
      submittedAt: row.submittedAt.toISOString(),
    };
  });
}

async function loadVisible(context: AuthedContext, id: string) {
  const row = await repository.findAsn(db, id);
  const order = row ? await ordersRepository.findOrder(db, row.purchaseOrderId) : undefined;
  if (!row || !order || !isBranchVisible(context, order.branchId)) throw notFound("ASN");
  return { row, order };
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof asnListQuerySchema>,
): Promise<{ rows: AsnDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { page, pageSize, ...filters } = query;
  const result = await repository.listAsns(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize },
  );
  return { rows: await asnDtos(db, result.rows), total: result.total };
}

export async function get(context: AuthedContext, id: string): Promise<AsnDto> {
  const { row } = await loadVisible(context, id);
  const [dto] = await asnDtos(db, [row]);
  if (!dto) throw notFound("ASN");
  return dto;
}

/**
 * Receives against an ASN: a draft goods receipt at the order's branch with the notice's lines,
 * batches and expiry dates at the order's costs. The receipt is checked and posted as usual.
 */
export async function receive(
  context: AuthedContext,
  id: string,
  body: z.output<typeof receiveAsnBodySchema>,
): Promise<GoodsReceiptDto> {
  const { row, order } = await loadVisible(context, id);
  assertBranchInScope(context, order.branchId);
  if (row.goodsReceiptId) {
    if (row.goodsReceiptId !== body.goodsReceiptId) {
      throw invalidState("Goods were already received against this notice", row.status);
    }
    return receipts.get(context, row.goodsReceiptId);
  }
  if (row.status !== "submitted") throw invalidState(`This notice is ${row.status}`, row.status);
  const items = await repository.asnItemsOf(db, [id]);
  const orderItems = await ordersRepository.orderItems(db, order.id);
  const costOf = new Map(orderItems.map((item) => [item.id, item.costPaisa]));
  const { receipt } = await receipts.create(
    { ...context, branchId: order.branchId },
    {
      id: body.goodsReceiptId,
      supplierId: row.supplierId,
      purchaseOrderId: order.id,
      supplierInvoiceNo: body.supplierInvoiceNo,
      supplierInvoiceDate: body.supplierInvoiceDate,
      mushakNo: null,
      mushakDate: null,
      mushakVatPaisa: null,
      mushakBin: null,
      locationId: body.locationId,
      discountPaisa: paisa(0),
      chargesPaisa: paisa(0),
      notes: `Received against ASN ${row.number}`,
      lines: items.map((item) => ({
        variantId: item.variantId,
        purchaseOrderItemId: item.purchaseOrderItemId,
        qtyMilli: milliQty(item.qtyMilli),
        freeQtyMilli: milliQty(0),
        costPaisa: paisa(
          item.purchaseOrderItemId ? (costOf.get(item.purchaseOrderItemId) ?? 0) : 0,
        ),
        lineTotalPaisa: undefined,
        vatPaisa: paisa(0),
        mrpPaisa: null,
        batchNo: item.batchNo,
        expiryDate: item.expiryDate,
        manufactureDate: null,
      })),
    },
  );
  await db.transaction(async (tx: Tx) => {
    const locked = await repository.lockAsn(tx, id);
    if (!locked || locked.goodsReceiptId) return;
    await repository.updateAsn(tx, id, { goodsReceiptId: receipt.id });
    await audit.record(tx, context, {
      action: "asn.received",
      entityType: "asn",
      entityId: id,
      branchId: order.branchId,
      after: { goodsReceiptId: receipt.id, lines: items.length },
    });
  });
  return receipt;
}
