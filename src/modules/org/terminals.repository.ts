import { and, ne, asc, desc, eq, ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { branches, terminals } from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";

export type TerminalRow = typeof terminals.$inferSelect;

const columns = { terminal: terminals, branchCode: branches.code, branchName: branches.name };

export async function findTerminal(database: DbOrTx, id: string) {
  const [row] = await database
    .select(columns)
    .from(terminals)
    .innerJoin(branches, eq(branches.id, terminals.branchId))
    // The online-orders counter (D-122) is the API's own: never shown or edited as a counter.
    .where(and(eq(terminals.id, id), ne(terminals.type, "online")));
  return row;
}

export async function isCodeTaken(
  database: DbOrTx,
  branchId: string,
  code: string,
): Promise<boolean> {
  const [row] = await database
    .select({ id: terminals.id })
    .from(terminals)
    .where(and(eq(terminals.branchId, branchId), eq(terminals.code, code)));
  return row !== undefined;
}

export async function insertTerminal(
  tx: Tx,
  row: typeof terminals.$inferInsert,
): Promise<TerminalRow> {
  const [terminal] = await tx.insert(terminals).values(row).returning();
  if (!terminal) throw new Error("terminal insert returned nothing");
  return terminal;
}

export async function updateTerminal(
  tx: Tx,
  id: string,
  values: Partial<typeof terminals.$inferInsert>,
): Promise<TerminalRow> {
  const [terminal] = await tx.update(terminals).set(values).where(eq(terminals.id, id)).returning();
  if (!terminal) throw new Error("terminal update returned nothing");
  return terminal;
}

export async function listTerminals(
  database: DbOrTx,
  filters: {
    status: "active" | "inactive" | "all";
    q?: string | undefined;
    branchId?: string | undefined;
    type?: "web" | "desktop" | undefined;
    scope: ReadonlySet<string> | "all";
  },
  page: {
    page: number;
    pageSize: number;
    sort: { field: "code" | "name" | "lastSeenAt"; direction: "asc" | "desc" };
  },
) {
  if (filters.scope !== "all" && filters.scope.size === 0) return { rows: [], total: 0 };
  const conditions: (SQL | undefined)[] = [ne(terminals.type, "online")];
  if (filters.status !== "all")
    conditions.push(eq(terminals.isActive, filters.status === "active"));
  if (filters.branchId) conditions.push(eq(terminals.branchId, filters.branchId));
  if (filters.type) conditions.push(eq(terminals.type, filters.type));
  if (filters.q)
    conditions.push(
      or(
        ilike(terminals.name, likePattern(filters.q)),
        ilike(terminals.code, likePattern(filters.q)),
      ),
    );
  if (filters.scope !== "all") conditions.push(inArray(terminals.branchId, [...filters.scope]));
  const where = and(...conditions);
  const column = { code: terminals.code, name: terminals.name, lastSeenAt: terminals.lastSeenAt }[
    page.sort.field
  ];
  const order =
    page.sort.direction === "asc" ? sql`${column} asc nulls last` : sql`${column} desc nulls last`;
  const { limit, offset } = pageWindow(page);
  const [rows, total] = await Promise.all([
    database
      .select(columns)
      .from(terminals)
      .innerJoin(branches, eq(branches.id, terminals.branchId))
      .where(where)
      .orderBy(
        asc(branches.code),
        order,
        page.sort.direction === "asc" ? asc(terminals.id) : desc(terminals.id),
      )
      .limit(limit)
      .offset(offset),
    database.$count(terminals, where),
  ]);
  return { rows, total };
}

/** A counter's type; the online-orders counter is never listed (the queries leave it out). */
export function counterType(type: "web" | "desktop" | "online"): "web" | "desktop" {
  if (type === "online") throw new Error("the online-orders counter is not a POS counter");
  return type;
}
