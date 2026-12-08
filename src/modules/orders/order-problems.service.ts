/**
 * ONL-24 (D-207): "Report a problem" with a delivered online order. The customer reports lines
 * (how many units, what was wrong), photos and the remedy they want, within
 * `online.problemWindowHours` of delivery — `online.freshProblemWindowHours` when a line is fresh
 * (shelf life up to `online.freshShelfLifeDays`). Staff approve (fewer units or another remedy
 * if need be) or reject with a reason. Approval takes the goods back through a sale return
 * without restocking; the money goes back by the original method (refund), to the customer's
 * store credit (wallet), or to store credit spent by a replacement order placed at once
 * (replacement). The customer sees where the refund stands.
 */
import {
  addPaisa,
  BUSINESS_RULES,
  CONFLICT_REASONS,
  lineAmount,
  milliQty,
  ORDER_PROBLEM_KIND_LABELS,
  ORDER_PROBLEM_REMEDY_LABELS,
  paisa,
  type OrderProblemDto,
  type OrderProblemRefundState,
  type orderProblemListQuerySchema,
  type resolveOrderProblemBodySchema,
  type reportOrderProblemBodySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { z } from "zod";
import { db, type Tx } from "../../db/client";
import { orderProblems, products, variants } from "../../db/schema";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { attachToOwner, filesOwnedBy, requireFreeFileFor } from "../files/files.service";
import { assertBranchInScope, isBranchVisible } from "../inventory/scope";
import { notify } from "../notifications/notify";
import { getSetting } from "../org/settings.service";
import { listBranchScope } from "../purchasing/common";
import * as returnsRepository from "../sales/returns.repository";
import { writeReturn } from "../sales/returns.service";
import { lockOpenShiftOf } from "../shifts/shifts.service";
import * as repository from "./order-problems.repository";
import type { ProblemListed } from "./order-problems.repository";
import * as ordersRepository from "./orders.repository";
import { placeReplacement } from "./orders.service";

const OWNER_TYPE = "order_problem";
const MS_PER_HOUR = 3_600_000;
/** Reports of one order shown to its customer. */
const MAX_REPORTS_SHOWN = 100;

type ProblemLines = Awaited<ReturnType<typeof repository.linesOf>>;

async function refundOf(
  saleReturnId: string | null,
): Promise<{ state: OrderProblemRefundState; amountPaisa: number }> {
  if (!saleReturnId) return { state: "none", amountPaisa: 0 };
  const [refunds, gateway] = await Promise.all([
    repository.returnRefunds(db, saleReturnId),
    repository.gatewayRefunds(db, saleReturnId),
  ]);
  const amountPaisa = addPaisa(...refunds.map((row) => paisa(row.amountPaisa)));
  const channels = new Set(refunds.map((row) => row.refundTo));
  if (gateway.some((row) => row.status === "failed")) return { state: "failed", amountPaisa };
  if (gateway.some((row) => row.status !== "succeeded"))
    return { state: "processing", amountPaisa };
  if (channels.has("original_method")) return { state: "refunded", amountPaisa };
  if (channels.has("cash")) return { state: "cash_given", amountPaisa };
  if (channels.has("store_credit")) return { state: "credited", amountPaisa };
  return { state: "none", amountPaisa };
}

async function toDto(row: ProblemListed, lines: ProblemLines): Promise<OrderProblemDto> {
  const { problem } = row;
  const [photos, refund] = await Promise.all([
    filesOwnedBy(OWNER_TYPE, problem.id),
    refundOf(problem.saleReturnId),
  ]);
  return {
    id: problem.id,
    order: { id: problem.orderId, number: row.orderNumber },
    branch: { id: problem.branchId, code: row.branchCode, name: row.branchName },
    customer: { id: problem.customerId, name: row.customerName },
    status: problem.status,
    requestedRemedy: problem.requestedRemedy,
    remedy: problem.remedy,
    lines: lines
      .filter((line) => line.problemId === problem.id)
      .map((line) => ({
        itemId: line.itemId,
        variant: { id: line.variantId, sku: line.sku, name: line.name },
        kind: line.kind,
        qtyMilli: line.qtyMilli,
        approvedQtyMilli: line.approvedQtyMilli,
        unitPricePaisa: line.unitPricePaisa,
      })),
    note: problem.note,
    photos: photos.map((photo) => ({ id: photo.id, url: photo.url })),
    windowEndsAt: problem.windowEndsAt.toISOString(),
    fresh: problem.fresh,
    reportedAt: problem.createdAt.toISOString(),
    resolvedAt: problem.resolvedAt?.toISOString() ?? null,
    resolvedBy:
      problem.resolvedBy && row.resolvedByName
        ? { id: problem.resolvedBy, name: row.resolvedByName }
        : null,
    resolutionNote: problem.resolutionNote,
    saleReturnId: problem.saleReturnId,
    replacementOrder:
      problem.replacementOrderId && row.replacementNumber
        ? { id: problem.replacementOrderId, number: row.replacementNumber }
        : null,
    refund,
  };
}

async function dtoOf(id: string): Promise<OrderProblemDto> {
  const row = await repository.findListed(db, id);
  if (!row) throw notFound("Problem report");
  return toDto(row, await repository.linesOf(db, [id]));
}

// Customers ---------------------------------------------------------------------------------------

/** The report window: shorter when a reported line is fresh. */
async function windowOf(
  tx: Tx,
  branchId: string,
  deliveredAt: Date,
  variantIds: readonly string[],
): Promise<{ fresh: boolean; endsAt: Date }> {
  // One transaction client runs one query at a time.
  const hours = await getSetting("online.problemWindowHours", branchId, tx);
  const freshHours = await getSetting("online.freshProblemWindowHours", branchId, tx);
  const freshDays = await getSetting("online.freshShelfLifeDays", undefined, tx);
  const lives = await tx
    .select({ shelfLifeDays: products.shelfLifeDays })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .where(inArray(variants.id, [...variantIds]));
  const fresh = lives.some((row) => row.shelfLifeDays !== null && row.shelfLifeDays <= freshDays);
  const windowHours = fresh ? Math.min(freshHours, hours) : hours;
  return { fresh, endsAt: new Date(deliveredAt.getTime() + windowHours * MS_PER_HOUR) };
}

export async function report(
  context: AuthedContext,
  customerId: string,
  orderId: string,
  body: z.output<typeof reportOrderProblemBodySchema>,
  now = new Date(),
): Promise<{ problem: OrderProblemDto; created: boolean }> {
  const existing = await repository.findListed(db, body.id);
  if (existing) {
    if (existing.problem.customerId !== customerId || existing.problem.orderId !== orderId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "Another report has this id");
    }
    return { problem: await dtoOf(body.id), created: false };
  }
  await db.transaction(async (tx) => {
    const order = await ordersRepository.lockOrder(tx, orderId);
    if (!order || order.customerId !== customerId) throw notFound("Order");
    if (order.status !== "delivered" || !order.deliveredAt || !order.saleId) {
      throw ruleError(
        BUSINESS_RULES.ORDER_PROBLEM_INVALID,
        "A problem can be reported once the order is delivered",
        { status: order.status },
      );
    }
    const items = new Map(
      (await ordersRepository.itemsOf(tx, order.id)).map((item) => [item.id, item]),
    );
    const claimed = await repository.claimedOf(tx, order.id, body.id);
    body.lines.forEach((line, index) => {
      const item = items.get(line.itemId);
      if (!item) {
        throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
          { path: `lines.${index}.itemId`, message: "This line is not on the order" },
        ]);
      }
      const delivered = item.pickedMilli ?? 0;
      const left = delivered - (claimed.get(item.id) ?? 0);
      if (line.qtyMilli > left) {
        throw ruleError(
          BUSINESS_RULES.ORDER_PROBLEM_INVALID,
          "More units than were delivered (or already reported)",
          { itemId: item.id, reportableMilli: Math.max(left, 0) },
        );
      }
    });
    const window = await windowOf(
      tx,
      order.branchId,
      order.deliveredAt,
      body.lines.map((line) => {
        const item = items.get(line.itemId);
        return item?.substituteVariantId ?? item?.variantId ?? "";
      }),
    );
    if (now > window.endsAt) {
      throw ruleError(
        BUSINESS_RULES.ORDER_PROBLEM_INVALID,
        window.fresh
          ? "Problems with fresh goods must be reported sooner after delivery"
          : "This order is past the time to report a problem",
        { windowEndsAt: window.endsAt.toISOString(), fresh: window.fresh },
      );
    }
    const owner = { type: OWNER_TYPE, id: body.id };
    await body.photoFileIds.reduce<Promise<void>>(async (previous, fileId, index) => {
      await previous;
      await requireFreeFileFor(fileId, "order_problem_photo", `photoFileIds.${index}`, owner, tx);
    }, Promise.resolve());
    await repository.insertProblem(
      tx,
      {
        id: body.id,
        orderId: order.id,
        branchId: order.branchId,
        customerId,
        requestedRemedy: body.remedy,
        note: body.note,
        fresh: window.fresh,
        windowEndsAt: window.endsAt,
      },
      body.lines.map((line) => ({
        problemId: body.id,
        itemId: line.itemId,
        kind: line.kind,
        qtyMilli: line.qtyMilli,
      })),
    );
    await body.photoFileIds.reduce<Promise<void>>(async (previous, fileId) => {
      await previous;
      await attachToOwner(tx, fileId, OWNER_TYPE, body.id);
    }, Promise.resolve());
    await ordersRepository.addEvent(tx, {
      id: newId(),
      orderId: order.id,
      status: order.status,
      note: `Customer reported a problem (${[
        ...new Set(body.lines.map((line) => ORDER_PROBLEM_KIND_LABELS[line.kind].toLowerCase())),
      ].join(", ")}); asks: ${ORDER_PROBLEM_REMEDY_LABELS[body.remedy].toLowerCase()}`,
      actorId: null,
    });
    await notify(tx, {
      audience: { roleKey: "manager" },
      branchId: order.branchId,
      type: "order.problem_reported",
      title: `Order ${order.number}: the customer reported a problem`,
      link: `/orders/problems/${body.id}`,
      data: { orderId: order.id, problemId: body.id },
      key: `order.problem_reported:${body.id}`,
    });
    await audit.record(tx, context, {
      action: "order_problem.reported",
      entityType: "order_problem",
      entityId: body.id,
      branchId: order.branchId,
      after: {
        order: order.number,
        remedy: body.remedy,
        lines: body.lines.length,
        photos: body.photoFileIds.length,
      },
    });
  });
  return { problem: await dtoOf(body.id), created: true };
}

/** The customer's own reports of one order (newest first). */
export async function ofOrder(customerId: string, orderId: string): Promise<OrderProblemDto[]> {
  const order = await ordersRepository.findOrder(db, orderId);
  if (!order || order.customerId !== customerId) throw notFound("Order");
  const { rows } = await repository.list(
    db,
    eq(orderProblems.orderId, orderId),
    desc(orderProblems.createdAt),
    { limit: MAX_REPORTS_SHOWN, offset: 0 },
  );
  const lines = await repository.linesOf(
    db,
    rows.map((row) => row.problem.id),
  );
  return Promise.all(rows.map((row) => toDto(row, lines)));
}

// Staff -------------------------------------------------------------------------------------------

export async function list(
  context: AuthedContext,
  query: z.output<typeof orderProblemListQuerySchema>,
): Promise<{ rows: OrderProblemDto[]; total: number }> {
  const scope = listBranchScope(context, query.branchId);
  const where = and(
    scope === "all" ? undefined : inArray(orderProblems.branchId, scope),
    query.status ? eq(orderProblems.status, query.status) : undefined,
    query.orderId ? eq(orderProblems.orderId, query.orderId) : undefined,
  );
  const by = query.sort.direction === "asc" ? asc : desc;
  const { rows, total } = await repository.list(
    db,
    where,
    by(orderProblems.createdAt),
    pageWindow(query),
  );
  const lines = await repository.linesOf(
    db,
    rows.map((row) => row.problem.id),
  );
  return { rows: await Promise.all(rows.map((row) => toDto(row, lines))), total };
}

export async function get(context: AuthedContext, id: string): Promise<OrderProblemDto> {
  const row = await repository.findListed(db, id);
  if (!row || !isBranchVisible(context, row.problem.branchId)) throw notFound("Problem report");
  return toDto(row, await repository.linesOf(db, [id]));
}

type Resolution = z.output<typeof resolveOrderProblemBodySchema>;
type Approval = Extract<Resolution, { decision: "approve" }>;

/** The sale lines (and units) an approval takes back, matched by what was delivered. */
async function returnLines(
  tx: Tx,
  order: NonNullable<Awaited<ReturnType<typeof ordersRepository.lockOrder>>>,
  approved: readonly { itemId: string; variantId: string; qtyMilli: number }[],
) {
  if (!order.saleId || !order.saleSoldAt)
    throw new AppError("INTERNAL", "a delivered order without its sale");
  const saleItems = await returnsRepository.lockItems(tx, order.saleId, order.saleSoldAt);
  const room = new Map(saleItems.map((item) => [item.id, item.qtyMilli - item.returnedMilli]));
  const taken = approved.flatMap((line) => {
    const match = saleItems.find(
      (item) => item.variantId === line.variantId && (room.get(item.id) ?? 0) >= line.qtyMilli,
    );
    if (!match) {
      throw ruleError(
        BUSINESS_RULES.ORDER_PROBLEM_INVALID,
        "Part of this was already returned; approve fewer units",
        { itemId: line.itemId },
      );
    }
    room.set(match.id, (room.get(match.id) ?? 0) - line.qtyMilli);
    return [{ saleItemId: match.id, qtyMilli: line.qtyMilli }];
  });
  // One return line per sale line.
  const merged = new Map<string, number>();
  taken.forEach((line) =>
    merged.set(line.saleItemId, (merged.get(line.saleItemId) ?? 0) + line.qtyMilli),
  );
  return [...merged].map(([saleItemId, qtyMilli]) => ({
    saleItemId,
    qtyMilli,
    restock: false,
    serialNos: [],
  }));
}

async function approve(
  tx: Tx,
  context: AuthedContext,
  problem: repository.ProblemRow,
  body: Approval,
  now: Date,
): Promise<void> {
  const order = await ordersRepository.lockOrder(tx, problem.orderId);
  if (!order?.saleId || !order.saleSoldAt)
    throw new AppError("INTERNAL", "a problem without its sale");
  const remedy = body.remedy ?? problem.requestedRemedy;
  const lines = (await repository.linesOf(tx, [problem.id])).map((line) => {
    const asked = body.lines.find((row) => row.itemId === line.itemId);
    if (asked && asked.qtyMilli > line.qtyMilli) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "lines", message: "Approve at most what was reported" },
      ]);
    }
    return { ...line, approvedQtyMilli: asked?.qtyMilli ?? line.qtyMilli };
  });
  if (body.lines.some((row) => !lines.some((line) => line.itemId === row.itemId))) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "lines", message: "A line is not on this report" },
    ]);
  }
  await lines.reduce<Promise<void>>(async (previous, line) => {
    await previous;
    await repository.approveLine(tx, problem.id, line.itemId, line.approvedQtyMilli);
  }, Promise.resolve());
  const approved = lines
    .filter((line) => line.approvedQtyMilli > 0)
    .map((line) => ({
      itemId: line.itemId,
      variantId: line.variantId,
      qtyMilli: line.approvedQtyMilli,
    }));
  if (approved.length === 0) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "lines", message: "Approve at least one unit, or reject the report" },
    ]);
  }
  // Cash paid at the door goes back in cash from the approver's open shift.
  const cashBack = remedy === "refund" && (order.codCollectedPaisa ?? 0) > 0;
  const shift = cashBack ? await lockOpenShiftOf(tx, context.actor.id) : null;
  const saleReturnId = newId();
  await writeReturn(tx, context, {
    branchId: order.branchId,
    saleId: order.saleId,
    soldAt: order.saleSoldAt,
    body: {
      id: saleReturnId,
      lines: await returnLines(tx, order, approved),
      reason: `Order ${order.number} problem: ${ORDER_PROBLEM_REMEDY_LABELS[remedy].toLowerCase()}`,
      nonCashRefundTo: remedy === "refund" ? "original_method" : "store_credit",
      approvalId: null,
    },
    counter: {
      terminalId:
        shift?.terminalId ?? (await ordersRepository.onlineTerminalOf(tx, order.branchId, newId)),
      shift,
    },
    codDuePaisa: 0,
    problem: { allToStoreCredit: remedy !== "refund" },
  });
  const replacementOrder =
    remedy === "replacement"
      ? await placeReplacement(tx, context, {
          original: order,
          lines: approved.map((line) => ({ variantId: line.variantId, qtyMilli: line.qtyMilli })),
          slotId: body.slotId,
          slotDate: body.slotDate,
          creditPaisa: addPaisa(
            ...approved.map((line) => {
              const unit = lines.find((row) => row.itemId === line.itemId)?.unitPricePaisa ?? 0;
              return lineAmount(paisa(unit), milliQty(line.qtyMilli));
            }),
          ),
        })
      : null;
  await repository.updateProblem(tx, problem.id, {
    status: "approved",
    remedy,
    saleReturnId,
    replacementOrderId: replacementOrder?.id ?? null,
    resolutionNote: body.note ?? null,
    resolvedAt: now,
    resolvedBy: context.actor.id,
  });
  await ordersRepository.addEvent(tx, {
    id: newId(),
    orderId: order.id,
    status: order.status,
    note: `Problem approved: ${ORDER_PROBLEM_REMEDY_LABELS[remedy].toLowerCase()}${
      replacementOrder ? ` (order ${replacementOrder.number})` : ""
    }`,
    actorId: context.actor.id,
  });
  await audit.record(tx, context, {
    action: "order_problem.approved",
    entityType: "order_problem",
    entityId: problem.id,
    branchId: problem.branchId,
    before: { status: "open", requestedRemedy: problem.requestedRemedy },
    after: { remedy, saleReturnId, replacementOrder: replacementOrder?.number ?? null },
    ...(body.note ? { reason: body.note } : {}),
  });
}

export async function resolve(
  context: AuthedContext,
  id: string,
  body: Resolution,
  now = new Date(),
): Promise<OrderProblemDto> {
  await db.transaction(async (tx) => {
    const problem = await repository.lockProblem(tx, id);
    if (!problem || !isBranchVisible(context, problem.branchId)) throw notFound("Problem report");
    assertBranchInScope(context, problem.branchId);
    if (problem.status !== "open") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "This report is already decided", {
        status: problem.status,
      });
    }
    if (body.decision === "approve") {
      await approve(tx, context, problem, body, now);
      return;
    }
    await repository.updateProblem(tx, id, {
      status: "rejected",
      resolutionNote: body.note,
      resolvedAt: now,
      resolvedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "order_problem.rejected",
      entityType: "order_problem",
      entityId: id,
      branchId: problem.branchId,
      before: { status: "open" },
      after: { status: "rejected" },
      reason: body.note,
    });
  });
  return get(context, id);
}
