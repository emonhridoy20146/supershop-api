/**
 * PUR-14 (D-193): the buyer workbench. A proposal stores a branch's reorder suggestions with
 * safety stock, the shelf-life cap and waste / markdown feedback applied; lines without an
 * exception are accepted as proposed, flagged lines wait for the buyer, and converting it drafts
 * one purchase order per supplier (which then go through approval as any order).
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  addPaisa,
  lineAmount,
  milliQty,
  paisa,
  type OrderProposalDetailDto,
  type OrderProposalDto,
  type OrderProposalLineDto,
  type createOrderProposalBodySchema,
  type decideOrderProposalLineBodySchema,
  type orderProposalListQuerySchema,
} from "@supershop/shared";
import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { orderProposals, products, variants } from "../../db/schema";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { invalidState } from "../inventory/doc-support";
import {
  assertBranchInScope,
  branchRefs,
  isBranchVisible,
  resolveBranchId,
} from "../inventory/scope";
import { reorderCandidates } from "../insights/reorder";
import { getSetting } from "../org/settings.service";
import { supplierRefs, userRefs } from "./common";
import * as repository from "./order-proposals.repository";
import { proposeLine, type ProposalSettings } from "./proposal-math";
import * as orders from "./purchase-orders.service";

type ProposalRow = repository.ProposalRow;
type LineRow = repository.ProposalLineRow;

/** 100 % in basis points. */
const FULL_BP = 10_000;

async function settingsFor(
  branchId: string,
): Promise<ProposalSettings & { safetyDays: number; windowDays: number }> {
  const [safetyDays, windowDays, sellWithinBp, wasteFeedback, markdownFeedbackBp, maxFeedbackBp] =
    await Promise.all([
      getSetting("purchasing.safetyStockDays", branchId),
      getSetting("purchasing.reorderVelocityDays", branchId),
      getSetting("purchasing.shelfLifeSellWithinBp", branchId),
      getSetting("purchasing.wasteFeedback", branchId),
      getSetting("purchasing.markdownFeedbackBp", branchId),
      getSetting("purchasing.maxFeedbackBp", branchId),
    ]);
  const [highWasteBp, largeOrderPaisa, forecastGapBp] = await Promise.all([
    getSetting("purchasing.highWasteBp", branchId),
    getSetting("purchasing.largeOrderPaisa", branchId),
    getSetting("purchasing.forecastGapBp", branchId),
  ]);
  return {
    safetyDays,
    windowDays,
    sellWithinBp,
    wasteFeedback,
    markdownFeedbackBp,
    maxFeedbackBp,
    highWasteBp,
    largeOrderPaisa,
    forecastGapBp,
  };
}

/** Written off per unit sold, in basis points; waste with no sales counts as 100 %. */
function wasteBpOf(facts: repository.VariantFacts | undefined): number {
  if (!facts || facts.wasteMilli === 0) return 0;
  if (facts.soldMilli === 0) return FULL_BP;
  return Math.min(Math.floor((facts.wasteMilli * FULL_BP) / facts.soldMilli), FULL_BP);
}

// DTOs ---------------------------------------------------------------------------------------

async function variantRefs(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return new Map<string, { id: string; sku: string; name: string }>();
  const rows = await database
    .select({
      id: variants.id,
      sku: variants.sku,
      name: sql<string>`${products.name} || case when ${variants.name} = 'Standard' then '' else ' — ' || ${variants.name} end`,
    })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .where(inArray(variants.id, [...ids]));
  return new Map(rows.map((row) => [row.id, row]));
}

function lineCost(line: LineRow): number | null {
  const qty = line.finalQtyMilli ?? line.proposedQtyMilli;
  return line.lastCostPaisa === null ? null : lineAmount(paisa(line.lastCostPaisa), milliQty(qty));
}

function ordered(line: LineRow): boolean {
  return (
    (line.decision === "auto" || line.decision === "accepted") && (line.finalQtyMilli ?? 0) > 0
  );
}

async function dtos(
  database: DbOrTx,
  rows: readonly ProposalRow[],
  withLines: boolean,
  exceptionsOnly = false,
): Promise<(OrderProposalDto & { lines: OrderProposalLineDto[] })[]> {
  const lines = await repository.linesOf(
    database,
    rows.map((row) => row.id),
  );
  const [branches, suppliers, users, refs, numbers] = await Promise.all([
    branchRefs(database, [...new Set(rows.map((row) => row.branchId))]),
    supplierRefs(database, [
      ...new Set([
        ...rows.flatMap((row) => (row.supplierId ? [row.supplierId] : [])),
        ...lines.flatMap((line) => (line.supplierId ? [line.supplierId] : [])),
      ]),
    ]),
    userRefs(database, [
      ...rows.flatMap((row) => [row.createdBy, row.convertedBy]),
      ...lines.map((line) => line.decidedBy),
    ]),
    withLines
      ? variantRefs(database, [...new Set(lines.map((line) => line.variantId))])
      : new Map(),
    repository.orderNumbers(
      database,
      lines.flatMap((line) => (line.purchaseOrderId ? [line.purchaseOrderId] : [])),
    ),
  ]);
  return rows.map((row) => {
    const own = lines.filter((line) => line.proposalId === row.id);
    const branch = branches.get(row.branchId);
    const createdBy = users(row.createdBy);
    if (!branch || !createdBy) throw new Error("order proposal references are missing");
    const shown = exceptionsOnly ? own.filter((line) => line.exceptions.length > 0) : own;
    return {
      id: row.id,
      branch,
      supplier: row.supplierId ? (suppliers.get(row.supplierId) ?? null) : null,
      status: row.status,
      lineCount: own.length,
      exceptionCount: own.filter((line) => line.exceptions.length > 0).length,
      pendingCount: own.filter((line) => line.decision === "pending").length,
      estimatedCostPaisa: addPaisa(
        paisa(0),
        ...own.filter(ordered).map((line) => paisa(lineCost(line) ?? 0)),
      ),
      createdAt: row.createdAt.toISOString(),
      createdBy,
      convertedAt: row.convertedAt?.toISOString() ?? null,
      convertedBy: users(row.convertedBy),
      lines: withLines
        ? shown.map((line) => ({
            lineNo: line.lineNo,
            variant: refs.get(line.variantId) ?? { id: line.variantId, sku: "", name: "" },
            supplier: line.supplierId ? (suppliers.get(line.supplierId) ?? null) : null,
            onHandMilli: line.onHandMilli,
            onOrderMilli: line.onOrderMilli,
            dailySalesMilli: line.dailySalesMilli,
            dailySource: line.dailySource === "forecast" ? "forecast" : "history",
            historyDailyMilli: line.historyDailyMilli,
            leadTimeDays: line.leadTimeDays,
            safetyStockMilli: line.safetyStockMilli,
            suggestedQtyMilli: line.suggestedQtyMilli,
            shelfLifeCapMilli: line.shelfLifeCapMilli,
            wasteBp: line.wasteBp,
            markdowns: line.markdowns,
            feedbackBp: line.feedbackBp,
            proposedQtyMilli: line.proposedQtyMilli,
            packFactorMilli: line.packFactorMilli,
            minOrderMilli: line.minOrderMilli,
            lastCostPaisa: line.lastCostPaisa,
            estimatedCostPaisa: lineCost(line),
            exceptions: line.exceptions,
            decision: line.decision,
            finalQtyMilli: line.finalQtyMilli,
            note: line.note,
            decidedBy: users(line.decidedBy),
            decidedAt: line.decidedAt?.toISOString() ?? null,
            purchaseOrder: line.purchaseOrderId
              ? { id: line.purchaseOrderId, number: numbers.get(line.purchaseOrderId) ?? null }
              : null,
          }))
        : [],
    };
  });
}

async function visible(context: AuthedContext, id: string): Promise<ProposalRow> {
  const row = await repository.findProposal(db, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Order proposal");
  return row;
}

export async function get(
  context: AuthedContext,
  id: string,
  options: { exceptionsOnly?: boolean } = {},
): Promise<OrderProposalDetailDto> {
  const row = await visible(context, id);
  const [dto] = await dtos(db, [row], true, options.exceptionsOnly ?? false);
  if (!dto) throw notFound("Order proposal");
  return dto;
}

export async function list(
  context: AuthedContext,
  query: z.output<typeof orderProposalListQuerySchema>,
): Promise<{ rows: OrderProposalDto[]; total: number }> {
  const scope = context.actor.branchIds;
  if (query.branchId) assertBranchInScope(context, query.branchId);
  const conditions: (SQL | undefined)[] = [
    query.branchId ? eq(orderProposals.branchId, query.branchId) : undefined,
    scope === "all" ? undefined : inArray(orderProposals.branchId, [...scope]),
    query.status ? eq(orderProposals.status, query.status) : undefined,
  ];
  const where = and(...conditions);
  const direction = query.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(query);
  const [rows, totals] = await Promise.all([
    db
      .select()
      .from(orderProposals)
      .where(where)
      .orderBy(direction(orderProposals.createdAt), asc(orderProposals.id))
      .limit(limit)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(orderProposals)
      .where(where),
  ]);
  const out = await dtos(db, rows, false);
  return { rows: out.map(({ lines: _lines, ...dto }) => dto), total: totals[0]?.count ?? 0 };
}

// Generating ---------------------------------------------------------------------------------

export async function generate(
  context: AuthedContext,
  body: z.output<typeof createOrderProposalBodySchema>,
): Promise<{ proposal: OrderProposalDetailDto; created: boolean }> {
  const existing = await repository.findProposal(db, body.id);
  if (existing) {
    if (!isBranchVisible(context, existing.branchId)) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "Another document already has this id");
    }
    return { proposal: await get(context, body.id), created: false };
  }
  const branchId = resolveBranchId(context, body.branchId);
  const settings = await settingsFor(branchId);
  const candidates = await reorderCandidates(branchId, {
    supplierId: body.supplierId,
    safetyDays: settings.safetyDays,
  });
  if (candidates.length === 0) {
    throw ruleError(
      BUSINESS_RULES.ORDER_PROPOSAL_EMPTY,
      "Nothing needs ordering at this branch now",
    );
  }
  const facts = await repository.variantFacts(
    db,
    branchId,
    candidates.map((candidate) => candidate.variant.id),
    settings.windowDays,
  );
  const lines = candidates.map((candidate, index) => {
    const known = facts.get(candidate.variant.id);
    const wasteBp = wasteBpOf(known);
    const markdowns = known?.markdowns ?? 0;
    const result = proposeLine(
      {
        suggestedQtyMilli: candidate.suggestedQtyMilli,
        onHandMilli: candidate.onHandMilli,
        onOrderMilli: candidate.onOrderMilli,
        dailySalesMilli: candidate.dailySalesMilli,
        dailySource: candidate.dailySource ?? "history",
        historyDailyMilli: candidate.historyDailyMilli,
        shelfLifeDays: known?.shelfLifeDays ?? null,
        packFactorMilli: candidate.packFactorMilli,
        minOrderMilli: candidate.minOrderMilli,
        wholeUnits: known?.wholeUnits ?? true,
        hasSupplier: candidate.supplier !== null,
        lastCostPaisa: candidate.lastCostPaisa,
        wasteBp,
        markdowns,
      },
      settings,
    );
    const flagged = result.exceptions.length > 0;
    return {
      id: newId(),
      proposalId: body.id,
      lineNo: index + 1,
      variantId: candidate.variant.id,
      supplierId: candidate.supplier?.id ?? null,
      onHandMilli: candidate.onHandMilli,
      onOrderMilli: candidate.onOrderMilli,
      dailySalesMilli: candidate.dailySalesMilli,
      dailySource: candidate.dailySource ?? "history",
      historyDailyMilli: candidate.historyDailyMilli,
      leadTimeDays: candidate.leadTimeDays,
      safetyStockMilli: candidate.safetyStockMilli,
      suggestedQtyMilli: candidate.suggestedQtyMilli,
      shelfLifeCapMilli: result.shelfLifeCapMilli,
      wasteBp,
      markdowns,
      feedbackBp: result.feedbackBp,
      proposedQtyMilli: result.proposedQtyMilli,
      packFactorMilli: candidate.packFactorMilli,
      minOrderMilli: candidate.minOrderMilli,
      packId: candidate.packId,
      lastCostPaisa: candidate.lastCostPaisa,
      exceptions: result.exceptions,
      decision: flagged ? ("pending" as const) : ("auto" as const),
      finalQtyMilli: !flagged && result.proposedQtyMilli > 0 ? result.proposedQtyMilli : null,
    };
  });
  await db.transaction(async (tx) => {
    await repository.insertProposal(
      tx,
      {
        id: body.id,
        branchId,
        supplierId: body.supplierId ?? null,
        settings: {
          safetyStockDays: settings.safetyDays,
          historyDays: settings.windowDays,
          sellWithinBp: settings.sellWithinBp,
          wasteFeedback: settings.wasteFeedback,
          markdownFeedbackBp: settings.markdownFeedbackBp,
          maxFeedbackBp: settings.maxFeedbackBp,
          highWasteBp: settings.highWasteBp,
          largeOrderPaisa: settings.largeOrderPaisa,
          forecastGapBp: settings.forecastGapBp,
        },
        createdBy: context.actor.id,
      },
      lines,
    );
    await audit.record(tx, context, {
      action: "order_proposal.generated",
      entityType: "order_proposal",
      entityId: body.id,
      branchId,
      after: {
        lines: lines.length,
        flagged: lines.filter((line) => line.decision === "pending").length,
        supplierId: body.supplierId ?? null,
      },
    });
  });
  return { proposal: await get(context, body.id), created: true };
}

// Reviewing ------------------------------------------------------------------------------------

async function lockOpen(tx: Tx, context: AuthedContext, id: string): Promise<ProposalRow> {
  const row = await repository.lockProposal(tx, id);
  if (!row || !isBranchVisible(context, row.branchId)) throw notFound("Order proposal");
  assertBranchInScope(context, row.branchId);
  if (row.status !== "open") throw invalidState("The proposal is no longer open", row.status);
  return row;
}

/** The buyer accepts (perhaps with another quantity) or rejects a line. */
export async function decideLine(
  context: AuthedContext,
  id: string,
  lineNo: number,
  body: z.output<typeof decideOrderProposalLineBodySchema>,
): Promise<OrderProposalDetailDto> {
  await db.transaction(async (tx) => {
    const proposal = await lockOpen(tx, context, id);
    const line = await repository.lockLine(tx, id, lineNo);
    if (!line) throw notFound("Line");
    const accepted = body.decision === "accepted";
    const qty = accepted ? (body.qtyMilli ?? line.proposedQtyMilli) : null;
    if (accepted && line.supplierId === null) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "decision", message: "Give the product a supplier before ordering it" },
      ]);
    }
    if (accepted && (qty ?? 0) <= 0) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "qtyMilli", message: "Give the quantity to order" },
      ]);
    }
    await repository.updateLine(tx, line.id, {
      decision: body.decision,
      finalQtyMilli: qty,
      note: body.note,
      decidedBy: context.actor.id,
      decidedAt: new Date(),
    });
    await audit.record(tx, context, {
      action: "order_proposal.line_decided",
      entityType: "order_proposal",
      entityId: id,
      branchId: proposal.branchId,
      before: { lineNo, decision: line.decision, qtyMilli: line.finalQtyMilli },
      after: { lineNo, decision: body.decision, qtyMilli: qty },
      reason: body.note,
    });
  });
  return get(context, id);
}

/** Drafts one purchase order per supplier from the accepted lines. */
export async function convert(context: AuthedContext, id: string): Promise<OrderProposalDetailDto> {
  await db.transaction(async (tx) => {
    const proposal = await lockOpen(tx, context, id);
    const lines = await repository.linesOf(tx, [id]);
    const pending = lines.filter((line) => line.decision === "pending");
    if (pending.length > 0) {
      throw ruleError(
        BUSINESS_RULES.ORDER_PROPOSAL_PENDING,
        `${pending.length} flagged line(s) still need a decision`,
        { lineNos: pending.map((line) => line.lineNo) },
      );
    }
    const toOrder = lines.filter((line) => ordered(line) && line.supplierId !== null);
    if (toOrder.length === 0) {
      throw ruleError(BUSINESS_RULES.ORDER_PROPOSAL_EMPTY, "No accepted line is left to order");
    }
    const bySupplier = toOrder.reduce<Map<string, LineRow[]>>((groups, line) => {
      const key = line.supplierId ?? "";
      return groups.set(key, [...(groups.get(key) ?? []), line]);
    }, new Map());
    const created = await [...bySupplier].reduce<Promise<string[]>>(
      async (done, [supplierId, group]) => {
        const ids = await done;
        const order = await orders.createIn(tx, context, {
          id: newId(),
          branchId: proposal.branchId,
          supplierId,
          expectedDate: null,
          notes: "From the buyer workbench (order proposal)",
          lines: group.map((line) => ({
            variantId: line.variantId,
            qtyMilli: line.finalQtyMilli ?? line.proposedQtyMilli,
            costPaisa: line.lastCostPaisa ?? undefined,
            packId: line.packId,
            notes: null,
          })),
        });
        await group.reduce(
          (chain, line) =>
            chain.then(() => repository.updateLine(tx, line.id, { purchaseOrderId: order.id })),
          Promise.resolve(),
        );
        return [...ids, order.id];
      },
      Promise.resolve([]),
    );
    await repository.updateProposal(tx, id, {
      status: "converted",
      convertedAt: new Date(),
      convertedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "order_proposal.converted",
      entityType: "order_proposal",
      entityId: id,
      branchId: proposal.branchId,
      after: { purchaseOrderIds: created, lines: toOrder.length },
    });
  });
  return get(context, id);
}

export async function cancel(context: AuthedContext, id: string): Promise<OrderProposalDetailDto> {
  await db.transaction(async (tx) => {
    const proposal = await lockOpen(tx, context, id);
    await repository.updateProposal(tx, id, { status: "cancelled" });
    await audit.record(tx, context, {
      action: "order_proposal.cancelled",
      entityType: "order_proposal",
      entityId: id,
      branchId: proposal.branchId,
      before: { status: "open" },
      after: { status: "cancelled" },
    });
  });
  return get(context, id);
}
