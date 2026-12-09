/** Queries of the B2B module (B2B-01…08, task 7.11, D-173). Repositories never decide. */
import { and, asc, desc, eq, inArray, ne, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  beatCustomers,
  beats,
  beatVisits,
  branches,
  businessAddresses,
  businessBuyers,
  businessCustomers,
  challanItems,
  challans,
  creditAccounts,
  creditInvoices,
  customerPayments,
  customers,
  priceListItems,
  priceLists,
  quoteItems,
  quotes,
  roles,
  sales,
  salesOrderItems,
  salesOrders,
  users,
  products,
  variants,
} from "../../db/schema";
import { withPhone } from "../customers/sealed";

export type BusinessCustomerRow = typeof businessCustomers.$inferSelect;
export type BusinessAddressRow = typeof businessAddresses.$inferSelect;
export type BusinessBuyerRow = typeof businessBuyers.$inferSelect;
export type PriceListRow = typeof priceLists.$inferSelect;
export type QuoteRow = typeof quotes.$inferSelect;
export type QuoteItemRow = typeof quoteItems.$inferSelect;
export type SalesOrderRow = typeof salesOrders.$inferSelect;
export type SalesOrderItemRow = typeof salesOrderItems.$inferSelect;
export type ChallanRow = typeof challans.$inferSelect;
export type BeatRow = typeof beats.$inferSelect;
export type VisitRow = typeof beatVisits.$inferSelect;

interface Window {
  readonly limit: number;
  readonly offset: number;
}

// Business customers -----------------------------------------------------------------------------

export async function findBusiness(database: DbOrTx, customerId: string) {
  const [row] = await database
    .select()
    .from(businessCustomers)
    .where(eq(businessCustomers.customerId, customerId));
  return row;
}

export async function lockBusiness(tx: Tx, customerId: string) {
  const [row] = await tx
    .select()
    .from(businessCustomers)
    .where(eq(businessCustomers.customerId, customerId))
    .for("update");
  return row;
}

export async function insertBusiness(tx: Tx, row: typeof businessCustomers.$inferInsert) {
  await tx.insert(businessCustomers).values(row);
}

export async function updateBusiness(
  tx: Tx,
  customerId: string,
  values: Partial<typeof businessCustomers.$inferInsert>,
) {
  await tx
    .update(businessCustomers)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(businessCustomers.customerId, customerId));
}

export async function listBusinesses(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: Window,
) {
  const [rows, [count]] = await Promise.all([
    database
      .select({ id: businessCustomers.customerId })
      .from(businessCustomers)
      .innerJoin(customers, eq(customers.id, businessCustomers.customerId))
      .where(where)
      .orderBy(...orderBy, asc(businessCustomers.customerId))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(businessCustomers)
      .innerJoin(customers, eq(customers.id, businessCustomers.customerId))
      .where(where),
  ]);
  return { ids: rows.map((row) => row.id), total: count?.total ?? 0 };
}

export async function customerRefs(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return [];
  const rows = await database
    .select({
      id: customers.id,
      code: customers.code,
      name: customers.name,
      phoneEnc: customers.phoneEnc,
      isActive: customers.isActive,
      legalName: businessCustomers.legalName,
    })
    .from(customers)
    .leftJoin(businessCustomers, eq(businessCustomers.customerId, customers.id))
    .where(inArray(customers.id, [...new Set(ids)]));
  return rows.map(withPhone);
}

export function userRefs(database: DbOrTx, ids: readonly (string | null)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0) return Promise.resolve([]);
  return database
    .select({
      id: users.id,
      name: users.name,
      type: users.type,
      isActive: users.isActive,
      lastLoginAt: users.lastLoginAt,
    })
    .from(users)
    .where(inArray(users.id, wanted));
}

export async function creditOf(database: DbOrTx, customerId: string) {
  const [row] = await database
    .select({
      status: creditAccounts.status,
      limitPaisa: creditAccounts.limitPaisa,
      balancePaisa: creditAccounts.balancePaisa,
      allowedChannels: creditAccounts.allowedChannels,
      termsDays: creditAccounts.termsDays,
    })
    .from(creditAccounts)
    .where(eq(creditAccounts.customerId, customerId));
  return row;
}

export function addressesOf(database: DbOrTx, customerId: string, activeOnly = true) {
  return database
    .select()
    .from(businessAddresses)
    .where(
      and(
        eq(businessAddresses.customerId, customerId),
        activeOnly ? eq(businessAddresses.isActive, true) : undefined,
      ),
    )
    .orderBy(desc(businessAddresses.isDefault), asc(businessAddresses.label));
}

export async function findAddress(database: DbOrTx, id: string) {
  const [row] = await database.select().from(businessAddresses).where(eq(businessAddresses.id, id));
  return row;
}

export function addressesByIds(database: DbOrTx, ids: readonly (string | null)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0) return Promise.resolve([]);
  return database.select().from(businessAddresses).where(inArray(businessAddresses.id, wanted));
}

export async function insertAddress(tx: Tx, row: typeof businessAddresses.$inferInsert) {
  await tx.insert(businessAddresses).values(row);
}

export async function updateAddress(
  tx: Tx,
  id: string,
  values: Partial<typeof businessAddresses.$inferInsert>,
) {
  await tx.update(businessAddresses).set(values).where(eq(businessAddresses.id, id));
}

/** Clears the default flag first, so the partial unique index never sees two defaults. */
export async function clearDefaultAddress(tx: Tx, customerId: string) {
  await tx
    .update(businessAddresses)
    .set({ isDefault: false })
    .where(
      and(eq(businessAddresses.customerId, customerId), eq(businessAddresses.isDefault, true)),
    );
}

// Buyers ------------------------------------------------------------------------------------------

export function buyersOf(database: DbOrTx, customerId: string) {
  return database
    .select({
      id: businessBuyers.id,
      customerId: businessBuyers.customerId,
      userId: businessBuyers.userId,
      name: businessBuyers.name,
      phone: businessBuyers.phone,
      email: businessBuyers.email,
      role: businessBuyers.role,
      isActive: businessBuyers.isActive,
      lastLoginAt: users.lastLoginAt,
    })
    .from(businessBuyers)
    .innerJoin(users, eq(users.id, businessBuyers.userId))
    .where(eq(businessBuyers.customerId, customerId))
    .orderBy(desc(businessBuyers.isActive), asc(businessBuyers.name));
}

export async function findBuyer(database: DbOrTx, id: string) {
  const [row] = await database.select().from(businessBuyers).where(eq(businessBuyers.id, id));
  return row;
}

export async function lockBuyer(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(businessBuyers)
    .where(eq(businessBuyers.id, id))
    .for("update");
  return row;
}

/** The active buyer signing in with this phone (D-173: before the retail sign-in). */
export async function activeBuyerByPhone(database: DbOrTx, phone: string) {
  const [row] = await database
    .select({
      buyer: businessBuyers,
      status: businessCustomers.status,
      customerActive: customers.isActive,
    })
    .from(businessBuyers)
    .innerJoin(businessCustomers, eq(businessCustomers.customerId, businessBuyers.customerId))
    .innerJoin(customers, eq(customers.id, businessBuyers.customerId))
    .where(and(eq(businessBuyers.phone, phone), eq(businessBuyers.isActive, true)));
  return row;
}

export async function buyerByUser(database: DbOrTx, userId: string) {
  const [row] = await database
    .select()
    .from(businessBuyers)
    .where(eq(businessBuyers.userId, userId));
  return row;
}

export async function phoneUsedByBuyer(database: DbOrTx, phone: string, exceptId?: string) {
  const [row] = await database
    .select({ id: businessBuyers.id })
    .from(businessBuyers)
    .where(
      and(
        eq(businessBuyers.phone, phone),
        eq(businessBuyers.isActive, true),
        exceptId ? ne(businessBuyers.id, exceptId) : undefined,
      ),
    );
  return row !== undefined;
}

export async function userWithPhone(database: DbOrTx, phone: string) {
  const [row] = await database
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.type, "customer"), eq(users.phone, phone)));
  return row;
}

export async function insertBuyer(tx: Tx, row: typeof businessBuyers.$inferInsert) {
  await tx.insert(businessBuyers).values(row);
}

export async function updateBuyer(
  tx: Tx,
  id: string,
  values: Partial<typeof businessBuyers.$inferInsert>,
) {
  await tx
    .update(businessBuyers)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(businessBuyers.id, id));
}

export async function buyerRoleId(database: DbOrTx): Promise<string | undefined> {
  const [row] = await database
    .select({ id: roles.id })
    .from(roles)
    .where(and(eq(roles.key, "b2b_buyer"), eq(roles.audience, "customer")));
  return row?.id;
}

export async function updateUser(tx: Tx, id: string, values: Partial<typeof users.$inferInsert>) {
  await tx
    .update(users)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(users.id, id));
}

// Price lists -------------------------------------------------------------------------------------

export async function findPriceList(database: DbOrTx, id: string) {
  const [row] = await database.select().from(priceLists).where(eq(priceLists.id, id));
  return row;
}

export async function lockPriceList(tx: Tx, id: string) {
  const [row] = await tx.select().from(priceLists).where(eq(priceLists.id, id)).for("update");
  return row;
}

export async function priceListNameTaken(database: DbOrTx, name: string, exceptId?: string) {
  const [row] = await database
    .select({ id: priceLists.id })
    .from(priceLists)
    .where(
      and(
        sql`lower(${priceLists.name}) = lower(${name})`,
        exceptId ? ne(priceLists.id, exceptId) : undefined,
      ),
    );
  return row !== undefined;
}

export async function insertPriceList(tx: Tx, row: typeof priceLists.$inferInsert) {
  await tx.insert(priceLists).values(row);
}

export async function updatePriceList(
  tx: Tx,
  id: string,
  values: Partial<typeof priceLists.$inferInsert>,
) {
  await tx
    .update(priceLists)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(priceLists.id, id));
}

export async function replacePriceItems(
  tx: Tx,
  priceListId: string,
  items: readonly (typeof priceListItems.$inferInsert)[],
) {
  await tx.delete(priceListItems).where(eq(priceListItems.priceListId, priceListId));
  if (items.length > 0) await tx.insert(priceListItems).values([...items]);
}

export function priceItemsOf(database: DbOrTx, priceListId: string) {
  return database
    .select()
    .from(priceListItems)
    .where(eq(priceListItems.priceListId, priceListId))
    .orderBy(asc(priceListItems.variantId), asc(priceListItems.minQtyMilli));
}

export async function priceListCustomerCount(database: DbOrTx, priceListId: string) {
  const [row] = await database
    .select({ total: sql<number>`count(*)::int` })
    .from(businessCustomers)
    .where(eq(businessCustomers.priceListId, priceListId));
  return row?.total ?? 0;
}

export async function listPriceLists(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: Window,
) {
  const [rows, [count]] = await Promise.all([
    database
      .select({ id: priceLists.id })
      .from(priceLists)
      .where(where)
      .orderBy(...orderBy, asc(priceLists.id))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(priceLists)
      .where(where),
  ]);
  return { ids: rows.map((row) => row.id), total: count?.total ?? 0 };
}

export function existingVariants(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return Promise.resolve([]);
  return database
    .select({ id: variants.id, pricePaisa: variants.pricePaisa, saleType: products.saleType })
    .from(variants)
    .innerJoin(products, eq(products.id, variants.productId))
    .where(inArray(variants.id, [...new Set(ids)]));
}

// Quotes ------------------------------------------------------------------------------------------

export async function findQuote(database: DbOrTx, id: string) {
  const [row] = await database.select().from(quotes).where(eq(quotes.id, id));
  return row;
}

export async function lockQuote(tx: Tx, id: string) {
  const [row] = await tx.select().from(quotes).where(eq(quotes.id, id)).for("update");
  return row;
}

export async function insertQuote(tx: Tx, row: typeof quotes.$inferInsert) {
  await tx.insert(quotes).values(row);
}

export async function updateQuote(tx: Tx, id: string, values: Partial<typeof quotes.$inferInsert>) {
  await tx
    .update(quotes)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(quotes.id, id));
}

export function quoteItemsOf(database: DbOrTx, quoteId: string) {
  return database
    .select()
    .from(quoteItems)
    .where(eq(quoteItems.quoteId, quoteId))
    .orderBy(asc(quoteItems.lineNo));
}

export async function replaceQuoteItems(
  tx: Tx,
  quoteId: string,
  items: readonly (typeof quoteItems.$inferInsert)[],
) {
  await tx.delete(quoteItems).where(eq(quoteItems.quoteId, quoteId));
  if (items.length > 0) await tx.insert(quoteItems).values([...items]);
}

export async function listQuotes(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: Window,
) {
  const [rows, [count]] = await Promise.all([
    database
      .select({ id: quotes.id })
      .from(quotes)
      .innerJoin(customers, eq(customers.id, quotes.customerId))
      .where(where)
      .orderBy(...orderBy, desc(quotes.id))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(quotes)
      .innerJoin(customers, eq(customers.id, quotes.customerId))
      .where(where),
  ]);
  return { ids: rows.map((row) => row.id), total: count?.total ?? 0 };
}

/** Quotes past their last day that were never taken up (the nightly expiry). */
export async function expireQuotes(tx: Tx, today: string) {
  return tx
    .update(quotes)
    .set({ status: "expired", updatedAt: new Date() })
    .where(
      and(
        inArray(quotes.status, ["draft", "pending_approval", "sent"]),
        sql`${quotes.validUntil} < ${today}`,
      ),
    )
    .returning({ id: quotes.id, branchId: quotes.branchId, number: quotes.number });
}

// Sales orders ------------------------------------------------------------------------------------

export async function findSalesOrder(database: DbOrTx, id: string) {
  const [row] = await database.select().from(salesOrders).where(eq(salesOrders.id, id));
  return row;
}

export async function lockSalesOrder(tx: Tx, id: string) {
  const [row] = await tx.select().from(salesOrders).where(eq(salesOrders.id, id)).for("update");
  return row;
}

export async function salesOrderOfQuote(database: DbOrTx, quoteId: string) {
  const [row] = await database.select().from(salesOrders).where(eq(salesOrders.quoteId, quoteId));
  return row;
}

export async function insertSalesOrder(tx: Tx, row: typeof salesOrders.$inferInsert) {
  await tx.insert(salesOrders).values(row);
}

export async function updateSalesOrder(
  tx: Tx,
  id: string,
  values: Partial<typeof salesOrders.$inferInsert>,
) {
  await tx
    .update(salesOrders)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(salesOrders.id, id));
}

export function salesOrderItemsOf(database: DbOrTx, salesOrderId: string) {
  return database
    .select()
    .from(salesOrderItems)
    .where(eq(salesOrderItems.salesOrderId, salesOrderId))
    .orderBy(asc(salesOrderItems.lineNo));
}

export function lockSalesOrderItems(tx: Tx, salesOrderId: string) {
  return tx
    .select()
    .from(salesOrderItems)
    .where(eq(salesOrderItems.salesOrderId, salesOrderId))
    .orderBy(asc(salesOrderItems.lineNo))
    .for("update");
}

export async function replaceSalesOrderItems(
  tx: Tx,
  salesOrderId: string,
  items: readonly (typeof salesOrderItems.$inferInsert)[],
) {
  await tx.delete(salesOrderItems).where(eq(salesOrderItems.salesOrderId, salesOrderId));
  if (items.length > 0) await tx.insert(salesOrderItems).values([...items]);
}

export async function addDelivered(tx: Tx, itemId: string, qtyMilli: number) {
  await tx
    .update(salesOrderItems)
    .set({ deliveredMilli: sql`${salesOrderItems.deliveredMilli} + ${qtyMilli}` })
    .where(eq(salesOrderItems.id, itemId));
}

export async function listSalesOrders(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: Window,
) {
  const [rows, [count]] = await Promise.all([
    database
      .select({ id: salesOrders.id })
      .from(salesOrders)
      .innerJoin(customers, eq(customers.id, salesOrders.customerId))
      .where(where)
      .orderBy(...orderBy, desc(salesOrders.id))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(salesOrders)
      .innerJoin(customers, eq(customers.id, salesOrders.customerId))
      .where(where),
  ]);
  return { ids: rows.map((row) => row.id), total: count?.total ?? 0 };
}

// Challans ----------------------------------------------------------------------------------------

export async function findChallan(database: DbOrTx, id: string) {
  const [row] = await database.select().from(challans).where(eq(challans.id, id));
  return row;
}

export async function lockChallan(tx: Tx, id: string) {
  const [row] = await tx.select().from(challans).where(eq(challans.id, id)).for("update");
  return row;
}

export async function insertChallan(tx: Tx, row: typeof challans.$inferInsert) {
  await tx.insert(challans).values(row);
}

export async function insertChallanItems(
  tx: Tx,
  rows: readonly (typeof challanItems.$inferInsert)[],
) {
  if (rows.length > 0) await tx.insert(challanItems).values([...rows]);
}

export async function updateChallan(
  tx: Tx,
  id: string,
  values: Partial<typeof challans.$inferInsert>,
) {
  await tx.update(challans).set(values).where(eq(challans.id, id));
}

export function challanItemsOf(database: DbOrTx, challanId: string) {
  return database
    .select()
    .from(challanItems)
    .where(eq(challanItems.challanId, challanId))
    .orderBy(asc(challanItems.id));
}

/** The challans of an order with their invoice. */
export function challansOf(database: DbOrTx, salesOrderId: string) {
  return database
    .select({
      id: challans.id,
      number: challans.number,
      status: challans.status,
      issuedAt: challans.issuedAt,
      invoiceNo: sales.invoiceNo,
      totalPaisa: sales.totalPaisa,
    })
    .from(challans)
    .leftJoin(sales, and(eq(sales.id, challans.saleId), eq(sales.soldAt, challans.saleSoldAt)))
    .where(eq(challans.salesOrderId, salesOrderId))
    .orderBy(asc(challans.issuedAt));
}

export async function saleOf(database: DbOrTx, id: string, soldAt: Date) {
  const [row] = await database
    .select({ id: sales.id, invoiceNo: sales.invoiceNo, totalPaisa: sales.totalPaisa })
    .from(sales)
    .where(and(eq(sales.id, id), eq(sales.soldAt, soldAt)));
  return row;
}

export async function listChallans(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: Window,
) {
  const [rows, [count]] = await Promise.all([
    database
      .select({ id: challans.id })
      .from(challans)
      .innerJoin(customers, eq(customers.id, challans.customerId))
      .innerJoin(salesOrders, eq(salesOrders.id, challans.salesOrderId))
      .where(where)
      .orderBy(...orderBy, desc(challans.id))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(challans)
      .innerJoin(customers, eq(customers.id, challans.customerId))
      .innerJoin(salesOrders, eq(salesOrders.id, challans.salesOrderId))
      .where(where),
  ]);
  return { ids: rows.map((row) => row.id), total: count?.total ?? 0 };
}

// Beats and visits --------------------------------------------------------------------------------

export async function findBeat(database: DbOrTx, id: string) {
  const [row] = await database.select().from(beats).where(eq(beats.id, id));
  return row;
}

export async function lockBeat(tx: Tx, id: string) {
  const [row] = await tx.select().from(beats).where(eq(beats.id, id)).for("update");
  return row;
}

export async function beatNameTaken(
  database: DbOrTx,
  branchId: string,
  name: string,
  exceptId?: string,
) {
  const [row] = await database
    .select({ id: beats.id })
    .from(beats)
    .where(
      and(
        eq(beats.branchId, branchId),
        sql`lower(${beats.name}) = lower(${name})`,
        exceptId ? ne(beats.id, exceptId) : undefined,
      ),
    );
  return row !== undefined;
}

export async function insertBeat(tx: Tx, row: typeof beats.$inferInsert) {
  await tx.insert(beats).values(row);
}

export async function updateBeat(tx: Tx, id: string, values: Partial<typeof beats.$inferInsert>) {
  await tx
    .update(beats)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(beats.id, id));
}

export async function replaceBeatCustomers(tx: Tx, beatId: string, customerIds: readonly string[]) {
  await tx.delete(beatCustomers).where(eq(beatCustomers.beatId, beatId));
  if (customerIds.length > 0) {
    await tx
      .insert(beatCustomers)
      .values(
        customerIds.map((customerId, index) => ({ beatId, customerId, position: index + 1 })),
      );
  }
}

export async function beatStops(database: DbOrTx, beatIds: readonly string[]) {
  if (beatIds.length === 0) return [];
  const rows = await database
    .select({
      beatId: beatCustomers.beatId,
      position: beatCustomers.position,
      id: customers.id,
      code: customers.code,
      name: customers.name,
      phoneEnc: customers.phoneEnc,
      legalName: businessCustomers.legalName,
    })
    .from(beatCustomers)
    .innerJoin(customers, eq(customers.id, beatCustomers.customerId))
    .leftJoin(businessCustomers, eq(businessCustomers.customerId, customers.id))
    .where(inArray(beatCustomers.beatId, [...beatIds]))
    .orderBy(asc(beatCustomers.beatId), asc(beatCustomers.position));
  return rows.map(withPhone);
}

/** The default delivery address of each company (where the rep goes). */
export function defaultAddresses(database: DbOrTx, customerIds: readonly string[]) {
  if (customerIds.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(businessAddresses)
    .where(
      and(
        inArray(businessAddresses.customerId, [...new Set(customerIds)]),
        eq(businessAddresses.isActive, true),
        eq(businessAddresses.isDefault, true),
      ),
    );
}

export async function listBeats(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: Window,
) {
  const [rows, [count]] = await Promise.all([
    database
      .select({ id: beats.id })
      .from(beats)
      .where(where)
      .orderBy(...orderBy, asc(beats.id))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(beats)
      .where(where),
  ]);
  return { ids: rows.map((row) => row.id), total: count?.total ?? 0 };
}

export function beatsOfRep(database: DbOrTx, salesRepId: string) {
  return database
    .select()
    .from(beats)
    .where(and(eq(beats.salesRepId, salesRepId), eq(beats.isActive, true)))
    .orderBy(asc(beats.name));
}

export async function findVisit(database: DbOrTx, id: string) {
  const [row] = await database.select().from(beatVisits).where(eq(beatVisits.id, id));
  return row;
}

export async function insertVisit(tx: Tx, row: typeof beatVisits.$inferInsert) {
  await tx.insert(beatVisits).values(row);
}

export async function listVisits(
  database: DbOrTx,
  where: SQL | undefined,
  orderBy: SQL[],
  window: Window,
) {
  const [rows, [count]] = await Promise.all([
    database
      .select()
      .from(beatVisits)
      .where(where)
      .orderBy(...orderBy, desc(beatVisits.id))
      .limit(window.limit)
      .offset(window.offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(beatVisits)
      .where(where),
  ]);
  return { rows, total: count?.total ?? 0 };
}

/** The last visit of each customer (any rep). */
export function lastVisits(database: DbOrTx, customerIds: readonly string[]) {
  if (customerIds.length === 0) return Promise.resolve([]);
  return database
    .selectDistinctOn([beatVisits.customerId], {
      customerId: beatVisits.customerId,
      visitedAt: beatVisits.visitedAt,
      outcome: beatVisits.outcome,
      businessDate: beatVisits.businessDate,
    })
    .from(beatVisits)
    .where(inArray(beatVisits.customerId, [...new Set(customerIds)]))
    .orderBy(beatVisits.customerId, desc(beatVisits.visitedAt));
}

export function ordersByIds(database: DbOrTx, ids: readonly (string | null)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0) return Promise.resolve([]);
  return database
    .select({
      id: salesOrders.id,
      number: salesOrders.number,
      totalPaisa: salesOrders.totalPaisa,
      customerId: salesOrders.customerId,
    })
    .from(salesOrders)
    .where(inArray(salesOrders.id, wanted));
}

export function paymentsByIds(database: DbOrTx, ids: readonly (string | null)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0) return Promise.resolve([]);
  return database
    .select({
      id: customerPayments.id,
      number: customerPayments.number,
      amountPaisa: customerPayments.amountPaisa,
      customerId: customerPayments.customerId,
    })
    .from(customerPayments)
    .where(inArray(customerPayments.id, wanted));
}

export function branchRow(database: DbOrTx, id: string) {
  return database
    .select({ id: branches.id, isActive: branches.isActive })
    .from(branches)
    .where(eq(branches.id, id));
}

/** Active staff user (a sales rep must be one). */
export async function activeStaff(database: DbOrTx, id: string) {
  const [row] = await database
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, id), eq(users.type, "staff"), eq(users.isActive, true)));
  return row !== undefined;
}

/** What each customer owes on open credit invoices, and how much of it is past due. */
export async function dueOf(database: DbOrTx, customerIds: readonly string[], today: string) {
  if (customerIds.length === 0) return [];
  const open = sql`${creditInvoices.amountPaisa} - ${creditInvoices.paidPaisa} - ${creditInvoices.creditedPaisa}`;
  return database
    .select({
      customerId: creditInvoices.customerId,
      outstandingPaisa: sql<string>`coalesce(sum(${open}), 0)::text`,
      overduePaisa: sql<string>`coalesce(sum(case when ${creditInvoices.dueDate} < ${today} then ${open} else 0 end), 0)::text`,
    })
    .from(creditInvoices)
    .where(
      and(
        inArray(creditInvoices.customerId, [...new Set(customerIds)]),
        eq(creditInvoices.status, "open"),
      ),
    )
    .groupBy(creditInvoices.customerId);
}

export function visitsOn(database: DbOrTx, salesRepId: string, businessDate: string) {
  return database
    .select({ customerId: beatVisits.customerId })
    .from(beatVisits)
    .where(and(eq(beatVisits.salesRepId, salesRepId), eq(beatVisits.businessDate, businessDate)));
}

export async function activeCustomers(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return [];
  return database
    .select({ id: customers.id })
    .from(customers)
    .where(and(inArray(customers.id, [...new Set(ids)]), eq(customers.isActive, true)));
}
