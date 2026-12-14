/**
 * Supplier price lists (SRM-11). A list states a supplier's costs from a date. It is drafted,
 * sent, and approved by someone other than its preparer (cost-change approval); each line shows
 * the change from the cost before it. From its date an approved list is the cost to expect from
 * the supplier — requisition orders and the order screen use it — until a newer approved list
 * replaces it. Receipts still record what was actually paid (D-134).
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  businessDateOf,
  divRoundHalfUp,
  type SupplierCostDto,
  type SupplierPriceListDto,
  type createSupplierPriceListBodySchema,
  type supplierPriceListListQuerySchema,
  type updateSupplierPriceListBodySchema,
  type proposePriceListBodySchema,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import { AppError, conflictError, notFound } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { notify } from "../notifications/notify";
import { idTaken, invalidState } from "../inventory/doc-support";
import { lineVariants, requireLineVariant } from "../inventory/scope";
import { checkLineVariants, supplierRefs, userRefs } from "../purchasing/common";
import { requireActiveSupplier } from "../suppliers/suppliers.service";
import * as repository from "./procurement.repository";
import type { PriceListRow } from "./procurement.repository";
import { assertNotOwnDocument } from "../workflow/self-approval";

function changeBp(cost: number, previous: number | null): number | null {
  if (previous === null || previous === 0) return null;
  return Number(divRoundHalfUp(BigInt(cost - previous) * 10_000n, BigInt(previous)));
}

async function toDtos(
  database: DbOrTx,
  rows: readonly PriceListRow[],
): Promise<SupplierPriceListDto[]> {
  const items = await repository.priceListItemsOf(
    database,
    rows.map((row) => row.id),
  );
  const [supplierMap, variantMap, user] = await Promise.all([
    supplierRefs(
      database,
      rows.map((row) => row.supplierId),
    ),
    lineVariants(
      database,
      items.map((item) => item.variantId),
    ),
    userRefs(
      database,
      rows.flatMap((row) => [row.createdBy, row.decidedBy]),
    ),
  ]);
  return rows.map((row) => {
    const supplier = supplierMap.get(row.supplierId);
    if (!supplier) throw notFound("Supplier");
    const lines = items
      .filter((item) => item.priceListId === row.id)
      .map((item) => ({
        variant: requireLineVariant(variantMap, item.variantId),
        costPaisa: item.costPaisa,
        previousCostPaisa: item.previousCostPaisa,
        changeBp: changeBp(item.costPaisa, item.previousCostPaisa),
      }));
    return {
      id: row.id,
      proposedBySupplier: row.proposedBySupplier,
      supplier,
      effectiveFrom: row.effectiveFrom,
      status: row.status,
      note: row.note,
      file: row.fileId ? { id: row.fileId } : null,
      lines,
      increases: lines.filter((line) => (line.changeBp ?? 0) > 0).length,
      decreases: lines.filter((line) => (line.changeBp ?? 0) < 0).length,
      createdAt: row.createdAt.toISOString(),
      createdBy: user(row.createdBy),
      decidedAt: row.decidedAt?.toISOString() ?? null,
      decidedBy: user(row.decidedBy),
      decisionNote: row.decisionNote,
    };
  });
}

async function reload(id: string): Promise<SupplierPriceListDto> {
  const row = await repository.findPriceList(db, id);
  if (!row) throw notFound("Price list");
  const [dto] = await toDtos(db, [row]);
  if (!dto) throw notFound("Price list");
  return dto;
}

export async function list(
  query: z.output<typeof supplierPriceListListQuerySchema>,
): Promise<{ rows: SupplierPriceListDto[]; total: number }> {
  const { page, pageSize, sort, ...filters } = query;
  const result = await repository.listPriceLists(db, filters, { page, pageSize, sort });
  return { rows: await toDtos(db, result.rows), total: result.total };
}

export const get = (id: string) => reload(id);

type Lines = z.output<typeof createSupplierPriceListBodySchema>["lines"];

async function checkLines(lines: Lines) {
  await checkLineVariants(
    db,
    lines.map((line) => ({ variantId: line.variantId, quantities: [1000] })),
    { purchasable: true },
  );
}

const itemRows = (priceListId: string, lines: Lines) =>
  lines.map((line) => ({
    id: newId(),
    priceListId,
    variantId: line.variantId,
    costPaisa: line.costPaisa,
  }));

export async function create(
  context: AuthedContext,
  body: z.output<typeof createSupplierPriceListBodySchema>,
  options: { proposedBySupplier?: boolean } = {},
): Promise<{ priceList: SupplierPriceListDto; created: boolean }> {
  const existing = await repository.findPriceList(db, body.id);
  if (existing) {
    if (existing.supplierId !== body.supplierId) throw idTaken();
    return { priceList: await reload(body.id), created: false };
  }
  await requireActiveSupplier(db, body.supplierId);
  await checkLines(body.lines);
  await db.transaction(async (tx) => {
    await repository.insertPriceList(
      tx,
      {
        id: body.id,
        supplierId: body.supplierId,
        effectiveFrom: body.effectiveFrom,
        status: "draft",
        note: body.note,
        fileId: body.fileId,
        proposedBySupplier: options.proposedBySupplier ?? false,
        createdBy: context.actor.id,
      },
      itemRows(body.id, body.lines),
    );
    await audit.record(tx, context, {
      action: "price_list.created",
      entityType: "supplier_price_list",
      entityId: body.id,
      branchId: null,
      after: {
        supplierId: body.supplierId,
        effectiveFrom: body.effectiveFrom,
        lines: body.lines.length,
      },
    });
  });
  return { priceList: await reload(body.id), created: true };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: z.output<typeof updateSupplierPriceListBodySchema>,
): Promise<SupplierPriceListDto> {
  if (body.lines) await checkLines(body.lines);
  await db.transaction(async (tx) => {
    const row = await repository.lockPriceList(tx, id);
    if (!row) throw notFound("Price list");
    if (row.status !== "draft") throw invalidState("Only a draft can be changed", row.status);
    if (body.ifUnmodifiedSince && row.updatedAt.getTime() > Date.parse(body.ifUnmodifiedSince)) {
      throw conflictError(
        CONFLICT_REASONS.STALE,
        "Someone else changed this price list. Reload and try again.",
      );
    }
    if (body.lines) await repository.replacePriceListItems(tx, id, itemRows(id, body.lines));
    await repository.updatePriceList(tx, id, {
      ...(body.effectiveFrom !== undefined ? { effectiveFrom: body.effectiveFrom } : {}),
      ...(body.note !== undefined ? { note: body.note } : {}),
      ...(body.fileId !== undefined ? { fileId: body.fileId } : {}),
    });
    await audit.record(tx, context, {
      action: "price_list.updated",
      entityType: "supplier_price_list",
      entityId: id,
      branchId: null,
      after: { effectiveFrom: body.effectiveFrom, lines: body.lines?.length },
    });
  });
  return reload(id);
}

/** Sends a draft for approval, recording each line's cost before it for the approver. */
export async function submit(context: AuthedContext, id: string): Promise<SupplierPriceListDto> {
  await db.transaction(async (tx) => {
    const row = await repository.lockPriceList(tx, id);
    if (!row) throw notFound("Price list");
    if (row.status === "submitted") return;
    if (row.status !== "draft") throw invalidState("Only a draft can be sent", row.status);
    const items = await repository.priceListItemsOf(tx, [id]);
    const before = await repository.expectedCosts(
      tx,
      row.supplierId,
      items.map((item) => item.variantId),
      row.effectiveFrom,
    );
    for (const item of items) {
      await repository.setPreviousCost(tx, item.id, before.get(item.variantId)?.costPaisa ?? null);
    }
    await repository.updatePriceList(tx, id, { status: "submitted" });
    await audit.record(tx, context, {
      action: "price_list.submitted",
      entityType: "supplier_price_list",
      entityId: id,
      branchId: null,
      before: { status: row.status },
      after: { status: "submitted" },
    });
  });
  return reload(id);
}

async function decide(
  context: AuthedContext,
  id: string,
  approve: boolean,
  note: string | null,
): Promise<SupplierPriceListDto> {
  await db.transaction(async (tx) => {
    const row = await repository.lockPriceList(tx, id);
    if (!row) throw notFound("Price list");
    if (row.status !== "submitted")
      throw invalidState("Only a sent price list can be decided", row.status);
    await assertNotOwnDocument(tx, context, {
      makers: [row.createdBy],
      rule: BUSINESS_RULES.SAME_PREPARER,
      message: "Someone other than its preparer decides a price list",
      entityType: "supplier_price_list",
      entityId: id,
      branchId: null,
    });
    if (approve) {
      const items = await repository.priceListItemsOf(tx, [id]);
      await repository.linkSupplierProducts(
        tx,
        row.supplierId,
        items.map((item) => item.variantId),
        context.actor.id,
      );
    }
    await repository.updatePriceList(tx, id, {
      status: approve ? "approved" : "rejected",
      decidedAt: new Date(),
      decidedBy: context.actor.id,
      decisionNote: note,
    });
    await audit.record(tx, context, {
      action: approve ? "price_list.approved" : "price_list.rejected",
      entityType: "supplier_price_list",
      entityId: id,
      branchId: null,
      before: { status: row.status },
      after: { status: approve ? "approved" : "rejected", effectiveFrom: row.effectiveFrom },
      reason: note,
    });
  });
  return reload(id);
}

export const approve = (context: AuthedContext, id: string, note: string | null) =>
  decide(context, id, true, note);
export function reject(context: AuthedContext, id: string, reason: string) {
  if (reason.trim() === "") {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "reason", message: "Say why" },
    ]);
  }
  return decide(context, id, false, reason);
}

/** SRM-11: the cost to expect from a supplier on a day, per product it has a cost for. */
export async function currentCosts(
  supplierId: string,
  on: string | undefined,
): Promise<SupplierCostDto[]> {
  const costs = await repository.expectedCosts(
    db,
    supplierId,
    null,
    on ?? businessDateOf(new Date()),
  );
  const variantMap = await lineVariants(db, [...costs.keys()]);
  return [...costs]
    .map(([variantId, cost]) => ({ variant: requireLineVariant(variantMap, variantId), ...cost }))
    .sort((a, b) => a.variant.sku.localeCompare(b.variant.sku));
}

/**
 * SUP-17 (D-152): the supplier proposes new costs from the portal — a price list of its own
 * products, sent straight for approval by purchasing (approval as for any price list).
 */
export async function propose(
  context: AuthedContext,
  supplierId: string,
  body: z.output<typeof proposePriceListBodySchema>,
): Promise<{ id: string; created: boolean }> {
  const existing = await repository.findPriceList(db, body.id);
  if (existing) {
    if (existing.supplierId !== supplierId) throw idTaken();
    return { id: existing.id, created: false };
  }
  if (body.effectiveFrom < businessDateOf(new Date())) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "effectiveFrom", message: "Propose costs from today or later" },
    ]);
  }
  const own = await repository.supplierVariantIds(
    db,
    supplierId,
    body.lines.map((line) => line.variantId),
  );
  const index = body.lines.findIndex((line) => !own.has(line.variantId));
  if (index >= 0) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: `lines.${index}.variantId`, message: "Propose costs only for products you supply" },
    ]);
  }
  await create(context, { ...body, supplierId, fileId: null }, { proposedBySupplier: true });
  await submit(context, body.id);
  await db.transaction((tx) =>
    notify(tx, {
      audience: { roleKey: "purchaser" },
      branchId: null,
      type: "price_list.proposed",
      title: `A supplier proposed new costs from ${body.effectiveFrom}`,
      body: body.note,
      link: `/purchasing/price-lists/${body.id}`,
      data: { priceListId: body.id },
    }),
  );
  return { id: body.id, created: true };
}
