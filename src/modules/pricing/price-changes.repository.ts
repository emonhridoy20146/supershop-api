import {
  and,
  asc,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNull,
  lt,
  lte,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbOrTx, Tx } from "../../db/client";
import { branches, priceChanges, priceGroups, products, users, variants } from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";

export type PriceChangeRow = typeof priceChanges.$inferSelect;

const creators = alias(users, "creators");
const cancellers = alias(users, "cancellers");
const approvers = alias(users, "approvers");
const rejecters = alias(users, "rejecters");

function views(database: DbOrTx) {
  return database
    .select({
      change: priceChanges,
      sku: variants.sku,
      variantName: variants.name,
      productId: products.id,
      productName: products.name,
      branchCode: branches.code,
      branchName: branches.name,
      groupCode: priceGroups.code,
      groupName: priceGroups.name,
      creatorName: creators.name,
      cancellerName: cancellers.name,
      approverName: approvers.name,
      rejecterName: rejecters.name,
    })
    .from(priceChanges)
    .innerJoin(variants, eq(variants.id, priceChanges.variantId))
    .innerJoin(products, eq(products.id, variants.productId))
    .leftJoin(branches, eq(branches.id, priceChanges.branchId))
    .leftJoin(priceGroups, eq(priceGroups.id, priceChanges.priceGroupId))
    .leftJoin(creators, eq(creators.id, priceChanges.createdBy))
    .leftJoin(cancellers, eq(cancellers.id, priceChanges.cancelledBy))
    .leftJoin(approvers, eq(approvers.id, priceChanges.approvedBy))
    .leftJoin(rejecters, eq(rejecters.id, priceChanges.rejectedBy));
}

export type PriceChangeView = Awaited<ReturnType<typeof views>>[number];

export async function findChange(
  database: DbOrTx,
  id: string,
): Promise<PriceChangeRow | undefined> {
  const [row] = await database.select().from(priceChanges).where(eq(priceChanges.id, id));
  return row;
}

export function findChanges(database: DbOrTx, ids: readonly string[]): Promise<PriceChangeRow[]> {
  if (ids.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(priceChanges)
    .where(inArray(priceChanges.id, [...ids]));
}

/** The changes with the names their DTOs need, in the order of `ids`. */
export async function findViews(
  database: DbOrTx,
  ids: readonly string[],
): Promise<PriceChangeView[]> {
  if (ids.length === 0) return [];
  const rows = await views(database).where(inArray(priceChanges.id, [...ids]));
  const byId = new Map(rows.map((row) => [row.change.id, row]));
  return ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
}

/** Locks one change; with `skipLocked`, returns nothing when another worker holds it. */
export async function lockChange(
  tx: Tx,
  id: string,
  options: { skipLocked?: boolean } = {},
): Promise<PriceChangeRow | undefined> {
  const [row] = await tx
    .select()
    .from(priceChanges)
    .where(eq(priceChanges.id, id))
    .for("update", options.skipLocked ? { skipLocked: true } : {});
  return row;
}

export async function insertChange(
  tx: Tx,
  row: typeof priceChanges.$inferInsert,
): Promise<PriceChangeRow> {
  const [change] = await tx.insert(priceChanges).values(row).returning();
  if (!change) throw new Error("price change insert returned nothing");
  return change;
}

export async function updateChange(
  tx: Tx,
  id: string,
  values: Partial<typeof priceChanges.$inferInsert>,
): Promise<PriceChangeRow> {
  const [change] = await tx
    .update(priceChanges)
    .set(values)
    .where(eq(priceChanges.id, id))
    .returning();
  if (!change) throw new Error("price change update returned nothing");
  return change;
}

/** Scheduled changes whose time has come, oldest first (uses `price_changes_due_idx`). */
export async function dueChangeIds(database: DbOrTx, now: Date, limit: number): Promise<string[]> {
  const rows = await database
    .select({ id: priceChanges.id })
    .from(priceChanges)
    .where(and(eq(priceChanges.status, "scheduled"), lte(priceChanges.effectiveAt, now)))
    .orderBy(asc(priceChanges.effectiveAt), asc(priceChanges.id))
    .limit(limit);
  return rows.map((row) => row.id);
}

export interface PriceChangeFilters {
  variantId?: string | undefined;
  productId?: string | undefined;
  branchId?: string | undefined;
  priceGroupId?: string | undefined;
  status?: PriceChangeRow["status"] | undefined;
  q?: string | undefined;
  /** Inclusive lower and exclusive upper bound on `effective_at`. */
  from?: Date | undefined;
  before?: Date | undefined;
  /** Base-price changes are company-wide; branch overrides are limited to these branches. */
  scope: ReadonlySet<string> | "all";
}

export async function listChanges(
  database: DbOrTx,
  filters: PriceChangeFilters,
  page: {
    page: number;
    pageSize: number;
    sort: { field: "effectiveAt" | "createdAt"; direction: "asc" | "desc" };
  },
) {
  const conditions: (SQL | undefined)[] = [];
  if (filters.variantId) conditions.push(eq(priceChanges.variantId, filters.variantId));
  if (filters.productId) conditions.push(eq(variants.productId, filters.productId));
  if (filters.branchId === "base") {
    conditions.push(isNull(priceChanges.branchId), isNull(priceChanges.priceGroupId));
  } else if (filters.branchId) conditions.push(eq(priceChanges.branchId, filters.branchId));
  if (filters.priceGroupId) conditions.push(eq(priceChanges.priceGroupId, filters.priceGroupId));
  if (filters.status) conditions.push(eq(priceChanges.status, filters.status));
  if (filters.from) conditions.push(gte(priceChanges.effectiveAt, filters.from));
  if (filters.before) conditions.push(lt(priceChanges.effectiveAt, filters.before));
  if (filters.q) {
    const pattern = likePattern(filters.q);
    conditions.push(
      or(
        ilike(variants.sku, pattern),
        ilike(variants.name, pattern),
        ilike(products.name, pattern),
      ),
    );
  }
  if (filters.scope !== "all") {
    conditions.push(
      filters.scope.size === 0
        ? isNull(priceChanges.branchId)
        : or(isNull(priceChanges.branchId), inArray(priceChanges.branchId, [...filters.scope])),
    );
  }
  const where = and(...conditions);
  const column =
    page.sort.field === "effectiveAt" ? priceChanges.effectiveAt : priceChanges.createdAt;
  const direction = page.sort.direction === "asc" ? asc : desc;
  const { limit, offset } = pageWindow(page);
  const [rows, totals] = await Promise.all([
    views(database)
      .where(where)
      .orderBy(direction(column), direction(priceChanges.id))
      .limit(limit)
      .offset(offset),
    database
      .select({ count: sql<number>`count(*)::int` })
      .from(priceChanges)
      .innerJoin(variants, eq(variants.id, priceChanges.variantId))
      .innerJoin(products, eq(products.id, variants.productId))
      .where(where),
  ]);
  return { rows, total: totals[0]?.count ?? 0 };
}
