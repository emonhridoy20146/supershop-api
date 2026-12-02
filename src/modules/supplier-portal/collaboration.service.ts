/**
 * What a supplier does in the portal (task 6.8, D-136): answers purchase orders (SRM-08), sends
 * advance shipping notices (SRM-07) and keeps its documents current (SRM-10). The supplier comes
 * from the signed-in account; reads run under RLS (`asSupplier`), writes run as the application
 * role but only ever on rows of that supplier, checked here.
 */
import {
  BUSINESS_RULES,
  businessDateOf,
  formatQty,
  milliQty,
  type AsnDto,
  type ConsignmentSettlementDto,
  type SupplierDocumentDto,
  type SupplierDocumentState,
  type createAsnBodySchema,
  type createSupplierDocumentBodySchema,
  type respondPurchaseOrderBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db } from "../../db/client";
import { AppError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { idTaken, invalidState } from "../inventory/doc-support";
import { readAttached } from "../files/files.service";
import { notify } from "../notifications/notify";
import { issueNumber } from "../org/number-series.service";
import { asnDtos } from "../procurement/asns.service";
import * as collaboration from "../procurement/collaboration.repository";
import * as consignmentRepository from "../procurement/consignment.repository";
import { settlementDtos } from "../procurement/consignment.service";
import * as documents from "../procurement/supplier-documents.service";
import * as ordersRepository from "../purchasing/purchase-orders.repository";
import { asSupplier } from "./scope";
import { supplierIdOf } from "./portal.service";

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

const OPEN_STATUSES = new Set(["approved", "partial"]);

/** An order of this supplier, locked; anything else is "not found". */
async function lockOwnOrder(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  supplierId: string,
  id: string,
) {
  const order = await ordersRepository.lockOrder(tx, id);
  if (!order || order.supplierId !== supplierId || order.status === "draft") {
    throw notFound("Purchase order");
  }
  return order;
}

/** SRM-08: confirms, declines or proposes changes; answering again replaces the answer. */
export async function respond(
  context: AuthedContext,
  id: string,
  body: z.output<typeof respondPurchaseOrderBodySchema>,
): Promise<void> {
  const supplierId = await supplierIdOf(context);
  await db.transaction(async (tx) => {
    const order = await lockOwnOrder(tx, supplierId, id);
    if (order.status !== "approved") {
      throw ruleError(
        BUSINESS_RULES.PO_NOT_OPEN,
        `Order ${order.number ?? ""} can no longer be answered`,
        {
          status: order.status,
        },
      );
    }
    const items = await ordersRepository.orderItems(tx, id);
    for (const [index, line] of body.lines.entries()) {
      if (!items.some((item) => item.id === line.itemId)) {
        throw invalid(`lines.${index}.itemId`, "This line is not on the order");
      }
    }
    await ordersRepository.updateOrder(tx, id, {
      supplierResponse: body.response,
      supplierResponseNote: body.note,
      supplierProposal:
        body.response === "changes_proposed"
          ? { expectedDate: body.expectedDate, lines: body.lines }
          : null,
      supplierRespondedAt: new Date(),
      supplierRespondedBy: context.actor.id,
      updatedAt: new Date(),
    });
    const verb =
      body.response === "confirmed"
        ? "confirmed"
        : body.response === "declined"
          ? "declined"
          : "proposed changes to";
    for (const audience of [
      ...(order.createdBy ? [{ userId: order.createdBy }] : []),
      { roleKey: "purchaser" },
    ]) {
      await notify(tx, {
        audience,
        branchId: order.branchId,
        type: `purchase_order.${body.response}`,
        title: `The supplier ${verb} order ${order.number ?? ""}`.trim(),
        body: body.note,
        link: `/purchasing/orders/${id}`,
        data: { purchaseOrderId: id },
      });
    }
    await audit.record(tx, context, {
      action: "purchase_order.supplier_responded",
      entityType: "purchase_order",
      entityId: id,
      branchId: order.branchId,
      before: { response: order.supplierResponse },
      after: {
        response: body.response,
        proposedLines: body.lines.length,
        proposedDate: body.expectedDate,
      },
      reason: body.note,
    });
  });
}

/** SRM-07: an advance shipping notice against an open order of this supplier. Idempotent on `id`. */
export async function createAsn(
  context: AuthedContext,
  body: z.output<typeof createAsnBodySchema>,
): Promise<AsnDto> {
  const supplierId = await supplierIdOf(context);
  const existing = await collaboration.findAsn(db, body.id);
  if (existing) {
    if (existing.supplierId !== supplierId) throw idTaken();
    return asn(context, body.id);
  }
  await db.transaction(async (tx) => {
    const order = await lockOwnOrder(tx, supplierId, body.purchaseOrderId);
    if (!OPEN_STATUSES.has(order.status)) {
      throw ruleError(
        BUSINESS_RULES.PO_NOT_OPEN,
        `Order ${order.number ?? ""} is ${order.status}`,
        {
          status: order.status,
        },
      );
    }
    const items = await ordersRepository.orderItems(tx, order.id);
    const shipped = await collaboration.shippedOnAsns(tx, order.id);
    const asked = new Map<string, number>();
    for (const [index, line] of body.lines.entries()) {
      const item = items.find((candidate) => candidate.id === line.purchaseOrderItemId);
      if (!item)
        throw invalid(`lines.${index}.purchaseOrderItemId`, "This line is not on the order");
      asked.set(item.id, (asked.get(item.id) ?? 0) + line.qtyMilli);
    }
    for (const [itemId, qty] of asked) {
      const item = items.find((candidate) => candidate.id === itemId);
      if (!item) continue;
      const open = item.qtyMilli - item.receivedMilli - (shipped.get(itemId) ?? 0);
      if (qty > open) {
        throw ruleError(
          BUSINESS_RULES.ASN_QTY_EXCEEDED,
          `Line ${item.lineNo} has ${formatQty(milliQty(Math.max(open, 0)))} still to send`,
          { purchaseOrderItemId: itemId, openMilli: Math.max(open, 0) },
        );
      }
    }
    const number = await issueNumber(tx, {
      branchId: order.branchId,
      docType: "asn",
      businessDate: businessDateOf(new Date()),
    });
    await collaboration.insertAsn(
      tx,
      {
        id: body.id,
        number,
        supplierId,
        purchaseOrderId: order.id,
        expectedAt: body.expectedAt ? new Date(body.expectedAt) : null,
        vehicleNo: body.vehicleNo,
        note: body.note,
        status: "submitted",
        submittedAt: new Date(),
        submittedBy: context.actor.id,
      },
      body.lines.map((line, index) => ({
        id: newId(),
        asnId: body.id,
        lineNo: index + 1,
        purchaseOrderItemId: line.purchaseOrderItemId,
        variantId: items.find((item) => item.id === line.purchaseOrderItemId)?.variantId ?? "",
        qtyMilli: line.qtyMilli,
        batchNo: line.batchNo,
        expiryDate: line.expiryDate,
      })),
    );
    await notify(tx, {
      audience: { roleKey: "purchaser" },
      branchId: order.branchId,
      type: "asn.submitted",
      title: `Goods on the way for order ${order.number ?? ""}: ASN ${number}`,
      body: body.expectedAt ? `Expected ${body.expectedAt}` : null,
      link: `/purchasing/asns/${body.id}`,
      data: { asnId: body.id, purchaseOrderId: order.id },
    });
    await audit.record(tx, context, {
      action: "asn.submitted",
      entityType: "asn",
      entityId: body.id,
      branchId: order.branchId,
      after: {
        number,
        purchaseOrderId: order.id,
        lines: body.lines.length,
        expectedAt: body.expectedAt,
      },
    });
  });
  return asn(context, body.id);
}

/** The supplier withdraws a notice nothing has been received against. */
export async function cancelAsn(
  context: AuthedContext,
  id: string,
  reason: string,
): Promise<AsnDto> {
  const supplierId = await supplierIdOf(context);
  await db.transaction(async (tx) => {
    const row = await collaboration.lockAsn(tx, id);
    if (!row || row.supplierId !== supplierId) throw notFound("ASN");
    if (row.status === "cancelled") return;
    if (row.status !== "submitted" || row.goodsReceiptId) {
      throw invalidState("Goods were already received against this notice", row.status);
    }
    await collaboration.updateAsn(tx, id, { status: "cancelled" });
    await audit.record(tx, context, {
      action: "asn.cancelled",
      entityType: "asn",
      entityId: id,
      branchId: null,
      before: { status: row.status },
      after: { status: "cancelled" },
      reason,
    });
  });
  return asn(context, id);
}

export async function asns(
  context: AuthedContext,
  query: {
    page: number;
    pageSize: number;
    status?: "submitted" | "received" | "cancelled" | undefined;
    purchaseOrderId?: string | undefined;
  },
): Promise<{ rows: AsnDto[]; total: number }> {
  const supplierId = await supplierIdOf(context);
  const result = await asSupplier(supplierId, (tx) =>
    collaboration.listAsns(
      tx,
      { scope: "all", supplierId, status: query.status, purchaseOrderId: query.purchaseOrderId },
      query,
    ),
  );
  return { rows: await asnDtos(db, result.rows), total: result.total };
}

export async function asn(context: AuthedContext, id: string): Promise<AsnDto> {
  const supplierId = await supplierIdOf(context);
  const row = await asSupplier(supplierId, (tx) => collaboration.findAsn(tx, id));
  if (!row) throw notFound("ASN");
  const [dto] = await asnDtos(db, [row]);
  if (!dto) throw notFound("ASN");
  return dto;
}

/** SRM-10: the supplier adds one of its documents. Idempotent on `id`. */
export async function addDocument(
  context: AuthedContext,
  body: z.output<typeof createSupplierDocumentBodySchema>,
): Promise<SupplierDocumentDto> {
  const supplierId = await supplierIdOf(context);
  const existing = await collaboration.findDocument(db, body.id);
  if (existing && existing.supplierId !== supplierId) throw idTaken();
  if (!existing) await db.transaction((tx) => documents.addIn(tx, context, supplierId, body));
  return document(context, body.id);
}

export async function listDocuments(
  context: AuthedContext,
  query: { status: "active" | "inactive" | "all"; state?: SupplierDocumentState | undefined },
): Promise<SupplierDocumentDto[]> {
  const supplierId = await supplierIdOf(context);
  const rows = await asSupplier(supplierId, (tx) =>
    collaboration.documentsOf(tx, supplierId, query.status),
  );
  const dtos = await documents.documentDtos(db, rows, await documents.noticeDays());
  return query.state ? dtos.filter((dto) => dto.state === query.state) : dtos;
}

export async function document(context: AuthedContext, id: string): Promise<SupplierDocumentDto> {
  const supplierId = await supplierIdOf(context);
  const row = await asSupplier(supplierId, (tx) => collaboration.findDocument(tx, id));
  if (!row) throw notFound("Document");
  const [dto] = await documents.documentDtos(db, [row], await documents.noticeDays());
  if (!dto) throw notFound("Document");
  return dto;
}

/** The supplier withdraws one of its documents (replaced by a newer one). */
export async function withdrawDocument(context: AuthedContext, id: string, reason: string) {
  const supplierId = await supplierIdOf(context);
  const row = await asSupplier(supplierId, (tx) => collaboration.findDocument(tx, id));
  if (!row) throw notFound("Document");
  await db.transaction((tx) => documents.deactivateIn(tx, context, row, reason));
  return document(context, id);
}

/** The file of one of the supplier's documents. */
export async function documentContent(context: AuthedContext, id: string) {
  const supplierId = await supplierIdOf(context);
  const row = await asSupplier(supplierId, (tx) => collaboration.findDocument(tx, id));
  if (!row) throw notFound("Document");
  return readAttached(row.fileId, { type: documents.OWNER_TYPE, id: row.id });
}

/** SRM-09: the supplier's consignment settlements (read under RLS). */
export async function consignmentSettlements(
  context: AuthedContext,
  query: { page: number; pageSize: number; from?: string | undefined; to?: string | undefined },
): Promise<{ rows: ConsignmentSettlementDto[]; total: number }> {
  const supplierId = await supplierIdOf(context);
  const result = await asSupplier(supplierId, (tx) =>
    consignmentRepository.listSettlements(
      tx,
      { scope: "all", supplierId, from: query.from, to: query.to },
      {
        page: query.page,
        pageSize: query.pageSize,
        sort: { field: "periodTo", direction: "desc" },
      },
    ),
  );
  return { rows: await settlementDtos(db, result.rows), total: result.total };
}

export async function consignmentSettlement(
  context: AuthedContext,
  id: string,
): Promise<ConsignmentSettlementDto> {
  const supplierId = await supplierIdOf(context);
  const row = await asSupplier(supplierId, (tx) => consignmentRepository.findSettlement(tx, id));
  if (!row) throw notFound("Consignment settlement");
  const [dto] = await settlementDtos(db, [row]);
  if (!dto) throw notFound("Consignment settlement");
  return dto;
}
