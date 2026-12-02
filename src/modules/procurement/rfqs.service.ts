/**
 * Requests for quotation (SRM-02). The acting branch asks several suppliers to quote the same
 * lines; quotations are recorded as they come in (by staff now, by the supplier in the portal in
 * task 6.8), compared side by side, and each line is awarded to one quoting supplier — optionally
 * straight onto draft purchase orders at the quoted cost (D-134).
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  addPaisa,
  businessDateOf,
  lineAmount,
  milliQty,
  paisa,
  type AwardResultDto,
  type RfqComparisonDto,
  type RfqDto,
  type SupplierRefDto,
  type awardRfqBodySchema,
  type createRfqBodySchema,
  type quotationBodySchema,
  type rfqListQuerySchema,
  type updateRfqBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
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
import { requireActiveSupplier } from "../suppliers/suppliers.service";
import * as repository from "./procurement.repository";
import type { RfqRow } from "./procurement.repository";

function invalid(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

async function toDtos(database: DbOrTx, rows: readonly RfqRow[]): Promise<RfqDto[]> {
  const ids = rows.map((row) => row.id);
  const [items, invited, quotes] = await Promise.all([
    repository.rfqItemsOf(database, ids),
    repository.rfqSuppliersOf(database, ids),
    repository.quotationsOf(database, ids),
  ]);
  const [branchMap, variantMap, supplierMap, user] = await Promise.all([
    branchRefs(
      database,
      rows.map((row) => row.branchId),
    ),
    lineVariants(
      database,
      items.map((item) => item.variantId),
    ),
    supplierRefs(
      database,
      invited.map((entry) => entry.supplierId),
    ),
    userRefs(
      database,
      rows.flatMap((row) => [row.createdBy, row.awardedBy]),
    ),
  ]);
  return rows.map((row) => {
    const branch = branchMap.get(row.branchId);
    if (!branch) throw notFound("RFQ");
    return {
      id: row.id,
      number: row.number,
      branch,
      status: row.status,
      deadline: row.deadline?.toISOString() ?? null,
      note: row.note,
      lines: items
        .filter((item) => item.rfqId === row.id)
        .map((item) => ({
          id: item.id,
          lineNo: item.lineNo,
          variant: requireLineVariant(variantMap, item.variantId),
          qtyMilli: item.qtyMilli,
        })),
      suppliers: invited
        .filter((entry) => entry.rfqId === row.id)
        .flatMap((entry) => {
          const supplier = supplierMap.get(entry.supplierId);
          if (!supplier) return [];
          const quote = quotes.find(
            (candidate) => candidate.rfqId === row.id && candidate.supplierId === entry.supplierId,
          );
          return [
            {
              ...supplier,
              invitedAt: entry.invitedAt.toISOString(),
              quotedAt: quote?.receivedAt.toISOString() ?? null,
            },
          ];
        }),
      createdAt: row.createdAt.toISOString(),
      createdBy: user(row.createdBy),
      awardedAt: row.awardedAt?.toISOString() ?? null,
      awardedBy: user(row.awardedBy),
    };
  });
}

async function reload(context: AuthedContext, id: string): Promise<RfqDto> {
  const row = await repository.findRfq(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("RFQ");
  const [dto] = await toDtos(db, [row]);
  if (!dto) throw notFound("RFQ");
  return dto;
}

async function lockVisible(tx: Tx, context: AuthedContext, id: string) {
  const row = await repository.lockRfq(tx, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("RFQ");
  assertBranchInScope(context, row.branchId);
  return row;
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof rfqListQuerySchema>,
): Promise<{ rows: RfqDto[]; total: number }> {
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listRfqs(
    db,
    { ...filters, scope: context.actor.branchIds },
    { page, pageSize, sort },
  );
  return { rows: await toDtos(db, result.rows), total: result.total };
}

export function get(context: AuthedContext, id: string): Promise<RfqDto> {
  return reload(context, id);
}

type Lines = z.output<typeof createRfqBodySchema>["lines"];

async function checkInput(
  database: DbOrTx,
  lines: Lines | undefined,
  supplierIds: readonly string[] | undefined,
) {
  if (lines) {
    await checkLineVariants(
      database,
      lines.map((line) => ({ variantId: line.variantId, quantities: [line.qtyMilli] })),
      { purchasable: true },
    );
  }
  for (const supplierId of supplierIds ?? []) await requireActiveSupplier(database, supplierId);
}

const itemRows = (rfqId: string, lines: Lines) =>
  lines.map((line, index) => ({
    id: newId(),
    rfqId,
    lineNo: index + 1,
    variantId: line.variantId,
    qtyMilli: line.qtyMilli,
  }));

export async function create(
  context: AuthedContext,
  body: z.output<typeof createRfqBodySchema>,
): Promise<{ rfq: RfqDto; created: boolean }> {
  const existing = await repository.findRfq(db, body.id);
  if (existing) {
    if (!isBranchVisible(context, existing.branchId)) throw idTaken();
    return { rfq: await reload(context, body.id), created: false };
  }
  const branchId = resolveBranchId(context);
  await checkInput(db, body.lines, body.supplierIds);
  await db.transaction(async (tx) => {
    const number = await issueNumber(tx, {
      branchId,
      docType: "rfq",
      businessDate: businessDateOf(new Date()),
    });
    await repository.insertRfq(tx, {
      id: body.id,
      number,
      branchId,
      status: "draft",
      deadline: body.deadline ? new Date(body.deadline) : null,
      note: body.note,
      createdBy: context.actor.id,
    });
    await repository.replaceRfqLines(tx, body.id, itemRows(body.id, body.lines), body.supplierIds);
    await audit.record(tx, context, {
      action: "rfq.created",
      entityType: "rfq",
      entityId: body.id,
      branchId,
      after: { number, lines: body.lines.length, suppliers: body.supplierIds.length },
    });
  });
  return { rfq: await reload(context, body.id), created: true };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateRfqBodySchema>,
): Promise<RfqDto> {
  await checkInput(db, body.lines, body.supplierIds);
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    if (row.status !== "draft") throw invalidState("Only a draft can be changed", row.status);
    if (body.ifUnmodifiedSince && row.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)) {
      throw conflictError(
        CONFLICT_REASONS.STALE,
        "Someone else changed this RFQ. Reload and try again.",
      );
    }
    await repository.replaceRfqLines(
      tx,
      id,
      body.lines ? itemRows(id, body.lines) : null,
      body.supplierIds ?? null,
    );
    await repository.updateRfq(tx, id, {
      ...(body.deadline !== undefined
        ? { deadline: body.deadline ? new Date(body.deadline) : null }
        : {}),
      ...(body.note !== undefined ? { note: body.note } : {}),
    });
    await audit.record(tx, context, {
      action: "rfq.updated",
      entityType: "rfq",
      entityId: id,
      branchId: row.branchId,
      after: {
        lines: body.lines?.length,
        suppliers: body.supplierIds?.length,
        deadline: body.deadline,
      },
    });
  });
  return reload(context, id);
}

async function transition(
  context: AuthedContext,
  id: string,
  from: readonly RfqRow["status"][],
  to: RfqRow["status"],
  action: "rfq.sent" | "rfq.closed" | "rfq.cancelled",
  reason: string | null,
): Promise<RfqDto> {
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    if (row.status === to) return;
    if (!from.includes(row.status)) throw invalidState(`This RFQ is ${row.status}`, row.status);
    await repository.updateRfq(tx, id, { status: to });
    await audit.record(tx, context, {
      action,
      entityType: "rfq",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: { status: to },
      reason,
    });
  });
  return reload(context, id);
}

export const send = (context: AuthedContext, id: string) =>
  transition(context, id, ["draft"], "sent", "rfq.sent", null);
export const close = (context: AuthedContext, id: string) =>
  transition(context, id, ["sent"], "closed", "rfq.closed", null);
export const cancel = (context: AuthedContext, id: string, reason: string) =>
  transition(context, id, ["draft", "sent", "closed"], "cancelled", "rfq.cancelled", reason);

/** Records (or replaces) an invited supplier's quotation while the RFQ is out. */
export async function recordQuotation(
  context: AuthedContext,
  id: string,
  body: z.output<typeof quotationBodySchema>,
): Promise<RfqComparisonDto> {
  await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    if (row.status !== "sent")
      throw invalidState("Quotations are taken while the RFQ is out", row.status);
    const invited = await repository.rfqSuppliersOf(tx, [id]);
    if (!invited.some((entry) => entry.supplierId === body.supplierId)) {
      throw ruleError(BUSINESS_RULES.SUPPLIER_NOT_INVITED, "This supplier was not asked to quote", {
        supplierId: body.supplierId,
      });
    }
    const items = await repository.rfqItemsOf(tx, [id]);
    for (const [index, line] of body.lines.entries()) {
      if (!items.some((item) => item.id === line.rfqItemId)) {
        throw invalid(`lines.${index}.rfqItemId`, "This line is not on the RFQ");
      }
    }
    const quotationId = newId();
    await repository.saveQuotation(
      tx,
      {
        id: quotationId,
        rfqId: id,
        supplierId: body.supplierId,
        validUntil: body.validUntil,
        note: body.note,
        receivedAt: new Date(),
        enteredBy: context.actor.id,
      },
      body.lines.map((line) => ({
        id: newId(),
        quotationId,
        rfqItemId: line.rfqItemId,
        costPaisa: line.costPaisa,
        leadDays: line.leadDays,
      })),
    );
    await audit.record(tx, context, {
      action: "rfq.quotation_recorded",
      entityType: "rfq",
      entityId: id,
      branchId: row.branchId,
      after: { supplierId: body.supplierId, lines: body.lines.length, validUntil: body.validUntil },
    });
  });
  return comparison(context, id);
}

/** SRM-02: the quotes for each line side by side, cheapest first. */
export async function comparison(context: AuthedContext, id: string): Promise<RfqComparisonDto> {
  const row = await repository.findRfq(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("RFQ");
  const [items, quotes] = await Promise.all([
    repository.rfqItemsOf(db, [id]),
    repository.quotationsOf(db, [id]),
  ]);
  const quoteItems = await repository.quotationItemsOf(
    db,
    quotes.map((quote) => quote.id),
  );
  const [variantMap, supplierMap, lastCosts] = await Promise.all([
    lineVariants(
      db,
      items.map((item) => item.variantId),
    ),
    supplierRefs(
      db,
      quotes.map((quote) => quote.supplierId),
    ),
    repository.lastCostsAnywhere(
      db,
      items.map((item) => item.variantId),
    ),
  ]);
  const totals = new Map<
    string,
    { supplier: SupplierRefDto; linesQuoted: number; totalPaisa: number }
  >();
  const lines = items.map((item) => {
    const offers = quoteItems
      .filter((quoteItem) => quoteItem.rfqItemId === item.id)
      .flatMap((quoteItem) => {
        const quote = quotes.find((candidate) => candidate.id === quoteItem.quotationId);
        const supplier = quote ? supplierMap.get(quote.supplierId) : undefined;
        if (!quote || !supplier) return [];
        const lineTotalPaisa = lineAmount(paisa(quoteItem.costPaisa), milliQty(item.qtyMilli));
        const total = totals.get(supplier.id) ?? { supplier, linesQuoted: 0, totalPaisa: 0 };
        total.linesQuoted += 1;
        total.totalPaisa = addPaisa(paisa(total.totalPaisa), lineTotalPaisa);
        totals.set(supplier.id, total);
        return [
          {
            supplier,
            costPaisa: quoteItem.costPaisa,
            lineTotalPaisa,
            leadDays: quoteItem.leadDays,
            validUntil: quote.validUntil,
            awarded: quoteItem.awarded,
          },
        ];
      })
      .sort((a, b) => a.costPaisa - b.costPaisa || (a.leadDays ?? 999) - (b.leadDays ?? 999));
    const lowest = offers[0]?.costPaisa;
    return {
      rfqItemId: item.id,
      variant: requireLineVariant(variantMap, item.variantId),
      qtyMilli: item.qtyMilli,
      lastCostPaisa: lastCosts.get(item.variantId) ?? null,
      quotes: offers.map((offer) => ({ ...offer, isLowest: offer.costPaisa === lowest })),
    };
  });
  return {
    rfqId: id,
    lines,
    supplierTotals: [...totals.values()].sort((a, b) => a.totalPaisa - b.totalPaisa),
  };
}

/**
 * Awards each line to a supplier that quoted it (SRM-02) and, by default, drafts one purchase
 * order per awarded supplier at the quoted costs.
 */
export async function award(
  context: AuthedContext,
  id: string,
  body: z.output<typeof awardRfqBodySchema>,
): Promise<AwardResultDto> {
  const created = await db.transaction(async (tx) => {
    const row = await lockVisible(tx, context, id);
    if (row.status !== "sent" && row.status !== "closed") {
      throw invalidState("Only an RFQ that is out or closed can be awarded", row.status);
    }
    const [items, quotes] = await Promise.all([
      repository.rfqItemsOf(tx, [id]),
      repository.quotationsOf(tx, [id]),
    ]);
    const quoteItems = await repository.quotationItemsOf(
      tx,
      quotes.map((quote) => quote.id),
    );
    const bySupplier = new Map<
      string,
      {
        quoteItemIds: string[];
        lines: { variantId: string; qtyMilli: number; costPaisa: number }[];
      }
    >();
    for (const [index, line] of body.lines.entries()) {
      const item = items.find((candidate) => candidate.id === line.rfqItemId);
      if (!item) throw invalid(`lines.${index}.rfqItemId`, "This line is not on the RFQ");
      const quote = quotes.find((candidate) => candidate.supplierId === line.supplierId);
      const offer = quote
        ? quoteItems.find(
            (candidate) => candidate.quotationId === quote.id && candidate.rfqItemId === item.id,
          )
        : undefined;
      if (!offer) {
        throw ruleError(
          BUSINESS_RULES.NOT_QUOTED,
          `Line ${item.lineNo} was not quoted by this supplier`,
          {
            rfqItemId: item.id,
            supplierId: line.supplierId,
          },
        );
      }
      const entry = bySupplier.get(line.supplierId) ?? { quoteItemIds: [], lines: [] };
      entry.quoteItemIds.push(offer.id);
      entry.lines.push({
        variantId: item.variantId,
        qtyMilli: item.qtyMilli,
        costPaisa: offer.costPaisa,
      });
      bySupplier.set(line.supplierId, entry);
    }
    const orders: { id: string; supplierId: string; lines: number; totalPaisa: number }[] = [];
    for (const [supplierId, entry] of bySupplier) {
      await repository.markAwarded(tx, entry.quoteItemIds);
      if (!body.createOrders) continue;
      const orderId = newId();
      const order = await purchaseOrders.createIn(tx, context, {
        id: orderId,
        branchId: row.branchId,
        supplierId,
        expectedDate: null,
        notes: `Awarded from ${row.number}`,
        lines: entry.lines.map((line) => ({ ...line, packId: null, notes: null })),
      });
      orders.push({
        id: orderId,
        supplierId,
        lines: entry.lines.length,
        totalPaisa: order.totalPaisa,
      });
    }
    await repository.updateRfq(tx, id, {
      status: "awarded",
      awardedAt: new Date(),
      awardedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "rfq.awarded",
      entityType: "rfq",
      entityId: id,
      branchId: row.branchId,
      before: { status: row.status },
      after: {
        status: "awarded",
        awards: body.lines,
        purchaseOrders: orders.map((order) => order.id),
      },
      reason: body.note,
    });
    return { orders, branchId: row.branchId };
  });
  const [branchMap, supplierMap] = await Promise.all([
    branchRefs(db, [created.branchId]),
    supplierRefs(
      db,
      created.orders.map((order) => order.supplierId),
    ),
  ]);
  const branch = branchMap.get(created.branchId);
  if (!branch) throw notFound("Branch");
  return {
    rfq: await reload(context, id),
    purchaseOrders: created.orders.map((order) => {
      const supplier = supplierMap.get(order.supplierId);
      if (!supplier) throw notFound("Supplier");
      return {
        id: order.id,
        branch,
        supplier,
        lineCount: order.lines,
        totalPaisa: order.totalPaisa,
      };
    }),
  };
}
