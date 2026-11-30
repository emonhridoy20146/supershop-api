import { and, asc, desc, eq, isNull, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { branches, governmentPrices, purchaseLimits, variants } from "../../db/schema";
import { pageWindow } from "../../lib/pagination";

export type GovernmentPriceRow = typeof governmentPrices.$inferSelect;
export type PurchaseLimitRow = typeof purchaseLimits.$inferSelect;

const variantRef = { variantSku: variants.sku, variantName: variants.name };

export async function variantRefOf(database: DbOrTx, id: string) {
  const [row] = await database
    .select({ id: variants.id, sku: variants.sku, name: variants.name })
    .from(variants)
    .where(eq(variants.id, id));
  return row;
}

// Government-fixed maximum prices (PRC-10)

export async function findGovernmentPrice(database: DbOrTx, id: string) {
  const [row] = await database
    .select({ price: governmentPrices, ...variantRef })
    .from(governmentPrices)
    .innerJoin(variants, eq(variants.id, governmentPrices.variantId))
    .where(eq(governmentPrices.id, id));
  return row;
}

export async function insertGovernmentPrice(
  tx: Tx,
  row: typeof governmentPrices.$inferInsert,
): Promise<void> {
  await tx.insert(governmentPrices).values(row);
}

export async function deactivateGovernmentPrice(
  tx: Tx,
  id: string,
  userId: string,
): Promise<boolean> {
  const rows = await tx
    .update(governmentPrices)
    .set({ isActive: false, updatedAt: new Date(), updatedBy: userId })
    .where(and(eq(governmentPrices.id, id), eq(governmentPrices.isActive, true)))
    .returning({ id: governmentPrices.id });
  return rows.length > 0;
}

export async function listGovernmentPrices(
  database: DbOrTx,
  filters: {
    readonly variantId?: string | undefined;
    readonly status: "active" | "inactive" | "all";
  },
  page: {
    readonly page: number;
    readonly pageSize: number;
    readonly sort: {
      readonly field: "effectiveFrom" | "maxPricePaisa";
      readonly direction: "asc" | "desc";
    };
  },
) {
  const where = and(
    filters.variantId ? eq(governmentPrices.variantId, filters.variantId) : undefined,
    filters.status === "all"
      ? undefined
      : eq(governmentPrices.isActive, filters.status === "active"),
  );
  const column =
    page.sort.field === "effectiveFrom"
      ? governmentPrices.effectiveFrom
      : governmentPrices.maxPricePaisa;
  const { limit, offset } = pageWindow(page);
  const rows = await database
    .select({ price: governmentPrices, ...variantRef })
    .from(governmentPrices)
    .innerJoin(variants, eq(variants.id, governmentPrices.variantId))
    .where(where)
    .orderBy(page.sort.direction === "asc" ? asc(column) : desc(column), asc(governmentPrices.id))
    .limit(limit)
    .offset(offset);
  const total = await database.$count(governmentPrices, where);
  return { rows, total };
}

// Purchase limits (PRC-20)

function scopeOf(branchId: string | null): SQL {
  return branchId === null
    ? isNull(purchaseLimits.branchId)
    : eq(purchaseLimits.branchId, branchId);
}

export async function lockLimit(tx: Tx, variantId: string, branchId: string | null) {
  const [row] = await tx
    .select()
    .from(purchaseLimits)
    .where(and(eq(purchaseLimits.variantId, variantId), scopeOf(branchId)))
    .for("update");
  return row;
}

export async function insertLimit(tx: Tx, row: typeof purchaseLimits.$inferInsert): Promise<void> {
  await tx.insert(purchaseLimits).values(row);
}

export async function updateLimit(
  tx: Tx,
  id: string,
  values: Partial<typeof purchaseLimits.$inferInsert>,
): Promise<void> {
  await tx.update(purchaseLimits).set(values).where(eq(purchaseLimits.id, id));
}

const limitView = {
  limit: purchaseLimits,
  ...variantRef,
  branchCode: branches.code,
  branchName: branches.name,
};

export async function findLimitView(database: DbOrTx, id: string) {
  const [row] = await database
    .select(limitView)
    .from(purchaseLimits)
    .innerJoin(variants, eq(variants.id, purchaseLimits.variantId))
    .leftJoin(branches, eq(branches.id, purchaseLimits.branchId))
    .where(eq(purchaseLimits.id, id));
  return row;
}

export async function listLimits(
  database: DbOrTx,
  filters: {
    readonly variantId?: string | undefined;
    readonly branchId?: string | undefined;
    readonly status: "active" | "inactive" | "all";
    /** Company-wide limits are always listed; branch limits only for these branches. */
    readonly branchIds: readonly string[] | "all";
  },
  page: {
    readonly page: number;
    readonly pageSize: number;
    readonly sort: { readonly direction: "asc" | "desc" };
  },
) {
  const where = and(
    filters.variantId ? eq(purchaseLimits.variantId, filters.variantId) : undefined,
    filters.branchId ? eq(purchaseLimits.branchId, filters.branchId) : undefined,
    filters.status === "all" ? undefined : eq(purchaseLimits.isActive, filters.status === "active"),
    filters.branchIds === "all"
      ? undefined
      : filters.branchIds.length === 0
        ? isNull(purchaseLimits.branchId)
        : sql`(${purchaseLimits.branchId} is null or ${purchaseLimits.branchId} in (${sql.join(
            filters.branchIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )}))`,
  );
  const { limit, offset } = pageWindow(page);
  const rows = await database
    .select(limitView)
    .from(purchaseLimits)
    .innerJoin(variants, eq(variants.id, purchaseLimits.variantId))
    .leftJoin(branches, eq(branches.id, purchaseLimits.branchId))
    .where(where)
    .orderBy(
      page.sort.direction === "asc"
        ? asc(purchaseLimits.updatedAt)
        : desc(purchaseLimits.updatedAt),
      asc(purchaseLimits.id),
    )
    .limit(limit)
    .offset(offset);
  const total = await database.$count(purchaseLimits, where);
  return { rows, total };
}
