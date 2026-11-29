import { and, desc, eq, gte, isNotNull, lte, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { branches, customerPoints, pointsLedger, users } from "../../db/schema";
import { pageWindow } from "../../lib/pagination";

export type PointsEntryRow = typeof pointsLedger.$inferSelect;

/** Locks the customer's balance row, creating it on first use. */
export async function lockBalance(tx: Tx, customerId: string): Promise<number> {
  await tx.insert(customerPoints).values({ customerId, balance: 0 }).onConflictDoNothing();
  const [row] = await tx
    .select({ balance: customerPoints.balance })
    .from(customerPoints)
    .where(eq(customerPoints.customerId, customerId))
    .for("update");
  if (!row) throw new Error("customer_points row missing after insert");
  return row.balance;
}

export async function balanceOf(database: DbOrTx, customerId: string): Promise<number> {
  const [row] = await database
    .select({ balance: customerPoints.balance })
    .from(customerPoints)
    .where(eq(customerPoints.customerId, customerId));
  return row?.balance ?? 0;
}

export async function findEntry(database: DbOrTx, id: string): Promise<PointsEntryRow | undefined> {
  const [row] = await database.select().from(pointsLedger).where(eq(pointsLedger.id, id));
  return row;
}

export async function insertEntry(tx: Tx, row: typeof pointsLedger.$inferInsert): Promise<void> {
  await tx.insert(pointsLedger).values(row);
}

export async function setBalance(tx: Tx, customerId: string, balance: number): Promise<void> {
  await tx
    .update(customerPoints)
    .set({ balance, updatedAt: new Date() })
    .where(eq(customerPoints.customerId, customerId));
}

/** Lots (earned and hand-added points) and the points used so far, for FIFO expiry. */
export async function expiryFacts(database: DbOrTx, customerId: string) {
  // Sequential: called inside the expiry transaction.
  const lots = await database
    .select({
      id: pointsLedger.id,
      points: pointsLedger.points,
      earnedOn: pointsLedger.businessDate,
      expiresOn: pointsLedger.expiresOn,
    })
    .from(pointsLedger)
    .where(
      and(
        eq(pointsLedger.customerId, customerId),
        sql`${pointsLedger.points} > 0`,
        sql`${pointsLedger.type} in ('earn', 'adjust')`,
      ),
    );
  const [used] = await database
    .select({
      used: sql<number>`coalesce(sum(case when ${pointsLedger.points} < 0 then -${pointsLedger.points} when ${pointsLedger.type} = 'restore' then -${pointsLedger.points} else 0 end), 0)::int`,
    })
    .from(pointsLedger)
    .where(eq(pointsLedger.customerId, customerId));

  return { lots, usedPoints: Math.max(0, used?.used ?? 0) };
}

/** Customers holding a lot whose expiry date has come (the nightly job's work list). */
export async function customersWithDueLots(database: DbOrTx, today: string): Promise<string[]> {
  const rows = await database
    .selectDistinct({ customerId: pointsLedger.customerId })
    .from(pointsLedger)
    .innerJoin(customerPoints, eq(customerPoints.customerId, pointsLedger.customerId))
    .where(
      and(
        isNotNull(pointsLedger.expiresOn),
        lte(pointsLedger.expiresOn, today),
        sql`${pointsLedger.points} > 0`,
        sql`${customerPoints.balance} > 0`,
      ),
    );
  return rows.map((row) => row.customerId);
}

export async function listEntries(
  database: DbOrTx,
  customerId: string,
  filters: {
    readonly from?: string | undefined;
    readonly to?: string | undefined;
    readonly type?: PointsEntryRow["type"] | undefined;
  },
  page: {
    readonly page: number;
    readonly pageSize: number;
    readonly sort: { readonly direction: "asc" | "desc" };
  },
) {
  const where = and(
    eq(pointsLedger.customerId, customerId),
    filters.from ? gte(pointsLedger.businessDate, filters.from) : undefined,
    filters.to ? lte(pointsLedger.businessDate, filters.to) : undefined,
    filters.type ? eq(pointsLedger.type, filters.type) : undefined,
  );
  const { limit, offset } = pageWindow(page);
  const order =
    page.sort.direction === "asc"
      ? [sql`${pointsLedger.createdAt} asc`, sql`${pointsLedger.id} asc`]
      : [desc(pointsLedger.createdAt), desc(pointsLedger.id)];
  const [rows, [count]] = await Promise.all([
    database
      .select({
        entry: pointsLedger,
        branchCode: branches.code,
        branchName: branches.name,
        userName: users.name,
      })
      .from(pointsLedger)
      .leftJoin(branches, eq(branches.id, pointsLedger.branchId))
      .leftJoin(users, eq(users.id, pointsLedger.createdBy))
      .where(where)
      .orderBy(...order)
      .limit(limit)
      .offset(offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(pointsLedger)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}
