import { and, asc, desc, eq, ilike, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { coupons, customers, promotionBranches, promotions } from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";

export type CouponRow = typeof coupons.$inferSelect;

const couponColumns = {
  coupon: coupons,
  promotionName: promotions.name,
  customerName: customers.name,
};

export type CouponWithNames = {
  coupon: CouponRow;
  promotionName: string;
  customerName: string | null;
};

function selectCoupons(database: DbOrTx) {
  return database
    .select(couponColumns)
    .from(coupons)
    .innerJoin(promotions, eq(promotions.id, coupons.promotionId))
    .leftJoin(customers, eq(customers.id, coupons.customerId));
}

export async function findCoupon(
  database: DbOrTx,
  id: string,
): Promise<CouponWithNames | undefined> {
  const [row] = await selectCoupons(database).where(eq(coupons.id, id));
  return row;
}

export async function lockCoupon(tx: Tx, id: string): Promise<CouponRow | undefined> {
  const [row] = await tx.select().from(coupons).where(eq(coupons.id, id)).for("update");
  return row;
}

export async function codeTaken(database: DbOrTx, code: string): Promise<boolean> {
  const [row] = await database
    .select({ id: coupons.id })
    .from(coupons)
    .where(eq(coupons.code, code));
  return row !== undefined;
}

export async function insertCoupon(tx: Tx, row: typeof coupons.$inferInsert): Promise<void> {
  await tx.insert(coupons).values(row);
}

export async function updateCoupon(
  tx: Tx,
  id: string,
  values: Partial<typeof coupons.$inferInsert>,
): Promise<CouponRow> {
  const [row] = await tx.update(coupons).set(values).where(eq(coupons.id, id)).returning();
  if (!row) throw new Error("coupon update returned nothing");
  return row;
}

export async function activeCustomerExists(database: DbOrTx, id: string): Promise<boolean> {
  const [row] = await database
    .select({ id: customers.id })
    .from(customers)
    .where(and(eq(customers.id, id), eq(customers.isActive, true)));
  return row !== undefined;
}

export async function listCoupons(
  database: DbOrTx,
  filters: {
    readonly promotionId?: string | undefined;
    readonly customerId?: string | undefined;
    readonly status: "active" | "inactive" | "all";
    readonly q?: string | undefined;
    readonly visibleBranchIds: readonly string[] | "all";
  },
  page: {
    readonly page: number;
    readonly pageSize: number;
    readonly sort: { readonly field: "code" | "createdAt"; readonly direction: "asc" | "desc" };
  },
): Promise<{ rows: CouponWithNames[]; total: number }> {
  let visible: SQL | undefined;
  if (filters.visibleBranchIds !== "all") {
    const noBranches = sql`not exists (select 1 from ${promotionBranches} pb where pb.promotion_id = ${coupons.promotionId})`;
    visible =
      filters.visibleBranchIds.length === 0
        ? noBranches
        : sql`(${noBranches} or exists (select 1 from ${promotionBranches} pb where pb.promotion_id = ${coupons.promotionId} and pb.branch_id in (${sql.join(
            filters.visibleBranchIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})))`;
  }
  const where = and(
    filters.promotionId ? eq(coupons.promotionId, filters.promotionId) : undefined,
    filters.customerId ? eq(coupons.customerId, filters.customerId) : undefined,
    filters.status === "all" ? undefined : eq(coupons.isActive, filters.status === "active"),
    filters.q ? ilike(coupons.code, likePattern(filters.q.toUpperCase())) : undefined,
    visible,
  );
  const column = page.sort.field === "code" ? coupons.code : coupons.createdAt;
  const order = page.sort.direction === "asc" ? asc(column) : desc(column);
  const { limit, offset } = pageWindow(page);
  const [rows, [count]] = await Promise.all([
    selectCoupons(database)
      .where(where)
      .orderBy(order, asc(coupons.id))
      .limit(limit)
      .offset(offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(coupons)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}
