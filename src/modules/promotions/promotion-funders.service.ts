/**
 * PRC-15 / PRC-16 (D-191): the register of banks and MFS providers that fund promotions. A bank's
 * card BIN prefixes tie card-tender offers and reward-point redemptions to the bank that pays.
 */
import {
  CONFLICT_REASONS,
  funderForCardBin,
  type CreatePromotionFunderBody,
  type PromotionFunderDto,
  type PromotionFunderKind,
  type UpdatePromotionFunderBody,
} from "@supershop/shared";
import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { db, type DbOrTx } from "../../db/client";
import { promotionFunders } from "../../db/schema";
import { AppError, conflictError, notFound } from "../../lib/errors";
import { likePattern, pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { assertFresh } from "../catalog/common";

type FunderRow = typeof promotionFunders.$inferSelect;

function toDto(row: FunderRow): PromotionFunderDto {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    kind: row.kind,
    contactName: row.contactName,
    phone: row.phone,
    claimEmail: row.claimEmail,
    cardBinPrefixes: row.cardBinPrefixes,
    acceptsRewardPoints: row.acceptsRewardPoints,
    isActive: row.isActive,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function snapshot(row: FunderRow) {
  return {
    code: row.code,
    name: row.name,
    kind: row.kind,
    contactName: row.contactName,
    phone: row.phone,
    claimEmail: row.claimEmail,
    cardBinPrefixes: row.cardBinPrefixes,
    acceptsRewardPoints: row.acceptsRewardPoints,
    isActive: row.isActive,
  };
}

async function find(database: DbOrTx, id: string): Promise<FunderRow | undefined> {
  const [row] = await database.select().from(promotionFunders).where(eq(promotionFunders.id, id));
  return row;
}

export async function get(_context: AuthedContext, id: string): Promise<PromotionFunderDto> {
  const row = await find(db, id);
  if (!row) throw notFound("Funder");
  return toDto(row);
}

const SORT_COLUMNS = {
  name: promotionFunders.name,
  code: promotionFunders.code,
  createdAt: promotionFunders.createdAt,
} as const;

export async function list(
  _context: AuthedContext,
  query: {
    page: number;
    pageSize: number;
    sort: { field: keyof typeof SORT_COLUMNS; direction: "asc" | "desc" };
    q?: string | undefined;
    kind?: PromotionFunderKind | undefined;
    active?: "true" | "false" | undefined;
  },
): Promise<{ rows: PromotionFunderDto[]; total: number }> {
  const conditions: (SQL | undefined)[] = [];
  if (query.kind) conditions.push(eq(promotionFunders.kind, query.kind));
  if (query.active) conditions.push(eq(promotionFunders.isActive, query.active === "true"));
  if (query.q) {
    const pattern = likePattern(query.q);
    conditions.push(
      sql`(${promotionFunders.name} ilike ${pattern} or ${promotionFunders.code} ilike ${pattern})`,
    );
  }
  const where = and(...conditions);
  const direction = query.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(query);
  const [rows, totals] = await Promise.all([
    db
      .select()
      .from(promotionFunders)
      .where(where)
      .orderBy(direction(SORT_COLUMNS[query.sort.field]), asc(promotionFunders.id))
      .limit(limit)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(promotionFunders)
      .where(where),
  ]);
  return { rows: rows.map(toDto), total: totals[0]?.count ?? 0 };
}

function duplicateCode(error: unknown): never {
  if (
    error instanceof Error &&
    "constraint" in error &&
    error.constraint === "promotion_funders_code_uq"
  ) {
    throw conflictError(CONFLICT_REASONS.DUPLICATE, "Another funder already uses this code", {
      field: "code",
    });
  }
  throw error;
}

export async function create(
  context: AuthedContext,
  body: CreatePromotionFunderBody & { code: string; name: string },
): Promise<{ funder: PromotionFunderDto; created: boolean }> {
  const existing = await find(db, body.id);
  if (existing) {
    if (existing.code !== body.code || existing.kind !== body.kind) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different funder already has this id");
    }
    return { funder: toDto(existing), created: false };
  }
  try {
    await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(promotionFunders)
        .values({
          id: body.id,
          code: body.code,
          name: body.name,
          kind: body.kind,
          contactName: body.contactName ?? null,
          phone: body.phone ?? null,
          claimEmail: body.claimEmail ?? null,
          cardBinPrefixes: body.cardBinPrefixes ?? [],
          acceptsRewardPoints: body.acceptsRewardPoints ?? false,
          isActive: body.isActive ?? true,
          createdBy: context.actor.id,
          updatedBy: context.actor.id,
        })
        .returning();
      if (!row) throw new Error("funder insert returned nothing");
      await audit.record(tx, context, {
        action: "promotion_funder.created",
        entityType: "promotion_funder",
        entityId: row.id,
        branchId: null,
        after: snapshot(row),
      });
    });
  } catch (error) {
    duplicateCode(error);
  }
  return { funder: await get(context, body.id), created: true };
}

export async function update(
  context: AuthedContext,
  id: string,
  body: UpdatePromotionFunderBody,
): Promise<PromotionFunderDto> {
  await db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(promotionFunders)
      .where(eq(promotionFunders.id, id))
      .for("update");
    if (!current) throw notFound("Funder");
    assertFresh(current, body.ifUnmodifiedSince, "funder");
    const next = {
      name: body.name ?? current.name,
      contactName: body.contactName === undefined ? current.contactName : body.contactName,
      phone: body.phone === undefined ? current.phone : body.phone,
      claimEmail: body.claimEmail === undefined ? current.claimEmail : body.claimEmail,
      cardBinPrefixes: body.cardBinPrefixes ?? current.cardBinPrefixes,
      acceptsRewardPoints: body.acceptsRewardPoints ?? current.acceptsRewardPoints,
      isActive: body.isActive ?? current.isActive,
    };
    if (current.kind === "mfs" && (next.cardBinPrefixes.length > 0 || next.acceptsRewardPoints)) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "cardBinPrefixes", message: "Only a bank has card BINs and reward points" },
      ]);
    }
    if (next.acceptsRewardPoints && next.cardBinPrefixes.length === 0) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        {
          path: "cardBinPrefixes",
          message: "Give the bank's card BINs: a redemption is matched to the bank by the card",
        },
      ]);
    }
    const [updated] = await tx
      .update(promotionFunders)
      .set({
        name: next.name,
        contactName: next.contactName,
        phone: next.phone,
        claimEmail: next.claimEmail,
        cardBinPrefixes: next.cardBinPrefixes,
        acceptsRewardPoints: next.acceptsRewardPoints,
        isActive: next.isActive,
        updatedBy: context.actor.id,
        updatedAt: new Date(),
      })
      .where(eq(promotionFunders.id, id))
      .returning();
    if (!updated) throw new Error("funder update returned nothing");
    await audit.record(tx, context, {
      action: "promotion_funder.updated",
      entityType: "promotion_funder",
      entityId: id,
      branchId: null,
      before: snapshot(current),
      after: snapshot(updated),
    });
  });
  return get(context, id);
}

/** PRC-16: the active bank that takes reward points on a card with these first digits. */
export async function rewardPointsBankFor(
  database: DbOrTx,
  cardBin: string,
): Promise<FunderRow | null> {
  const banks = await database
    .select()
    .from(promotionFunders)
    .where(
      and(
        eq(promotionFunders.kind, "bank"),
        eq(promotionFunders.isActive, true),
        eq(promotionFunders.acceptsRewardPoints, true),
      ),
    );
  return funderForCardBin(banks, cardBin);
}

export async function namesOf(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await database
    .select({ id: promotionFunders.id, name: promotionFunders.name })
    .from(promotionFunders)
    .where(inArray(promotionFunders.id, [...ids]));
  return new Map(rows.map((row) => [row.id, row.name]));
}
