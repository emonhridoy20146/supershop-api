import { and, asc, desc, eq, gte, inArray, ne, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  branches,
  creditAccounts,
  customerAddresses,
  customerCodeSeq,
  customerGroups,
  customerPoints,
  customerTiers,
  customers,
  saleItems,
  sales,
  tiers,
} from "../../db/schema";
import { likePattern, pageWindow } from "../../lib/pagination";
import {
  openAddress,
  openCustomer,
  openPhone,
  phoneIs,
  phoneSearchOf,
  sealAddress,
  sealCustomer,
  type CustomerAddressInsert,
  type CustomerAddressRow,
  type CustomerInsert,
  type CustomerRow,
} from "./sealed";

export type CustomerGroupRow = typeof customerGroups.$inferSelect;
export type { CustomerAddressRow, CustomerRow } from "./sealed";

// ---------------------------------------------------------------------------------------------
// Groups

export async function findGroup(
  database: DbOrTx,
  id: string,
): Promise<CustomerGroupRow | undefined> {
  const [row] = await database.select().from(customerGroups).where(eq(customerGroups.id, id));
  return row;
}

export async function lockGroup(tx: Tx, id: string): Promise<CustomerGroupRow | undefined> {
  const [row] = await tx
    .select()
    .from(customerGroups)
    .where(eq(customerGroups.id, id))
    .for("update");
  return row;
}

/** Reads the group and keeps it from being deactivated until the transaction ends. */
export async function shareGroup(tx: Tx, id: string): Promise<CustomerGroupRow | undefined> {
  const [row] = await tx
    .select()
    .from(customerGroups)
    .where(eq(customerGroups.id, id))
    .for("share");
  return row;
}

export async function groupNameTaken(database: DbOrTx, name: string, exceptId?: string) {
  const [row] = await database
    .select({ id: customerGroups.id })
    .from(customerGroups)
    .where(
      and(
        sql`lower(${customerGroups.name}) = lower(${name})`,
        exceptId ? ne(customerGroups.id, exceptId) : undefined,
      ),
    );
  return row !== undefined;
}

export async function insertGroup(tx: Tx, row: typeof customerGroups.$inferInsert) {
  const [group] = await tx.insert(customerGroups).values(row).returning();
  if (!group) throw new Error("customer group insert returned nothing");
  return group;
}

export async function updateGroup(
  tx: Tx,
  id: string,
  values: Partial<typeof customerGroups.$inferInsert>,
): Promise<CustomerGroupRow> {
  const [group] = await tx
    .update(customerGroups)
    .set(values)
    .where(eq(customerGroups.id, id))
    .returning();
  if (!group) throw new Error("customer group update returned nothing");
  return group;
}

export async function customerCounts(
  database: DbOrTx,
  groupIds: readonly string[],
): Promise<Map<string, number>> {
  if (groupIds.length === 0) return new Map();
  const rows = await database
    .select({ groupId: customers.groupId, count: sql<number>`count(*)::int` })
    .from(customers)
    .where(and(inArray(customers.groupId, [...groupIds]), eq(customers.isActive, true)))
    .groupBy(customers.groupId);
  return new Map(rows.flatMap((row) => (row.groupId ? [[row.groupId, row.count] as const] : [])));
}

export async function listGroups(
  database: DbOrTx,
  filters: { readonly status: "active" | "inactive" | "all"; readonly q?: string | undefined },
  page: {
    readonly page: number;
    readonly pageSize: number;
    readonly sort: { readonly field: "name" | "createdAt"; readonly direction: "asc" | "desc" };
  },
) {
  const where = and(
    filters.status === "all" ? undefined : eq(customerGroups.isActive, filters.status === "active"),
    filters.q ? sql`${customerGroups.name} ilike ${likePattern(filters.q)}` : undefined,
  );
  const column = page.sort.field === "name" ? customerGroups.name : customerGroups.createdAt;
  const { limit, offset } = pageWindow(page);
  const [rows, [count]] = await Promise.all([
    database
      .select()
      .from(customerGroups)
      .where(where)
      .orderBy(page.sort.direction === "asc" ? asc(column) : desc(column), asc(customerGroups.id))
      .limit(limit)
      .offset(offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(customerGroups)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

// ---------------------------------------------------------------------------------------------
// Customers

export async function nextCode(tx: Tx): Promise<string> {
  const result = await tx.execute<{ n: string }>(
    sql`select nextval(${customerCodeSeq.seqName}) as n`,
  );
  const n = result.rows[0]?.n;
  if (n === undefined) throw new Error("customer_code_seq returned nothing");
  return `C${n.padStart(6, "0")}`;
}

export async function findCustomer(database: DbOrTx, id: string): Promise<CustomerRow | undefined> {
  const [row] = await database.select().from(customers).where(eq(customers.id, id));
  return row && openCustomer(row);
}

/** Customers by id, opened (any order). */
export async function findCustomers(
  database: DbOrTx,
  ids: readonly string[],
): Promise<CustomerRow[]> {
  if (ids.length === 0) return [];
  const rows = await database
    .select()
    .from(customers)
    .where(inArray(customers.id, [...ids]));
  return rows.map(openCustomer);
}

export async function lockCustomer(tx: Tx, id: string): Promise<CustomerRow | undefined> {
  const [row] = await tx.select().from(customers).where(eq(customers.id, id)).for("update");
  return row && openCustomer(row);
}

/** CUS-12 (D-244): found by the number's blind index, never by the number itself. */
export async function findByPhone(database: DbOrTx, phone: string, exceptId?: string) {
  const [row] = await database
    .select()
    .from(customers)
    .where(
      and(
        phoneIs(sql`${customers.phoneHash}`, phone),
        exceptId ? ne(customers.id, exceptId) : undefined,
      ),
    );
  return row && openCustomer(row);
}

export async function findByCode(database: DbOrTx, code: string) {
  const [row] = await database.select().from(customers).where(eq(customers.code, code));
  return row && openCustomer(row);
}

export async function insertCustomer(tx: Tx, row: CustomerInsert): Promise<CustomerRow> {
  const [customer] = await tx.insert(customers).values(sealCustomer(row)).returning();
  if (!customer) throw new Error("customer insert returned nothing");
  await tx
    .insert(customerPoints)
    .values({ customerId: customer.id, balance: 0 })
    .onConflictDoNothing();
  return openCustomer(customer);
}

export async function updateCustomer(
  tx: Tx,
  id: string,
  values: Partial<CustomerInsert>,
): Promise<CustomerRow> {
  const [customer] = await tx
    .update(customers)
    .set(sealCustomer(values))
    .where(eq(customers.id, id))
    .returning();
  if (!customer) throw new Error("customer update returned nothing");
  return openCustomer(customer);
}

/** The opened mobile numbers of customers by id (customers without one are left out). */
export async function phonesOf(
  database: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await database
    .select({ id: customers.id, phoneEnc: customers.phoneEnc })
    .from(customers)
    .where(inArray(customers.id, [...ids]));
  return new Map(
    rows.flatMap((row) => {
      const phone = openPhone(row.phoneEnc);
      return phone === null ? [] : [[row.id, phone] as const];
    }),
  );
}

/**
 * CUS-12 (D-244): the condition a free-text search puts on mobile numbers, or null when the text
 * is not a number. A whole number matches its blind index; four or more digits match the index
 * of the last four, then only the customers whose opened number ends with every digit typed.
 * `columns` names the hash and id columns when the query aliases `customers`.
 */
export async function phoneCondition(
  database: DbOrTx,
  text: string,
  columns: { readonly hash: SQL; readonly id: SQL } = {
    hash: sql`${customers.phoneHash}`,
    id: sql`${customers.id}`,
  },
): Promise<SQL | null> {
  const search = phoneSearchOf(text);
  if (search === null) return null;
  if (search.kind === "whole") return sql`${columns.hash} = ${search.hash}`;
  const candidates = await database
    .select({ id: customers.id, phoneEnc: customers.phoneEnc })
    .from(customers)
    .where(eq(customers.phoneTail, search.tail));
  const ids = candidates
    .filter((row) => (openPhone(row.phoneEnc) ?? "").endsWith(search.digits))
    .map((row) => row.id);
  return ids.length === 0
    ? sql`false`
    : sql`${columns.id} in (${sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})`;
}

/** What a customer card shows besides the row: group, home branch, points and credit. */
export function customerFacts(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return Promise.resolve([]);
  return database
    .select({
      id: customers.id,
      groupName: customerGroups.name,
      groupDiscountBp: customerGroups.discountBp,
      branchCode: branches.code,
      branchName: branches.name,
      pointsBalance: customerPoints.balance,
      creditStatus: creditAccounts.status,
      creditLimitPaisa: creditAccounts.limitPaisa,
      creditBalancePaisa: creditAccounts.balancePaisa,
      creditOverdueSince: creditAccounts.overdueSince,
      tierId: customerTiers.tierId,
      tierName: tiers.name,
      tierActive: tiers.isActive,
      tierValidUntil: customerTiers.validUntil,
    })
    .from(customers)
    .leftJoin(customerGroups, eq(customerGroups.id, customers.groupId))
    .leftJoin(branches, eq(branches.id, customers.homeBranchId))
    .leftJoin(customerPoints, eq(customerPoints.customerId, customers.id))
    .leftJoin(creditAccounts, eq(creditAccounts.customerId, customers.id))
    .leftJoin(customerTiers, eq(customerTiers.customerId, customers.id))
    .leftJoin(tiers, eq(tiers.id, customerTiers.tierId))
    .where(inArray(customers.id, [...ids]));
}

export async function addressesOf(
  database: DbOrTx,
  customerIds: readonly string[],
): Promise<CustomerAddressRow[]> {
  if (customerIds.length === 0) return [];
  const rows = await database
    .select()
    .from(customerAddresses)
    .where(inArray(customerAddresses.customerId, [...customerIds]))
    .orderBy(desc(customerAddresses.isDefault), asc(customerAddresses.createdAt));
  return rows.map(openAddress);
}

export async function listCustomers(
  database: DbOrTx,
  filters: {
    readonly status: "active" | "inactive" | "all";
    readonly q?: string | undefined;
    readonly groupId?: string | undefined;
    readonly homeBranchId?: string | undefined;
  },
  page: {
    readonly page: number;
    readonly pageSize: number;
    readonly sort: {
      readonly field: "name" | "code" | "createdAt";
      readonly direction: "asc" | "desc";
    };
  },
) {
  let search: SQL | undefined;
  if (filters.q) {
    const pattern = likePattern(filters.q);
    const byPhone = await phoneCondition(database, filters.q);
    search = sql`(${customers.name} ilike ${pattern} or ${customers.code} ilike ${pattern}${
      byPhone ? sql` or ${byPhone}` : sql``
    })`;
  }
  const where = and(
    filters.status === "all" ? undefined : eq(customers.isActive, filters.status === "active"),
    filters.groupId ? eq(customers.groupId, filters.groupId) : undefined,
    filters.homeBranchId ? eq(customers.homeBranchId, filters.homeBranchId) : undefined,
    search,
  );
  const column = { name: customers.name, code: customers.code, createdAt: customers.createdAt }[
    page.sort.field
  ];
  const { limit, offset } = pageWindow(page);
  const [rows, [count]] = await Promise.all([
    database
      .select()
      .from(customers)
      .where(where)
      .orderBy(page.sort.direction === "asc" ? asc(column) : desc(column), asc(customers.id))
      .limit(limit)
      .offset(offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(customers)
      .where(where),
  ]);
  return { rows: rows.map(openCustomer), total: count?.total ?? 0 };
}

// ---------------------------------------------------------------------------------------------
// Addresses

export async function findAddress(database: DbOrTx, customerId: string, id: string) {
  const [row] = await database
    .select()
    .from(customerAddresses)
    .where(and(eq(customerAddresses.id, id), eq(customerAddresses.customerId, customerId)));
  return row && openAddress(row);
}

export async function addressCount(database: DbOrTx, customerId: string): Promise<number> {
  const [row] = await database
    .select({ count: sql<number>`count(*)::int` })
    .from(customerAddresses)
    .where(eq(customerAddresses.customerId, customerId));
  return row?.count ?? 0;
}

export async function clearDefaultAddress(tx: Tx, customerId: string, exceptId?: string) {
  await tx
    .update(customerAddresses)
    .set({ isDefault: false, updatedAt: new Date() })
    .where(
      and(
        eq(customerAddresses.customerId, customerId),
        eq(customerAddresses.isDefault, true),
        exceptId ? ne(customerAddresses.id, exceptId) : undefined,
      ),
    );
}

export async function insertAddress(
  tx: Tx,
  row: CustomerAddressInsert,
): Promise<CustomerAddressRow> {
  const [address] = await tx.insert(customerAddresses).values(sealAddress(row)).returning();
  if (!address) throw new Error("address insert returned nothing");
  return openAddress(address);
}

export async function updateAddress(
  tx: Tx,
  id: string,
  values: Partial<CustomerAddressInsert>,
): Promise<CustomerAddressRow> {
  const [address] = await tx
    .update(customerAddresses)
    .set(sealAddress(values))
    .where(eq(customerAddresses.id, id))
    .returning();
  if (!address) throw new Error("address update returned nothing");
  return openAddress(address);
}

export async function deleteAddress(tx: Tx, id: string): Promise<void> {
  await tx.delete(customerAddresses).where(eq(customerAddresses.id, id));
}

// ---------------------------------------------------------------------------------------------
// Purchase history (CUS-02)

export async function salesOf(
  database: DbOrTx,
  customerId: string,
  filters: {
    readonly from?: string | undefined;
    readonly to?: string | undefined;
    readonly branchIds: readonly string[] | "all";
    readonly branchId?: string | undefined;
  },
  page: {
    readonly page: number;
    readonly pageSize: number;
    readonly sort: { readonly direction: "asc" | "desc" };
  },
) {
  const where = and(
    eq(sales.customerId, customerId),
    filters.from ? gte(sales.businessDate, filters.from) : undefined,
    filters.to ? sql`${sales.businessDate} <= ${filters.to}` : undefined,
    filters.branchId ? eq(sales.branchId, filters.branchId) : undefined,
    filters.branchIds === "all"
      ? undefined
      : filters.branchIds.length === 0
        ? sql`false`
        : inArray(sales.branchId, [...filters.branchIds]),
  );
  const { limit, offset } = pageWindow(page);
  const [rows, [summary]] = await Promise.all([
    database
      .select({
        sale: sales,
        branchCode: branches.code,
        branchName: branches.name,
        itemCount: sql<number>`(select count(*)::int from ${saleItems} si where si.sale_id = ${sales.id} and si.sold_at = ${sales.soldAt})`,
      })
      .from(sales)
      .innerJoin(branches, eq(branches.id, sales.branchId))
      .where(where)
      .orderBy(
        page.sort.direction === "asc" ? asc(sales.soldAt) : desc(sales.soldAt),
        asc(sales.id),
      )
      .limit(limit)
      .offset(offset),
    database
      .select({
        total: sql<number>`count(*)::int`,
        completed: sql<number>`count(*) filter (where ${sales.status} = 'completed')::int`,
        totalPaisa: sql<string>`coalesce(sum(${sales.totalPaisa}) filter (where ${sales.status} = 'completed'), 0)::text`,
        first: sql<Date | null>`min(${sales.soldAt})`,
        last: sql<Date | null>`max(${sales.soldAt})`,
      })
      .from(sales)
      .where(where),
  ]);
  return { rows, summary };
}

/** docs/08 §3 (D-252): whether the customer's credit account is overdue (CRD-04). */
export async function isOverdue(database: DbOrTx, customerId: string): Promise<boolean> {
  const [row] = await database
    .select({ overdueSince: creditAccounts.overdueSince })
    .from(creditAccounts)
    .where(eq(creditAccounts.customerId, customerId));
  return row?.overdueSince != null;
}

export async function groupName(database: DbOrTx, groupId: string): Promise<string | null> {
  const [row] = await database
    .select({ name: customerGroups.name })
    .from(customerGroups)
    .where(eq(customerGroups.id, groupId));
  return row?.name ?? null;
}
