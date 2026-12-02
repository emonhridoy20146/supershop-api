import { and, asc, desc, eq, gte, inArray, lte, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbOrTx, Tx } from "../../db/client";
import {
  branches,
  cashMovements,
  heldCarts,
  salePayments,
  saleReturnRefunds,
  saleReturns,
  sales,
  shifts,
  terminals,
  users,
} from "../../db/schema";
import { pageWindow } from "../../lib/pagination";

export type ShiftRow = typeof shifts.$inferSelect;

const closers = alias(users, "closers");

const shiftColumns = {
  shift: shifts,
  branchCode: branches.code,
  branchName: branches.name,
  terminalCode: terminals.code,
  terminalName: terminals.name,
  cashierName: users.name,
  closedByName: closers.name,
};

export type ShiftView = {
  shift: ShiftRow;
  branchCode: string;
  branchName: string;
  terminalCode: string;
  terminalName: string;
  cashierName: string;
  closedByName: string | null;
};

function selectShifts(database: DbOrTx) {
  return database
    .select(shiftColumns)
    .from(shifts)
    .innerJoin(branches, eq(branches.id, shifts.branchId))
    .innerJoin(terminals, eq(terminals.id, shifts.terminalId))
    .innerJoin(users, eq(users.id, shifts.cashierId))
    .leftJoin(closers, eq(closers.id, shifts.closedBy));
}

export async function findView(database: DbOrTx, id: string): Promise<ShiftView | undefined> {
  const [row] = await selectShifts(database).where(eq(shifts.id, id));
  return row;
}

export async function lockShift(tx: Tx, id: string): Promise<ShiftRow | undefined> {
  const [row] = await tx.select().from(shifts).where(eq(shifts.id, id)).for("update");
  return row;
}

export async function findShift(database: DbOrTx, id: string): Promise<ShiftRow | undefined> {
  const [row] = await database.select().from(shifts).where(eq(shifts.id, id));
  return row;
}

export async function openShiftOf(
  database: DbOrTx,
  where: { readonly terminalId?: string; readonly cashierId?: string },
): Promise<ShiftRow | undefined> {
  const [row] = await database
    .select()
    .from(shifts)
    .where(
      and(
        eq(shifts.status, "open"),
        where.terminalId ? eq(shifts.terminalId, where.terminalId) : undefined,
        where.cashierId ? eq(shifts.cashierId, where.cashierId) : undefined,
      ),
    )
    .limit(1);
  return row;
}

/** The terminal, locked so two cashiers cannot open it at once. */
export async function lockTerminal(tx: Tx, id: string) {
  const [row] = await tx
    .select({
      id: terminals.id,
      branchId: terminals.branchId,
      code: terminals.code,
      isActive: terminals.isActive,
    })
    .from(terminals)
    // No shift is ever opened on the online-orders counter (D-122).
    .where(and(eq(terminals.id, id), ne(terminals.type, "online")))
    .for("update");
  return row;
}

export async function insertShift(tx: Tx, row: typeof shifts.$inferInsert): Promise<void> {
  await tx.insert(shifts).values(row);
}

export async function updateShift(
  tx: Tx,
  id: string,
  values: Partial<typeof shifts.$inferInsert>,
): Promise<void> {
  await tx.update(shifts).set(values).where(eq(shifts.id, id));
}

export async function insertCashMovement(
  tx: Tx,
  row: typeof cashMovements.$inferInsert,
): Promise<void> {
  await tx.insert(cashMovements).values(row);
}

export async function findCashMovement(database: DbOrTx, id: string) {
  const [row] = await database.select().from(cashMovements).where(eq(cashMovements.id, id));
  return row;
}

/** Σ of the shift's cash movements: the cash the drawer should hold now. */
export async function expectedCash(database: DbOrTx, shiftId: string): Promise<number> {
  const [row] = await database
    .select({ total: sql<string>`coalesce(sum(${cashMovements.amountPaisa}), 0)::text` })
    .from(cashMovements)
    .where(eq(cashMovements.shiftId, shiftId));
  return Number(row?.total ?? 0);
}

export async function cashByType(database: DbOrTx, shiftId: string) {
  return database
    .select({
      type: cashMovements.type,
      total: sql<string>`sum(${cashMovements.amountPaisa})::text`,
    })
    .from(cashMovements)
    .where(eq(cashMovements.shiftId, shiftId))
    .groupBy(cashMovements.type);
}

export function movementsOf(database: DbOrTx, shiftId: string) {
  return database
    .select({ movement: cashMovements, userName: users.name })
    .from(cashMovements)
    .leftJoin(users, eq(users.id, cashMovements.createdBy))
    .where(eq(cashMovements.shiftId, shiftId))
    .orderBy(asc(cashMovements.createdAt), asc(cashMovements.id));
}

export async function heldCartCount(database: DbOrTx, terminalId: string): Promise<number> {
  const [row] = await database
    .select({ count: sql<number>`count(*)::int` })
    .from(heldCarts)
    .where(eq(heldCarts.terminalId, terminalId));
  return row?.count ?? 0;
}

// ---------------------------------------------------------------------------------------------
// Report figures (POS-12)

export async function salesFigures(database: DbOrTx, shiftId: string) {
  const [row] = await database
    .select({
      count: sql<number>`count(*) filter (where ${sales.status} = 'completed')::int`,
      subtotal: sql<string>`coalesce(sum(${sales.subtotalPaisa}) filter (where ${sales.status} = 'completed'), 0)::text`,
      discount: sql<string>`coalesce(sum(${sales.discountPaisa}) filter (where ${sales.status} = 'completed'), 0)::text`,
      charges: sql<string>`coalesce(sum(${sales.chargesPaisa}) filter (where ${sales.status} = 'completed'), 0)::text`,
      vat: sql<string>`coalesce(sum(${sales.vatPaisa}) filter (where ${sales.status} = 'completed'), 0)::text`,
      rounding: sql<string>`coalesce(sum(${sales.roundingPaisa}) filter (where ${sales.status} = 'completed'), 0)::text`,
      total: sql<string>`coalesce(sum(${sales.totalPaisa}) filter (where ${sales.status} = 'completed'), 0)::text`,
      credit: sql<string>`coalesce(sum(${sales.creditPaisa}) filter (where ${sales.status} = 'completed'), 0)::text`,
      points: sql<string>`coalesce(sum(${sales.pointsRedeemedValuePaisa}) filter (where ${sales.status} = 'completed'), 0)::text`,
      voidCount: sql<number>`count(*) filter (where ${sales.status} = 'voided')::int`,
      voidTotal: sql<string>`coalesce(sum(${sales.totalPaisa}) filter (where ${sales.status} = 'voided'), 0)::text`,
    })
    .from(sales)
    .where(eq(sales.shiftId, shiftId));
  return row;
}

/** Payments of the shift's completed sales by method (change taken off cash). */
export function paymentsByMethod(database: DbOrTx, shiftId: string) {
  return database
    .select({
      method: salePayments.method,
      count: sql<number>`count(*)::int`,
      amount: sql<string>`sum(${salePayments.amountPaisa})::text`,
      change: sql<string>`coalesce(sum(case when ${salePayments.method} = 'cash' then ${sales.changePaisa} else 0 end), 0)::text`,
    })
    .from(salePayments)
    .innerJoin(sales, and(eq(sales.id, salePayments.saleId), eq(sales.soldAt, salePayments.soldAt)))
    .where(and(eq(sales.shiftId, shiftId), eq(sales.status, "completed")))
    .groupBy(salePayments.method)
    .orderBy(asc(salePayments.method));
}

export async function returnFigures(database: DbOrTx, shiftId: string) {
  const [row] = await database
    .select({
      count: sql<number>`count(*)::int`,
      amount: sql<string>`coalesce(sum(${saleReturns.amountPaisa}), 0)::text`,
      refund: sql<string>`coalesce(sum(${saleReturns.refundPaisa}), 0)::text`,
    })
    .from(saleReturns)
    .where(eq(saleReturns.shiftId, shiftId));
  return row;
}

export function refundsByMethod(database: DbOrTx, shiftId: string) {
  return database
    .select({
      method: saleReturnRefunds.method,
      amount: sql<string>`sum(${saleReturnRefunds.amountPaisa})::text`,
    })
    .from(saleReturnRefunds)
    .innerJoin(saleReturns, eq(saleReturns.id, saleReturnRefunds.saleReturnId))
    .where(eq(saleReturns.shiftId, shiftId))
    .groupBy(saleReturnRefunds.method)
    .orderBy(asc(saleReturnRefunds.method));
}

// ---------------------------------------------------------------------------------------------
// List

export async function listShifts(
  database: DbOrTx,
  filters: {
    readonly status: "open" | "closed" | "all";
    readonly terminalId?: string | undefined;
    readonly cashierId?: string | undefined;
    readonly from?: string | undefined;
    readonly to?: string | undefined;
    readonly branchIds: readonly string[] | "all";
    readonly branchId?: string | undefined;
  },
  page: {
    readonly page: number;
    readonly pageSize: number;
    readonly sort: { readonly field: "openedAt" | "closedAt"; readonly direction: "asc" | "desc" };
  },
) {
  const where = and(
    filters.status === "all" ? undefined : eq(shifts.status, filters.status),
    filters.terminalId ? eq(shifts.terminalId, filters.terminalId) : undefined,
    filters.cashierId ? eq(shifts.cashierId, filters.cashierId) : undefined,
    filters.from ? gte(shifts.businessDate, filters.from) : undefined,
    filters.to ? lte(shifts.businessDate, filters.to) : undefined,
    filters.branchId ? eq(shifts.branchId, filters.branchId) : undefined,
    filters.branchIds === "all"
      ? undefined
      : filters.branchIds.length === 0
        ? sql`false`
        : inArray(shifts.branchId, [...filters.branchIds]),
  );
  const column = page.sort.field === "openedAt" ? shifts.openedAt : shifts.closedAt;
  const { limit, offset } = pageWindow(page);
  const [rows, [count]] = await Promise.all([
    selectShifts(database)
      .where(where)
      .orderBy(
        sql`${page.sort.direction === "asc" ? asc(column) : desc(column)} nulls last`,
        asc(shifts.id),
      )
      .limit(limit)
      .offset(offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(shifts)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}
