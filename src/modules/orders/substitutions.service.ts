/**
 * APP-11 (D-265), ONL-06: while picking, a product is out; the picker proposes a substitute and
 * the customer answers in the app within `online.substitutionReplyMinutes`. An approved one is
 * the customer's agreement when the line is picked (no call needed); declined or unanswered, the
 * order's own choice applies (call, send similar, leave out).
 */
import {
  BUSINESS_RULES,
  CONFLICT_REASONS,
  formatQty,
  milliQty,
  type proposeSubstitutionBodySchema,
  type SubstitutionProposalDto,
} from "@supershop/shared";
import { and, asc, eq, lt } from "drizzle-orm";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { orderItems, substitutionProposals } from "../../db/schema";
import { AppError, conflictError, notFound, ruleError } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { sendMessage } from "../messaging/messaging.service";
import { getSetting } from "../org/settings.service";
import { branchOffer, mediaUrl, shelfPrice } from "../store/catalog.service";
import { customerOf } from "../store/checkout.service";
import * as storeRepository from "../store/store.repository";
import * as ordersRepository from "./orders.repository";
import { lockVisible } from "./orders.service";

type ProposalRow = typeof substitutionProposals.$inferSelect;

/** Pending proposals past their time become `expired` (read and answer both see it). */
async function expireDue(database: DbOrTx, orderId: string, now: Date): Promise<void> {
  await database
    .update(substitutionProposals)
    .set({ status: "expired" })
    .where(
      and(
        eq(substitutionProposals.orderId, orderId),
        eq(substitutionProposals.status, "pending"),
        lt(substitutionProposals.expiresAt, now),
      ),
    );
}

async function dtos(
  database: DbOrTx,
  branchId: string,
  rows: readonly ProposalRow[],
): Promise<SubstitutionProposalDto[]> {
  if (rows.length === 0) return [];
  const items = await database
    .select()
    .from(orderItems)
    .where(eq(orderItems.orderId, rows[0]?.orderId ?? ""));
  const itemOf = new Map(items.map((item) => [item.id, item]));
  const variantIds = [
    ...new Set(
      rows.flatMap((row) => [
        row.variantId,
        itemOf.get(row.orderItemId)?.variantId ?? row.variantId,
      ]),
    ),
  ];
  const [facts, offer] = await Promise.all([
    storeRepository.variantFacts(database, variantIds),
    branchOffer(database, branchId, variantIds),
  ]);
  const nameOf = (variantId: string) => {
    const fact = facts.get(variantId);
    const variant = offer.items.get(variantId);
    return [fact?.productName, variant?.name].filter(Boolean).join(" — ") || "Product";
  };
  const imageOf = (variantId: string) => {
    const fact = facts.get(variantId);
    return fact?.restrictedClass === "tobacco" ? null : mediaUrl(fact?.imageKey ?? null);
  };
  return rows.flatMap((row) => {
    const item = itemOf.get(row.orderItemId);
    if (!item) return [];
    const proposed = offer.items.get(row.variantId);
    return [
      {
        id: row.id,
        orderId: row.orderId,
        itemId: item.id,
        lineNo: item.lineNo,
        original: {
          variantId: item.variantId,
          name: nameOf(item.variantId),
          imageUrl: imageOf(item.variantId),
          unitPricePaisa: item.unitPricePaisa,
          qtyMilli: item.qtyMilli,
        },
        proposed: {
          variantId: row.variantId,
          name: nameOf(row.variantId),
          imageUrl: imageOf(row.variantId),
          unitPricePaisa: proposed ? shelfPrice(proposed) : 0,
        },
        qtyMilli: row.qtyMilli,
        status: row.status,
        expiresAt: row.expiresAt.toISOString(),
        answeredAt: row.answeredAt?.toISOString() ?? null,
      },
    ];
  });
}

async function listRows(database: DbOrTx, orderId: string): Promise<ProposalRow[]> {
  return database
    .select()
    .from(substitutionProposals)
    .where(eq(substitutionProposals.orderId, orderId))
    .orderBy(asc(substitutionProposals.createdAt));
}

/** The picker proposes a substitute for a line still being picked (`order.pick`). */
export async function propose(
  context: AuthedContext,
  orderId: string,
  body: z.output<typeof proposeSubstitutionBodySchema>,
): Promise<{ proposals: SubstitutionProposalDto[]; created: boolean }> {
  const now = new Date();
  const result = await db.transaction(async (tx) => {
    const order = await lockVisible(tx, context, orderId);
    const [existing] = await tx
      .select()
      .from(substitutionProposals)
      .where(eq(substitutionProposals.id, body.id));
    if (existing) {
      if (existing.orderId !== orderId || existing.orderItemId !== body.itemId) {
        throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "Another proposal has this id");
      }
      return { order, created: false, item: null, minutes: 0 };
    }
    if (order.status !== "picking") {
      throw conflictError(CONFLICT_REASONS.INVALID_STATE, "Start picking the order first", {
        status: order.status,
      });
    }
    const items = await ordersRepository.itemsOf(tx, orderId);
    const item = items.find((candidate) => candidate.id === body.itemId);
    if (!item || item.status !== "pending") {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "itemId", message: "This line is not waiting to be picked" },
      ]);
    }
    if (body.variantId === item.variantId) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "variantId", message: "A substitute must be another product" },
      ]);
    }
    const facts = await storeRepository.variantFacts(tx, [body.variantId]);
    if (!facts.get(body.variantId)?.isOnline) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "variantId", message: "The substitute is not sold online" },
      ]);
    }
    const preference = item.substitution ?? order.substitutionPreference;
    if (preference === "skip") {
      throw ruleError(
        BUSINESS_RULES.SUBSTITUTION_NOT_ALLOWED,
        "The customer asked to leave this product out if it is not available",
        { itemId: item.id, preference },
      );
    }
    const minutes = await getSetting("online.substitutionReplyMinutes", order.branchId, tx);
    await tx.insert(substitutionProposals).values({
      id: body.id,
      orderId,
      orderItemId: item.id,
      branchId: order.branchId,
      variantId: body.variantId,
      qtyMilli: body.qtyMilli,
      proposedBy: context.actor.id,
      expiresAt: new Date(now.getTime() + minutes * 60_000),
      createdAt: now,
    });
    await audit.record(tx, context, {
      action: "order.substitute_proposed",
      entityType: "order",
      entityId: orderId,
      branchId: order.branchId,
      after: { itemId: item.id, variantId: body.variantId, qtyMilli: body.qtyMilli, minutes },
    });
    return { order, created: true, item, minutes };
  });
  const proposals = await dtos(db, result.order.branchId, await listRows(db, orderId));
  if (result.created && result.item) {
    const mine = proposals.find((proposal) => proposal.id === body.id);
    // Push to the customer's app only: without the app the picker calls as before.
    await sendMessage({
      template: "order_substitution",
      values: {
        name: result.order.contactName,
        order: result.order.number,
        item: mine?.original.name ?? "A product",
        substitute: `${mine?.proposed.name ?? "another product"} (${formatQty(milliQty(body.qtyMilli))})`,
        minutes: String(result.minutes),
      },
      channels: ["push"],
      customerId: result.order.customerId,
      branchId: result.order.branchId,
      related: { type: "order", id: orderId },
    });
  }
  return { proposals, created: result.created };
}

/** The picker's view: every proposal of the order and its answer. */
export async function forStaff(
  context: AuthedContext,
  orderId: string,
): Promise<SubstitutionProposalDto[]> {
  const order = await db.transaction(async (tx) => {
    const found = await lockVisible(tx, context, orderId);
    await expireDue(tx, orderId, new Date());
    return found;
  });
  return dtos(db, order.branchId, await listRows(db, orderId));
}

/** The customer's view in the app: proposals of their own order. */
export async function forCustomer(
  context: AuthedContext,
  orderId: string,
): Promise<SubstitutionProposalDto[]> {
  const customerId = await customerOf(context);
  const order = await ordersRepository.findOrder(db, orderId);
  if (!order || order.customerId !== customerId) throw notFound("Order");
  await expireDue(db, orderId, new Date());
  return dtos(db, order.branchId, await listRows(db, orderId));
}

/** The customer says yes or no while the proposal is open. */
export async function answer(
  context: AuthedContext,
  orderId: string,
  proposalId: string,
  approve: boolean,
): Promise<SubstitutionProposalDto> {
  const customerId = await customerOf(context);
  const now = new Date();
  const order = await db.transaction(async (tx: Tx) => {
    const found = await ordersRepository.lockOrder(tx, orderId);
    if (!found || found.customerId !== customerId) throw notFound("Order");
    await expireDue(tx, orderId, now);
    const [proposal] = await tx
      .select()
      .from(substitutionProposals)
      .where(
        and(eq(substitutionProposals.id, proposalId), eq(substitutionProposals.orderId, orderId)),
      )
      .for("update");
    if (!proposal) throw notFound("Substitute");
    const wanted = approve ? "approved" : "declined";
    if (proposal.status === wanted) return found;
    if (proposal.status !== "pending" || found.status !== "picking") {
      throw ruleError(
        BUSINESS_RULES.SUBSTITUTION_PROPOSAL_CLOSED,
        proposal.status === "expired"
          ? "The time to answer has passed; we follow your order's choice"
          : "This substitute was already answered",
        { status: proposal.status },
      );
    }
    await tx
      .update(substitutionProposals)
      .set({ status: wanted, answeredAt: now })
      .where(eq(substitutionProposals.id, proposalId));
    await audit.record(tx, context, {
      action: "order.substitute_answered",
      entityType: "order",
      entityId: orderId,
      branchId: found.branchId,
      after: { proposalId, answer: wanted },
    });
    return found;
  });
  const rows = await listRows(db, orderId);
  const [dto] = await dtos(
    db,
    order.branchId,
    rows.filter((row) => row.id === proposalId),
  );
  if (!dto) throw notFound("Substitute");
  return dto;
}

/** Picking: has the customer approved this substitute for this line in the app? */
export async function approvedInApp(tx: Tx, itemId: string, variantId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: substitutionProposals.id })
    .from(substitutionProposals)
    .where(
      and(
        eq(substitutionProposals.orderItemId, itemId),
        eq(substitutionProposals.variantId, variantId),
        eq(substitutionProposals.status, "approved"),
      ),
    )
    .limit(1);
  return row !== undefined;
}
