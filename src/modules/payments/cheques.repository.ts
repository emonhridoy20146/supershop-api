import type { SortSpec } from "@supershop/shared";
import { and, asc, desc, eq, gte, inArray, lte, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { branches, cashAccounts, cheques, supplierPayments } from "../../db/schema";

export type ChequeRow = typeof cheques.$inferSelect;

export async function insertCheque(tx: Tx, row: typeof cheques.$inferInsert): Promise<void> {
  await tx.insert(cheques).values(row);
}

export async function findCheque(database: DbOrTx, id: string) {
  const [row] = await database.select().from(cheques).where(eq(cheques.id, id));
  return row;
}

export async function lockCheque(tx: Tx, id: string) {
  const [row] = await tx.select().from(cheques).where(eq(cheques.id, id)).for("update");
  return row;
}

export async function setStatus(
  tx: Tx,
  id: string,
  values: {
    status: ChequeRow["status"];
    statusNote: string | null;
    updatedBy: string;
    cashAccountId?: string;
  },
): Promise<void> {
  const now = new Date();
  await tx
    .update(cheques)
    .set({ ...values, statusChangedAt: now, updatedAt: now })
    .where(eq(cheques.id, id));
}

export interface ChequeFilters {
  readonly branchIds: readonly string[] | "all";
  readonly direction?: ChequeRow["direction"] | undefined;
  readonly status?: ChequeRow["status"] | undefined;
  readonly partyType?: ChequeRow["partyType"] | undefined;
  readonly partyId?: string | undefined;
  readonly dueFrom?: string | undefined;
  readonly dueTo?: string | undefined;
  readonly q?: string | undefined;
}

/** Company-level cheques (no branch) are visible to every user who may see the register. */
function whereOf(filters: ChequeFilters): SQL | undefined {
  return and(
    filters.branchIds === "all"
      ? undefined
      : filters.branchIds.length === 0
        ? sql`${cheques.branchId} is null`
        : sql`(${cheques.branchId} is null or ${inArray(cheques.branchId, [...filters.branchIds])})`,
    filters.direction ? eq(cheques.direction, filters.direction) : undefined,
    filters.status ? eq(cheques.status, filters.status) : undefined,
    filters.partyType ? eq(cheques.partyType, filters.partyType) : undefined,
    filters.partyId ? eq(cheques.partyId, filters.partyId) : undefined,
    filters.dueFrom ? gte(cheques.dueDate, filters.dueFrom) : undefined,
    filters.dueTo ? lte(cheques.dueDate, filters.dueTo) : undefined,
    filters.q
      ? sql`(${cheques.number} ilike ${`%${filters.q}%`} or ${cheques.partyName} ilike ${`%${filters.q}%`} or ${cheques.bank} ilike ${`%${filters.q}%`})`
      : undefined,
  );
}

function viewSelect(database: DbOrTx) {
  return database
    .select({
      cheque: cheques,
      branch: { id: branches.id, code: branches.code, name: branches.name },
      cashAccount: { id: cashAccounts.id, name: cashAccounts.name },
      supplierPaymentId: supplierPayments.id,
    })
    .from(cheques)
    .leftJoin(branches, eq(branches.id, cheques.branchId))
    .leftJoin(cashAccounts, eq(cashAccounts.id, cheques.cashAccountId))
    .leftJoin(supplierPayments, eq(supplierPayments.chequeId, cheques.id));
}

export type ChequeView = Awaited<ReturnType<typeof chequeView>>;

export async function chequeView(database: DbOrTx, id: string) {
  const [row] = await viewSelect(database).where(eq(cheques.id, id));
  return row;
}

const SORT = {
  dueDate: cheques.dueDate,
  issueDate: cheques.issueDate,
  createdAt: cheques.createdAt,
  amountPaisa: cheques.amountPaisa,
} as const;

export async function listCheques(
  database: DbOrTx,
  filters: ChequeFilters,
  page: { limit: number; offset: number; sort: SortSpec<keyof typeof SORT> },
) {
  const where = whereOf(filters);
  const descending = page.sort.direction === "desc";
  const column = SORT[page.sort.field];
  const rows = await viewSelect(database)
    .where(where)
    .orderBy(descending ? desc(column) : asc(column), asc(cheques.id))
    .limit(page.limit)
    .offset(page.offset);
  const [count] = await database
    .select({ total: sql<number>`count(*)::int` })
    .from(cheques)
    .where(where);
  return { rows, total: count?.total ?? 0 };
}

/** Issued cheques still pending, due in the range (PAY-02 calendar). */
export function pendingIssuedDue(
  database: DbOrTx,
  filters: { branchIds: readonly string[] | "all"; from: string; to: string },
) {
  return viewSelect(database)
    .where(
      and(
        whereOf({
          branchIds: filters.branchIds,
          direction: "issued",
          status: "pending",
          dueFrom: filters.from,
          dueTo: filters.to,
        }),
      ),
    )
    .orderBy(asc(cheques.dueDate), asc(cheques.id));
}
