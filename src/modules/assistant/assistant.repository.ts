/** The staff assistant (AIA-01, 02; D-226): queries only. */
import type { AnalyticsQuery } from "@supershop/shared";
import { and, asc, eq, gte, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  assistantConversations,
  assistantMessages,
  branches,
  brands,
  categories,
  products,
  regions,
  users,
  variants,
} from "../../db/schema";
import { newId } from "../../lib/ids";
import { likePattern } from "../../lib/pagination";

export type ConversationRow = typeof assistantConversations.$inferSelect;
export type MessageRow = typeof assistantMessages.$inferSelect;
export type NewMessageRow = typeof assistantMessages.$inferInsert;

// Lookups for the tools ------------------------------------------------------------------------

export async function branchNames(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await database
    .select({ id: branches.id, name: branches.name })
    .from(branches)
    .where(sql`${branches.id} = any(${sql.param([...new Set(ids)])}::uuid[])`);
  return new Map(rows.map((row) => [row.id, row.name]));
}

function inScope(column: SQL | typeof branches.id, branchIds: ReadonlySet<string> | "all") {
  return branchIds === "all"
    ? undefined
    : sql`${column} = any(${sql.param([...branchIds])}::uuid[])`;
}

/** Active branches, regions, categories or brands whose name contains the text. */
export async function findFilterValues(
  database: DbOrTx,
  options: {
    readonly kind: "branch" | "region" | "category" | "brand";
    readonly text: string;
    readonly branchIds: ReadonlySet<string> | "all";
    readonly limit: number;
  },
): Promise<{ id: string; name: string }[]> {
  const pattern = likePattern(options.text);
  const queries = {
    branch: () =>
      database
        .select({ id: branches.id, name: branches.name })
        .from(branches)
        .where(
          and(
            eq(branches.isActive, true),
            sql`(${branches.name} ilike ${pattern} or ${branches.code} ilike ${pattern})`,
            inScope(branches.id, options.branchIds),
          ),
        )
        .orderBy(asc(branches.name), asc(branches.id))
        .limit(options.limit),
    region: () =>
      database
        .select({ id: regions.id, name: regions.name })
        .from(regions)
        .where(and(eq(regions.isActive, true), sql`${regions.name} ilike ${pattern}`))
        .orderBy(asc(regions.name), asc(regions.id))
        .limit(options.limit),
    category: () =>
      database
        .select({ id: categories.id, name: categories.name })
        .from(categories)
        .where(and(eq(categories.isActive, true), sql`${categories.name} ilike ${pattern}`))
        .orderBy(asc(categories.name), asc(categories.id))
        .limit(options.limit),
    brand: () =>
      database
        .select({ id: brands.id, name: brands.name })
        .from(brands)
        .where(and(eq(brands.isActive, true), sql`${brands.name} ilike ${pattern}`))
        .orderBy(asc(brands.name), asc(brands.id))
        .limit(options.limit),
  };
  return queries[options.kind]();
}

async function namesOf(
  database: DbOrTx,
  table: typeof branches | typeof regions | typeof categories | typeof brands,
  ids: readonly string[] | undefined,
): Promise<string[]> {
  if (!ids || ids.length === 0) return [];
  const rows = await database
    .select({ name: table.name })
    .from(table)
    .where(sql`${table.id} = any(${sql.param([...ids])}::uuid[])`)
    .orderBy(asc(table.name));
  return rows.map((row) => row.name);
}

async function variantNames(
  database: DbOrTx,
  ids: readonly string[] | undefined,
): Promise<string[]> {
  if (!ids || ids.length === 0) return [];
  const rows = await database
    .select({
      name: sql<string>`${products.name} || case when ${variants.name} = 'Standard' then '' else ' — ' || ${variants.name} end`,
    })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .where(sql`${variants.id} = any(${sql.param([...ids])}::uuid[])`)
    .orderBy(asc(products.name));
  return rows.map((row) => row.name);
}

/** A report's filters in words: "branches: Sylhet, Zindabazar". */
export async function filterNames(
  database: DbOrTx,
  filters: AnalyticsQuery["filters"],
): Promise<string[]> {
  const [branchList, regionList, categoryList, brandList, productList] = await Promise.all([
    namesOf(database, branches, filters.branchIds),
    namesOf(database, regions, filters.regionIds),
    namesOf(database, categories, filters.categoryIds),
    namesOf(database, brands, filters.brandIds),
    variantNames(database, filters.variantIds),
  ]);
  const parts: [string, string[]][] = [
    ["branches", branchList],
    ["regions", regionList],
    ["categories", categoryList],
    ["brands", brandList],
    ["products", productList],
  ];
  return parts
    .filter(([, names]) => names.length > 0)
    .map(([label, names]) => `${label}: ${names.join(", ")}`);
}

/** An id for a report source (it is not a stored row). */
export function queryId(): string {
  return newId();
}

// Conversations ----------------------------------------------------------------------------------

export async function findConversation(
  database: DbOrTx,
  id: string,
): Promise<ConversationRow | null> {
  const [row] = await database
    .select()
    .from(assistantConversations)
    .where(eq(assistantConversations.id, id));
  return row ?? null;
}

export async function lockConversation(tx: Tx, id: string): Promise<ConversationRow | null> {
  const [row] = await tx
    .select()
    .from(assistantConversations)
    .where(eq(assistantConversations.id, id))
    .for("update");
  return row ?? null;
}

export async function insertConversation(
  tx: Tx,
  row: typeof assistantConversations.$inferInsert,
): Promise<void> {
  await tx.insert(assistantConversations).values(row);
}

export async function touchConversation(tx: Tx, id: string, questions: number): Promise<void> {
  await tx
    .update(assistantConversations)
    .set({ questions, updatedAt: new Date() })
    .where(eq(assistantConversations.id, id));
}

export function titleMatches(text: string): SQL {
  return sql`${assistantConversations.title} ilike ${likePattern(text)}`;
}

/** Staff with at least one conversation, by name (the reviewer's picker). */
export async function listAskers(
  database: DbOrTx,
  q: string | undefined,
  direction: "asc" | "desc",
  window: { readonly limit: number; readonly offset: number },
): Promise<{ rows: { id: string; name: string }[]; total: number }> {
  const asked = sql`exists (select 1 from ${assistantConversations} c where c.user_id = ${users.id})`;
  const where = and(asked, q ? sql`${users.name} ilike ${likePattern(q)}` : undefined);
  const [rows, [count]] = await Promise.all([
    database
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(where)
      .orderBy(direction === "asc" ? asc(users.name) : sql`${users.name} desc`, asc(users.id))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(users)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

export async function listConversations(
  database: DbOrTx,
  where: SQL | undefined,
  order: SQL[],
  window: { readonly limit: number; readonly offset: number },
): Promise<{ rows: ConversationRow[]; total: number }> {
  const [rows, [count]] = await Promise.all([
    database
      .select()
      .from(assistantConversations)
      .where(where)
      .orderBy(...order)
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(assistantConversations)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

// Messages ---------------------------------------------------------------------------------------

export async function messagesOf(database: DbOrTx, conversationId: string): Promise<MessageRow[]> {
  return database
    .select()
    .from(assistantMessages)
    .where(eq(assistantMessages.conversationId, conversationId))
    .orderBy(asc(assistantMessages.seq));
}

export async function insertMessages(tx: Tx, rows: readonly NewMessageRow[]): Promise<void> {
  await tx.insert(assistantMessages).values([...rows]);
}

/** Questions the user asked since the instant (the business day's start). */
export async function questionsSince(
  database: DbOrTx,
  userId: string,
  since: Date,
): Promise<number> {
  const [row] = await database
    .select({ count: sql<number>`count(*)::int` })
    .from(assistantMessages)
    .where(
      and(
        eq(assistantMessages.userId, userId),
        eq(assistantMessages.role, "user"),
        gte(assistantMessages.createdAt, since),
      ),
    );
  return row?.count ?? 0;
}
