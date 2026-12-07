/**
 * Quotations → sales orders → delivery challans (B2B-03, 04, 05, 08; task 7.11, D-173).
 *
 * Lines are priced for the company (its price list, tiers, shelf; no retail promotions) and the
 * agreed price is kept on the line. A price below the company's price needs `quote.approve`.
 * Each challan raises its tax invoice in the same transaction: a `sales` row of channel b2b at the
 * agreed prices, paid on the company's credit account and due after its payment terms.
 */
import type {
  challanListQuerySchema,
  convertQuoteBodySchema,
  createChallanBodySchema,
  createQuoteBodySchema,
  createSalesOrderBodySchema,
  deliverChallanBodySchema,
  quoteListQuerySchema,
  salesOrderListQuerySchema,
  updateQuoteBodySchema,
  updateSalesOrderBodySchema,
} from "@supershop/shared";
import {
  BEAT_WEEKDAY_INDEX,
  BEAT_WEEKDAYS,
  BUSINESS_RULES,
  CONFLICT_REASONS,
  addBusinessDays,
  addPaisa,
  businessDateOf,
  formatBdAddress,
  lineAmount,
  milliQty,
  paisa,
  priceCart,
  subtractPaisa,
  type B2bDocLineDto,
  type BeatWeekday,
  type CartPayment,
  type ChallanDto,
  type PosCatalogItemDto,
  type PricingCart,
  type PricingResult,
  type QuoteAction,
  type QuoteDto,
  type QuoteStatus,
  type SalesOrderDto,
  type SalesOrderStatus,
  type StoreAddress,
} from "@supershop/shared";
import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { z } from "zod";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { challans, quotes, salesOrders } from "../../db/schema";
import { AppError, conflictError, forbidden, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { likePattern, pageWindow } from "../../lib/pagination";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import * as creditLedger from "../credit/credit-ledger.service";
import { branchRefs, lineVariants } from "../inventory/scope";
import * as ordersRepository from "../orders/orders.repository";
import { issueNumber } from "../org/number-series.service";
import * as pharmacy from "../pharmacy/pharmacy.service";
import * as snapshot from "../pos/snapshot.service";
import { writeSale } from "../sales/sales.service";
import { deliveryCharge } from "../store/catalog.service";
import * as storeRepository from "../store/store.repository";
import * as repo from "./b2b.repository";
import {
  addressDto,
  addressFor,
  assertTrading,
  requireBusiness,
} from "./business-customers.service";

type DocLine = z.output<typeof createQuoteBodySchema>["lines"][number];
type QuoteBody = z.output<typeof createQuoteBodySchema>;
type QuoteUpdate = z.output<typeof updateQuoteBodySchema>;
type QuoteQuery = z.output<typeof quoteListQuerySchema>;
type ConvertBody = z.output<typeof convertQuoteBodySchema>;
type OrderBody = z.output<typeof createSalesOrderBodySchema>;
type OrderUpdate = z.output<typeof updateSalesOrderBodySchema>;
type OrderQuery = z.output<typeof salesOrderListQuerySchema>;
type ChallanBody = z.output<typeof createChallanBodySchema>;
type DeliverBody = z.output<typeof deliverChallanBodySchema>;
type ChallanQuery = z.output<typeof challanListQuerySchema>;
export type OrderSource = "staff" | "portal" | "field" | "quote";

/** The company a portal buyer orders for (null for staff). */
export async function viewerCompany(
  context: AuthedContext,
  database: DbOrTx,
): Promise<string | null> {
  if (context.actor.type !== "customer") return null;
  return (await storeRepository.customerIdOfUser(database, context.actor.id)) ?? "";
}

/** Who asks: staff (branch scope) or a portal buyer (their company only). */
async function canSee(
  context: AuthedContext,
  database: DbOrTx,
  row: { branchId: string; customerId: string },
): Promise<boolean> {
  if (context.actor.type === "customer") {
    return (await viewerCompany(context, database)) === row.customerId;
  }
  const scope = context.actor.branchIds;
  return scope === "all" || scope.has(row.branchId);
}

// Pricing -----------------------------------------------------------------------------------------

export interface PricedDocLine {
  readonly lineNo: number;
  readonly variantId: string;
  readonly qtyMilli: number;
  readonly listUnitPricePaisa: number;
  readonly unitPricePaisa: number;
  readonly lineTotalPaisa: number;
  readonly vatRateBp: number;
  readonly note: string | null;
}

export interface PricedDoc {
  readonly lines: readonly PricedDocLine[];
  readonly subtotalPaisa: number;
  readonly belowListPaisa: number;
}

/** The company's price of each line today (no retail promotions or coupons). */
export async function companyPrices(
  database: DbOrTx,
  company: repo.BusinessCustomerRow,
  lines: readonly { variantId: string; qtyMilli: number }[],
  today: string,
): Promise<{ result: PricingResult; catalog: PosCatalogItemDto[] }> {
  const { items: catalog, limitPeriods } = await snapshot.pricingItems(database, {
    branchId: company.branchId,
    variantIds: lines.map((line) => line.variantId),
    today,
    withStock: false,
  });
  const known = new Set(catalog.map((item) => item.variantId));
  const unknown = lines.filter((line) => !known.has(line.variantId));
  if (unknown.length > 0) {
    throw ruleError(
      BUSINESS_RULES.B2B_UNKNOWN_PRODUCT,
      "Some products are not sold at the company's branch",
      { variantIds: unknown.map((line) => line.variantId) },
    );
  }
  const customer = await snapshot.pricingCustomer(database, {
    customerId: company.customerId,
    branchId: company.branchId,
    channel: "b2b",
    today,
    limitPeriods,
  });
  if (!customer) {
    throw ruleError(BUSINESS_RULES.BUSINESS_CUSTOMER_INACTIVE, "The customer is deactivated");
  }
  const rules = await snapshot.pricingRules(database, { branchId: company.branchId, userId: null });
  const cart: PricingCart = {
    branchId: company.branchId,
    channel: "b2b",
    at: new Date().toISOString(),
    customerId: company.customerId,
    lines: lines.map((line) => ({ id: line.variantId, ...line })),
    charges: [],
    couponCodes: [],
    payments: [],
  };
  const result = priceCart(cart, { items: catalog, promotions: [], coupons: [], customer }, rules);
  const blocking = result.issues.filter((issue) => issue.severity === "error");
  const [first] = blocking;
  if (first) {
    throw ruleError(first.rule ?? BUSINESS_RULES.B2B_UNKNOWN_PRODUCT, first.message, {
      issues: blocking,
    });
  }
  return { result, catalog };
}

/** Prices document lines: the company's price, the agreed price and what is below it. */
export async function priceDoc(
  database: DbOrTx,
  company: repo.BusinessCustomerRow,
  lines: readonly DocLine[],
  today: string,
): Promise<PricedDoc> {
  const { result, catalog } = await companyPrices(database, company, lines, today);
  const byLine = new Map(result.lines.map((line) => [line.sourceLineId, line]));
  const items = new Map(catalog.map((item) => [item.variantId, item]));
  const priced = lines.map((line, index): PricedDocLine => {
    const engine = byLine.get(line.variantId);
    const item = items.get(line.variantId);
    if (!engine || !item) throw new AppError("INTERNAL", "a priced line is missing");
    const listPrice = engine.unitPricePaisa;
    const agreed = line.unitPricePaisa ?? listPrice;
    const mrp = engine.mrpPaisa ?? item.mrpPaisa;
    if (mrp !== null && agreed > mrp) {
      throw ruleError(BUSINESS_RULES.PRICE_ABOVE_MRP, "The agreed price is above the MRP", {
        variantId: line.variantId,
        mrpPaisa: mrp,
      });
    }
    if (item.governmentMaxPricePaisa != null && agreed > item.governmentMaxPricePaisa) {
      throw ruleError(
        BUSINESS_RULES.PRICE_ABOVE_GOVERNMENT_MAX,
        "The agreed price is above the government's maximum price",
        { variantId: line.variantId, maxPricePaisa: item.governmentMaxPricePaisa },
      );
    }
    return {
      lineNo: index + 1,
      variantId: line.variantId,
      qtyMilli: line.qtyMilli,
      listUnitPricePaisa: listPrice,
      unitPricePaisa: agreed,
      lineTotalPaisa: lineAmount(paisa(agreed), milliQty(line.qtyMilli)),
      vatRateBp: item.vatExempt ? 0 : item.vatRateBp,
      note: line.note ?? null,
    };
  });
  return {
    lines: priced,
    subtotalPaisa: addPaisa(paisa(0), ...priced.map((line) => paisa(line.lineTotalPaisa))),
    belowListPaisa: addPaisa(
      paisa(0),
      ...priced.map((line) =>
        line.unitPricePaisa < line.listUnitPricePaisa
          ? lineAmount(
              subtractPaisa(paisa(line.listUnitPricePaisa), paisa(line.unitPricePaisa)),
              milliQty(line.qtyMilli),
            )
          : paisa(0),
      ),
    ),
  };
}

// DTOs --------------------------------------------------------------------------------------------

async function docLines(
  database: DbOrTx,
  rows: readonly (PricedDocLine & { id: string })[],
): Promise<B2bDocLineDto[]> {
  const variants = await lineVariants(
    database,
    rows.map((row) => row.variantId),
  );
  return rows.map((row) => {
    const variant = variants.get(row.variantId);
    return {
      id: row.id,
      lineNo: row.lineNo,
      variant: {
        id: row.variantId,
        sku: variant?.sku ?? "",
        name: variant?.name ?? "",
        productName: variant?.productName ?? "",
        unitCode: variant?.unitCode ?? "",
      },
      qtyMilli: row.qtyMilli,
      listUnitPricePaisa: row.listUnitPricePaisa,
      unitPricePaisa: row.unitPricePaisa,
      lineTotalPaisa: row.lineTotalPaisa,
      vatRateBp: row.vatRateBp,
      note: row.note,
    };
  });
}

async function refs(
  database: DbOrTx,
  row: { branchId: string; customerId: string; addressId: string | null },
  userIds: readonly (string | null)[],
) {
  const [customer] = await repo.customerRefs(database, [row.customerId]);
  const branch = (await branchRefs(database, [row.branchId])).get(row.branchId);
  const people = new Map((await repo.userRefs(database, userIds)).map((user) => [user.id, user]));
  const [address] = await repo.addressesByIds(database, [row.addressId]);
  return {
    customer: {
      id: row.customerId,
      code: customer?.code ?? "",
      name: customer?.legalName ?? customer?.name ?? "",
    },
    branch: branch ?? { id: row.branchId, code: "", name: "" },
    address: address ? addressDto(address) : null,
    person: (id: string | null) => {
      const user = id ? people.get(id) : undefined;
      return user ? { id: user.id, name: user.name } : null;
    },
  };
}

export async function quoteDto(database: DbOrTx, id: string): Promise<QuoteDto> {
  const row = await repo.findQuote(database, id);
  if (!row) throw notFound("Quote");
  const common = await refs(database, row, [row.approvedBy, row.createdBy]);
  const order = row.salesOrderId
    ? await repo.findSalesOrder(database, row.salesOrderId)
    : undefined;
  return {
    id: row.id,
    number: row.number,
    status: row.status,
    customer: common.customer,
    branch: common.branch,
    address: common.address,
    validUntil: row.validUntil,
    notes: row.notes,
    lines: await docLines(database, await repo.quoteItemsOf(database, id)),
    subtotalPaisa: row.subtotalPaisa,
    belowListPaisa: row.belowListPaisa,
    totalPaisa: row.totalPaisa,
    needsApproval: row.needsApproval,
    approvedBy: common.person(row.approvedBy),
    rejectedReason: row.rejectedReason,
    salesOrder: order ? { id: order.id, number: order.number } : null,
    createdBy: common.person(row.createdBy),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function salesOrderDto(database: DbOrTx, id: string): Promise<SalesOrderDto> {
  const row = await repo.findSalesOrder(database, id);
  if (!row) throw notFound("Sales order");
  const common = await refs(database, row, [row.salesRepId, row.createdBy]);
  const items = await repo.salesOrderItemsOf(database, id);
  const lines = await docLines(database, items);
  const delivered = new Map(items.map((item) => [item.id, item.deliveredMilli]));
  const quote = row.quoteId ? await repo.findQuote(database, row.quoteId) : undefined;
  const challanRows = await repo.challansOf(database, id);
  return {
    id: row.id,
    number: row.number,
    status: row.status,
    source: row.source,
    customer: common.customer,
    branch: common.branch,
    address: common.address,
    requestedDate: row.requestedDate,
    customerRef: row.customerRef,
    notes: row.notes,
    quote: quote ? { id: quote.id, number: quote.number } : null,
    lines: lines.map((line) => {
      const done = delivered.get(line.id) ?? 0;
      return { ...line, deliveredMilli: done, openMilli: line.qtyMilli - done };
    }),
    subtotalPaisa: row.subtotalPaisa,
    totalPaisa: row.totalPaisa,
    deliveredPaisa: addPaisa(
      paisa(0),
      ...items.map((item) => lineAmount(paisa(item.unitPricePaisa), milliQty(item.deliveredMilli))),
    ),
    challans: challanRows.map((challan) => ({
      id: challan.id,
      number: challan.number,
      status: challan.status,
      invoiceNo: challan.invoiceNo,
      totalPaisa: challan.totalPaisa ?? 0,
      issuedAt: challan.issuedAt.toISOString(),
    })),
    salesRep: common.person(row.salesRepId),
    createdBy: common.person(row.createdBy),
    confirmedAt: row.confirmedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function challanDto(database: DbOrTx, id: string): Promise<ChallanDto> {
  const row = await repo.findChallan(database, id);
  if (!row) throw notFound("Challan");
  const common = await refs(database, row, [row.issuedBy]);
  const order = await repo.findSalesOrder(database, row.salesOrderId);
  const company = await requireBusiness(database, row.customerId);
  const items = await repo.challanItemsOf(database, id);
  const variants = await lineVariants(
    database,
    items.map((item) => item.variantId),
  );
  const sale = await repo.saleOf(database, row.saleId, row.saleSoldAt);
  const credit = await creditDue(database, row.saleId);
  return {
    id: row.id,
    number: row.number,
    status: row.status,
    salesOrder: {
      id: row.salesOrderId,
      number: order?.number ?? "",
      customerRef: order?.customerRef ?? null,
    },
    customer: common.customer,
    legalName: company.legalName,
    bin: company.bin,
    branch: common.branch,
    address: common.address,
    lines: items.map((item) => {
      const variant = variants.get(item.variantId);
      return {
        variant: {
          id: item.variantId,
          sku: variant?.sku ?? "",
          name: variant ? `${variant.productName} ${variant.name}`.trim() : "",
        },
        qtyMilli: item.qtyMilli,
        unitPricePaisa: item.unitPricePaisa,
        lineTotalPaisa: item.lineTotalPaisa,
      };
    }),
    sale: sale
      ? { id: sale.id, invoiceNo: sale.invoiceNo, totalPaisa: sale.totalPaisa, dueDate: credit }
      : null,
    deliveryChargePaisa: row.deliveryChargePaisa,
    vehicleNo: row.vehicleNo,
    driverName: row.driverName,
    driverPhone: row.driverPhone,
    notes: row.notes,
    issuedBy: common.person(row.issuedBy),
    issuedAt: row.issuedAt.toISOString(),
    deliveredAt: row.deliveredAt?.toISOString() ?? null,
    receivedBy: row.receivedBy,
    deliveredLocation: row.deliveredLocation ?? null,
  };
}

async function creditDue(database: DbOrTx, saleId: string): Promise<string | null> {
  const result = await database.execute<{ due_date: string }>(
    sql`select due_date::text from credit_invoices where sale_id = ${saleId} limit 1`,
  );
  return result.rows[0]?.due_date ?? null;
}

// Lists -------------------------------------------------------------------------------------------

async function scopeOf(
  context: AuthedContext,
  branchColumn: PgColumn,
  customerColumn: PgColumn,
): Promise<SQL | undefined> {
  if (context.actor.type === "customer") {
    const company = await viewerCompany(context, db);
    return company ? eq(customerColumn, company) : sql`false`;
  }
  const scope = context.actor.branchIds;
  if (scope === "all") return undefined;
  return scope.size === 0 ? sql`false` : inArray(branchColumn, [...scope]);
}

export async function listQuotes(
  context: AuthedContext,
  query: QuoteQuery,
): Promise<{ rows: QuoteDto[]; total: number }> {
  const conditions: (SQL | undefined)[] = [
    await scopeOf(context, quotes.branchId, quotes.customerId),
  ];
  if (context.actor.type === "customer") {
    // The company sees what was sent to it, not the shop's drafts.
    conditions.push(
      inArray(quotes.status, ["sent", "accepted", "rejected", "expired", "converted"]),
    );
  }
  if (query.customerId) conditions.push(eq(quotes.customerId, query.customerId));
  if (query.branchId) conditions.push(eq(quotes.branchId, query.branchId));
  if (query.status) conditions.push(eq(quotes.status, query.status));
  if (query.q) {
    conditions.push(
      sql`(${quotes.number} ilike ${likePattern(query.q)} or exists (select 1 from customers c where c.id = ${quotes.customerId} and c.name ilike ${likePattern(query.q)}))`,
    );
  }
  const column = {
    createdAt: quotes.createdAt,
    validUntil: quotes.validUntil,
    totalPaisa: quotes.totalPaisa,
  }[query.sort.field];
  const { ids, total } = await repo.listQuotes(
    db,
    and(...conditions),
    [query.sort.direction === "asc" ? asc(column) : desc(column)],
    pageWindow(query),
  );
  const rows: QuoteDto[] = [];
  for (const id of ids) rows.push(await quoteDto(db, id));
  return { rows, total };
}

export async function getQuote(context: AuthedContext, id: string): Promise<QuoteDto> {
  const row = await repo.findQuote(db, id);
  if (!row || !(await canSee(context, db, row))) throw notFound("Quote");
  if (
    context.actor.type === "customer" &&
    ["draft", "pending_approval", "cancelled"].includes(row.status)
  ) {
    throw notFound("Quote");
  }
  return quoteDto(db, id);
}

export async function listSalesOrders(
  context: AuthedContext,
  query: OrderQuery,
): Promise<{ rows: SalesOrderDto[]; total: number }> {
  const conditions: (SQL | undefined)[] = [
    await scopeOf(context, salesOrders.branchId, salesOrders.customerId),
  ];
  if (query.customerId) conditions.push(eq(salesOrders.customerId, query.customerId));
  if (query.branchId) conditions.push(eq(salesOrders.branchId, query.branchId));
  if (query.status) conditions.push(eq(salesOrders.status, query.status));
  if (query.salesRepId) conditions.push(eq(salesOrders.salesRepId, query.salesRepId));
  if (query.open !== undefined) {
    const open = inArray(salesOrders.status, ["confirmed", "partially_delivered"]);
    conditions.push(query.open ? open : sql`not ${open}`);
  }
  if (query.q) {
    const pattern = likePattern(query.q);
    conditions.push(
      sql`(${salesOrders.number} ilike ${pattern} or ${salesOrders.customerRef} ilike ${pattern} or exists (select 1 from customers c where c.id = ${salesOrders.customerId} and c.name ilike ${pattern}))`,
    );
  }
  const column = {
    createdAt: salesOrders.createdAt,
    requestedDate: salesOrders.requestedDate,
    totalPaisa: salesOrders.totalPaisa,
  }[query.sort.field];
  const { ids, total } = await repo.listSalesOrders(
    db,
    and(...conditions),
    [query.sort.direction === "asc" ? asc(column) : desc(column)],
    pageWindow(query),
  );
  const rows: SalesOrderDto[] = [];
  for (const id of ids) rows.push(await salesOrderDto(db, id));
  return { rows, total };
}

export async function getSalesOrder(context: AuthedContext, id: string): Promise<SalesOrderDto> {
  const row = await repo.findSalesOrder(db, id);
  if (!row || !(await canSee(context, db, row))) throw notFound("Sales order");
  return salesOrderDto(db, id);
}

export async function listChallans(
  context: AuthedContext,
  query: ChallanQuery,
): Promise<{ rows: ChallanDto[]; total: number }> {
  const conditions: (SQL | undefined)[] = [
    await scopeOf(context, challans.branchId, challans.customerId),
  ];
  if (query.customerId) conditions.push(eq(challans.customerId, query.customerId));
  if (query.branchId) conditions.push(eq(challans.branchId, query.branchId));
  if (query.salesOrderId) conditions.push(eq(challans.salesOrderId, query.salesOrderId));
  if (query.status) conditions.push(eq(challans.status, query.status));
  if (query.q) {
    const pattern = likePattern(query.q);
    conditions.push(
      sql`(${challans.number} ilike ${pattern} or ${salesOrders.number} ilike ${pattern} or ${challans.vehicleNo} ilike ${pattern})`,
    );
  }
  const { ids, total } = await repo.listChallans(
    db,
    and(...conditions),
    [query.sort.direction === "asc" ? asc(challans.issuedAt) : desc(challans.issuedAt)],
    pageWindow(query),
  );
  const rows: ChallanDto[] = [];
  for (const id of ids) rows.push(await challanDto(db, id));
  return { rows, total };
}

export async function getChallan(context: AuthedContext, id: string): Promise<ChallanDto> {
  const row = await repo.findChallan(db, id);
  if (!row || !(await canSee(context, db, row))) throw notFound("Challan");
  return challanDto(db, id);
}

// Quotes ------------------------------------------------------------------------------------------

async function tradingCompany(context: AuthedContext, database: DbOrTx, customerId: string) {
  const company = await repo.findBusiness(database, customerId);
  if (!company || !(await canSee(context, database, company))) throw notFound("Business customer");
  assertTrading(company);
  return company;
}

export async function createQuote(
  context: AuthedContext,
  body: QuoteBody,
): Promise<{ quote: QuoteDto; created: boolean }> {
  const existing = await repo.findQuote(db, body.id);
  if (existing) {
    if (existing.customerId !== body.customerId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different quote has this id");
    }
    return { quote: await quoteDto(db, body.id), created: false };
  }
  const today = businessDateOf(new Date());
  if (body.validUntil < today) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "validUntil", message: "The quote cannot end before today" },
    ]);
  }
  await db.transaction(async (tx) => {
    const company = await tradingCompany(context, tx, body.customerId);
    const address = await addressFor(tx, company.customerId, body.addressId);
    const priced = await priceDoc(tx, company, body.lines, today);
    const number = await issueNumber(tx, {
      branchId: company.branchId,
      docType: "quote",
      businessDate: today,
    });
    await repo.insertQuote(tx, {
      id: body.id,
      number,
      branchId: company.branchId,
      customerId: company.customerId,
      addressId: address?.id ?? null,
      validUntil: body.validUntil,
      notes: body.notes,
      subtotalPaisa: priced.subtotalPaisa,
      belowListPaisa: priced.belowListPaisa,
      totalPaisa: priced.subtotalPaisa,
      needsApproval: priced.belowListPaisa > 0,
      createdBy: context.actor.id,
    });
    await repo.replaceQuoteItems(
      tx,
      body.id,
      priced.lines.map((line) => ({ ...line, id: newId(), quoteId: body.id })),
    );
    await audit.record(tx, context, {
      action: "quote.created",
      entityType: "quote",
      entityId: body.id,
      branchId: company.branchId,
      after: {
        number,
        customerId: company.customerId,
        totalPaisa: priced.subtotalPaisa,
        belowListPaisa: priced.belowListPaisa,
        lines: priced.lines.length,
      },
    });
  });
  return { quote: await quoteDto(db, body.id), created: true };
}

async function lockVisibleQuote(tx: Tx, context: AuthedContext, id: string) {
  const row = await repo.lockQuote(tx, id);
  if (!row || !(await canSee(context, tx, row))) throw notFound("Quote");
  return row;
}

function invalidState(what: string, status: string): AppError {
  return conflictError(
    CONFLICT_REASONS.INVALID_STATE,
    `${what} is ${status.replaceAll("_", " ")}`,
    {
      status,
    },
  );
}

export async function updateQuote(
  context: AuthedContext,
  id: string,
  body: QuoteUpdate,
): Promise<QuoteDto> {
  const today = businessDateOf(new Date());
  await db.transaction(async (tx) => {
    const before = await lockVisibleQuote(tx, context, id);
    if (before.status !== "draft" && before.status !== "pending_approval") {
      throw invalidState("The quote", before.status);
    }
    if (body.validUntil !== undefined && body.validUntil < today) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "validUntil", message: "The quote cannot end before today" },
      ]);
    }
    const company = await tradingCompany(context, tx, before.customerId);
    const address =
      body.addressId !== undefined
        ? await addressFor(tx, company.customerId, body.addressId)
        : undefined;
    const values: Partial<repo.QuoteRow> = {
      ...(body.validUntil !== undefined ? { validUntil: body.validUntil } : {}),
      ...(address !== undefined ? { addressId: address?.id ?? null } : {}),
      ...(body.notes !== undefined ? { notes: body.notes } : {}),
    };
    if (body.lines) {
      const priced = await priceDoc(tx, company, body.lines, today);
      await repo.replaceQuoteItems(
        tx,
        id,
        priced.lines.map((line) => ({ ...line, id: newId(), quoteId: id })),
      );
      // New prices need a new approval; the quote goes back to draft.
      Object.assign(values, {
        subtotalPaisa: priced.subtotalPaisa,
        belowListPaisa: priced.belowListPaisa,
        totalPaisa: priced.subtotalPaisa,
        needsApproval: priced.belowListPaisa > 0,
        approvedBy: null,
        approvedAt: null,
        status: "draft" as const,
      });
    }
    await repo.updateQuote(tx, id, values);
    await audit.record(tx, context, {
      action: "quote.updated",
      entityType: "quote",
      entityId: id,
      branchId: before.branchId,
      before: {
        totalPaisa: before.totalPaisa,
        validUntil: before.validUntil,
        status: before.status,
      },
      after: { ...values, ...(body.lines ? { lines: body.lines.length } : {}) },
    });
  });
  return quoteDto(db, id);
}

const QUOTE_MOVES: Readonly<Record<QuoteAction, readonly QuoteStatus[]>> = {
  submit: ["draft"],
  approve: ["pending_approval"],
  reject: ["pending_approval"],
  send: ["draft"],
  accept: ["sent"],
  decline: ["sent"],
  cancel: ["draft", "pending_approval", "sent", "accepted"],
};

const QUOTE_AUDIT = {
  submit: "quote.submitted",
  approve: "quote.approved",
  reject: "quote.rejected",
  send: "quote.sent",
  accept: "quote.accepted",
  decline: "quote.declined",
  cancel: "quote.cancelled",
} as const;

/** The quote's life (B2B-04): submit → approve/reject → send → accept/decline; cancel. */
export async function actOnQuote(
  context: AuthedContext,
  id: string,
  action: QuoteAction,
  reason: string | undefined,
): Promise<QuoteDto> {
  const now = new Date();
  const today = businessDateOf(now);
  await db.transaction(async (tx) => {
    const quote = await lockVisibleQuote(tx, context, id);
    const isBuyer = context.actor.type === "customer";
    if (isBuyer && action !== "accept" && action !== "decline") throw forbidden();
    if (
      (action === "approve" || action === "reject") &&
      !context.actor.permissions.has("quote.approve")
    ) {
      throw forbidden("Approving a quote below the company's prices needs quote.approve");
    }
    if (!QUOTE_MOVES[action].includes(quote.status)) throw invalidState("The quote", quote.status);
    if ((action === "reject" || action === "decline" || action === "cancel") && !reason) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "reason", message: "Give a reason" },
      ]);
    }
    if (action === "submit" && !quote.needsApproval) {
      throw invalidState("The quote needs no approval: send it; the quote", quote.status);
    }
    if (action === "send" && quote.needsApproval && quote.approvedBy === null) {
      throw ruleError(
        BUSINESS_RULES.APPROVAL_REQUIRED,
        "Prices below the company's need approval first",
        {
          belowListPaisa: quote.belowListPaisa,
        },
      );
    }
    if ((action === "send" || action === "accept") && quote.validUntil < today) {
      await repo.updateQuote(tx, id, { status: "expired" });
      throw ruleError(BUSINESS_RULES.QUOTE_EXPIRED, "The quote's prices have run out", {
        validUntil: quote.validUntil,
      });
    }
    const next: Record<QuoteAction, Partial<repo.QuoteRow>> = {
      submit: { status: "pending_approval" },
      // Approved, it goes back to the drafts to be sent.
      approve: { status: "draft", approvedBy: context.actor.id, approvedAt: now },
      reject: { status: "rejected", rejectedReason: reason ?? null },
      send: { status: "sent" },
      accept: { status: "accepted" },
      decline: { status: "rejected", rejectedReason: reason ?? null },
      cancel: { status: "cancelled", rejectedReason: reason ?? null },
    };
    await repo.updateQuote(tx, id, next[action]);
    await audit.record(tx, context, {
      action: QUOTE_AUDIT[action],
      entityType: "quote",
      entityId: id,
      branchId: quote.branchId,
      before: { status: quote.status },
      after: { status: next[action].status },
      reason: reason ?? null,
    });
  });
  return quoteDto(db, id);
}

/** B2B-04: an accepted (or sent) quote becomes a confirmed sales order; idempotent on its id. */
export async function convertQuote(
  context: AuthedContext,
  id: string,
  body: ConvertBody,
): Promise<{ order: SalesOrderDto; created: boolean }> {
  const done = await repo.salesOrderOfQuote(db, id);
  if (done) {
    if (done.id !== body.salesOrderId) invalidStateConverted();
    return { order: await salesOrderDto(db, done.id), created: false };
  }
  const now = new Date();
  const today = businessDateOf(now);
  await db.transaction(async (tx) => {
    const quote = await lockVisibleQuote(tx, context, id);
    if (quote.status !== "accepted" && quote.status !== "sent") {
      throw invalidState("The quote", quote.status);
    }
    if (quote.validUntil < today) {
      throw ruleError(BUSINESS_RULES.QUOTE_EXPIRED, "The quote's prices have run out", {
        validUntil: quote.validUntil,
      });
    }
    const company = await tradingCompany(context, tx, quote.customerId);
    const items = await repo.quoteItemsOf(tx, id);
    await insertOrder(tx, context, {
      id: body.salesOrderId,
      company,
      addressId: quote.addressId,
      requestedDate: body.requestedDate,
      customerRef: body.customerRef,
      notes: quote.notes,
      source: "quote",
      quoteId: id,
      priced: {
        lines: items.map((item) => ({ ...item })),
        subtotalPaisa: quote.subtotalPaisa,
        belowListPaisa: quote.belowListPaisa,
      },
      confirm: true,
      today,
      now,
    });
    await repo.updateQuote(tx, id, { status: "converted", salesOrderId: body.salesOrderId });
    await audit.record(tx, context, {
      action: "quote.converted",
      entityType: "quote",
      entityId: id,
      branchId: quote.branchId,
      before: { status: quote.status },
      after: { status: "converted", salesOrderId: body.salesOrderId },
    });
  });
  return { order: await salesOrderDto(db, body.salesOrderId), created: true };
}

function invalidStateConverted(): never {
  throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "The quote became another order");
}

// Sales orders ------------------------------------------------------------------------------------

/** B2B-08: the order's terms (minimum order, delivery days, not in the past). */
function assertTerms(
  company: repo.BusinessCustomerRow,
  totalPaisa: number,
  requestedDate: string | null,
  today: string,
): void {
  if (company.minOrderPaisa > 0 && totalPaisa < company.minOrderPaisa) {
    throw ruleError(BUSINESS_RULES.B2B_MIN_ORDER, "The order is below the company's minimum", {
      minOrderPaisa: company.minOrderPaisa,
      totalPaisa,
    });
  }
  if (requestedDate !== null) {
    if (requestedDate < today) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "requestedDate", message: "The delivery day cannot be in the past" },
      ]);
    }
    const days = company.deliveryWeekdays;
    const weekday = new Date(`${requestedDate}T00:00:00Z`).getUTCDay();
    if (days.length > 0 && !days.some((day) => BEAT_WEEKDAY_INDEX[day] === weekday)) {
      throw ruleError(
        BUSINESS_RULES.B2B_DELIVERY_DAY,
        "The company takes deliveries on other days",
        {
          deliveryWeekdays: days,
        },
      );
    }
  }
}

export function weekdayName(date: string): BeatWeekday {
  const index = new Date(`${date}T00:00:00Z`).getUTCDay();
  return BEAT_WEEKDAYS.find((day) => BEAT_WEEKDAY_INDEX[day] === index) ?? "sat";
}

interface NewOrder {
  readonly id: string;
  readonly company: repo.BusinessCustomerRow;
  readonly addressId: string | null;
  readonly requestedDate: string | null;
  readonly customerRef: string | null;
  readonly notes: string | null;
  readonly source: OrderSource;
  readonly quoteId: string | null;
  readonly priced: PricedDoc;
  readonly confirm: boolean;
  readonly today: string;
  readonly now: Date;
}

async function insertOrder(tx: Tx, context: AuthedContext, order: NewOrder): Promise<void> {
  const { company, priced } = order;
  if (order.confirm) assertTerms(company, priced.subtotalPaisa, order.requestedDate, order.today);
  else if (order.requestedDate !== null && order.requestedDate < order.today) {
    assertTerms({ ...company, minOrderPaisa: 0 }, 0, order.requestedDate, order.today);
  }
  const number = await issueNumber(tx, {
    branchId: company.branchId,
    docType: "sales_order",
    businessDate: order.today,
  });
  const staff = context.actor.type === "staff" ? context.actor.id : null;
  await repo.insertSalesOrder(tx, {
    id: order.id,
    number,
    branchId: company.branchId,
    customerId: company.customerId,
    addressId: order.addressId,
    status: order.confirm ? "confirmed" : "draft",
    source: order.source,
    quoteId: order.quoteId,
    requestedDate: order.requestedDate,
    customerRef: order.customerRef,
    notes: order.notes,
    subtotalPaisa: priced.subtotalPaisa,
    totalPaisa: priced.subtotalPaisa,
    salesRepId: order.source === "field" ? staff : company.salesRepId,
    createdBy: context.actor.id,
    ...(order.confirm ? { confirmedBy: context.actor.id, confirmedAt: order.now } : {}),
  });
  await repo.replaceSalesOrderItems(
    tx,
    order.id,
    priced.lines.map((line) => ({
      lineNo: line.lineNo,
      variantId: line.variantId,
      qtyMilli: line.qtyMilli,
      listUnitPricePaisa: line.listUnitPricePaisa,
      unitPricePaisa: line.unitPricePaisa,
      lineTotalPaisa: line.lineTotalPaisa,
      vatRateBp: line.vatRateBp,
      note: line.note,
      id: newId(),
      salesOrderId: order.id,
    })),
  );
  await audit.record(tx, context, {
    action: "sales_order.created",
    entityType: "sales_order",
    entityId: order.id,
    branchId: company.branchId,
    after: {
      number,
      customerId: company.customerId,
      source: order.source,
      status: order.confirm ? "confirmed" : "draft",
      totalPaisa: priced.subtotalPaisa,
      lines: priced.lines.length,
    },
  });
}

/** A below-price agreed line on a new order needs `quote.approve` (else use a quote). */
function assertBelowListAllowed(context: AuthedContext, priced: PricedDoc): void {
  if (priced.belowListPaisa > 0 && !context.actor.permissions.has("quote.approve")) {
    throw ruleError(
      BUSINESS_RULES.APPROVAL_REQUIRED,
      "Prices below the company's need approval: make a quote first",
      { belowListPaisa: priced.belowListPaisa },
    );
  }
}

export async function createSalesOrder(
  context: AuthedContext,
  body: OrderBody,
  source: OrderSource = "staff",
): Promise<{ order: SalesOrderDto; created: boolean }> {
  const existing = await repo.findSalesOrder(db, body.id);
  if (existing) {
    if (existing.customerId !== body.customerId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different order has this id");
    }
    return { order: await salesOrderDto(db, body.id), created: false };
  }
  const now = new Date();
  const today = businessDateOf(now);
  await db.transaction(async (tx) => {
    const company = await tradingCompany(context, tx, body.customerId);
    if (
      source === "field" &&
      company.salesRepId !== null &&
      company.salesRepId !== context.actor.id
    ) {
      if (!context.actor.permissions.has("sales_order.manage")) throw notFound("Business customer");
    }
    const address = await addressFor(tx, company.customerId, body.addressId);
    const priced = await priceDoc(tx, company, body.lines, today);
    assertBelowListAllowed(context, priced);
    await insertOrder(tx, context, {
      id: body.id,
      company,
      addressId: address?.id ?? null,
      requestedDate: body.requestedDate,
      customerRef: body.customerRef,
      notes: body.notes,
      source,
      quoteId: null,
      priced,
      confirm: body.confirm,
      today,
      now,
    });
  });
  return { order: await salesOrderDto(db, body.id), created: true };
}

async function lockVisibleOrder(tx: Tx, context: AuthedContext, id: string) {
  const row = await repo.lockSalesOrder(tx, id);
  if (!row || !(await canSee(context, tx, row))) throw notFound("Sales order");
  return row;
}

export async function updateSalesOrder(
  context: AuthedContext,
  id: string,
  body: OrderUpdate,
): Promise<SalesOrderDto> {
  const today = businessDateOf(new Date());
  await db.transaction(async (tx) => {
    const before = await lockVisibleOrder(tx, context, id);
    if (before.status !== "draft") throw invalidState("The order", before.status);
    const company = await tradingCompany(context, tx, before.customerId);
    const address =
      body.addressId !== undefined
        ? await addressFor(tx, company.customerId, body.addressId)
        : undefined;
    const values: Partial<repo.SalesOrderRow> = {
      ...(address !== undefined ? { addressId: address?.id ?? null } : {}),
      ...(body.requestedDate !== undefined ? { requestedDate: body.requestedDate } : {}),
      ...(body.customerRef !== undefined ? { customerRef: body.customerRef } : {}),
      ...(body.notes !== undefined ? { notes: body.notes } : {}),
    };
    if (body.lines) {
      const priced = await priceDoc(tx, company, body.lines, today);
      assertBelowListAllowed(context, priced);
      await repo.replaceSalesOrderItems(
        tx,
        id,
        priced.lines.map((line) => ({ ...line, id: newId(), salesOrderId: id })),
      );
      Object.assign(values, {
        subtotalPaisa: priced.subtotalPaisa,
        totalPaisa: priced.subtotalPaisa,
      });
    }
    await repo.updateSalesOrder(tx, id, values);
    await audit.record(tx, context, {
      action: "sales_order.updated",
      entityType: "sales_order",
      entityId: id,
      branchId: before.branchId,
      before: { totalPaisa: before.totalPaisa, requestedDate: before.requestedDate },
      after: { ...values, ...(body.lines ? { lines: body.lines.length } : {}) },
    });
  });
  return salesOrderDto(db, id);
}

const ORDER_MOVES = {
  confirm: ["draft"],
  close: ["confirmed", "partially_delivered", "delivered"],
  cancel: ["draft", "confirmed"],
} as const satisfies Record<string, readonly SalesOrderStatus[]>;

export async function actOnSalesOrder(
  context: AuthedContext,
  id: string,
  action: keyof typeof ORDER_MOVES,
  reason: string | undefined,
): Promise<SalesOrderDto> {
  const now = new Date();
  const today = businessDateOf(now);
  await db.transaction(async (tx) => {
    const order = await lockVisibleOrder(tx, context, id);
    const allowed: readonly SalesOrderStatus[] = ORDER_MOVES[action];
    if (!allowed.includes(order.status)) throw invalidState("The order", order.status);
    const items = await repo.lockSalesOrderItems(tx, id);
    if (action === "cancel") {
      if (!reason) {
        throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
          { path: "reason", message: "Give a reason" },
        ]);
      }
      if (items.some((item) => item.deliveredMilli > 0)) {
        throw invalidState(
          "Goods have left on a challan: close the order instead; the order",
          order.status,
        );
      }
    }
    if (action === "confirm") {
      const company = await tradingCompany(context, tx, order.customerId);
      assertTerms(company, order.totalPaisa, order.requestedDate, today);
    }
    const moves: Record<typeof action, Partial<repo.SalesOrderRow>> = {
      confirm: { status: "confirmed", confirmedBy: context.actor.id, confirmedAt: now },
      close: { status: "closed", closedAt: now },
      cancel: { status: "cancelled", cancelledAt: now, cancelReason: reason ?? null },
    };
    const values = moves[action];
    await repo.updateSalesOrder(tx, id, values);
    const audits = {
      confirm: "sales_order.confirmed",
      close: "sales_order.closed",
      cancel: "sales_order.cancelled",
    } as const;
    await audit.record(tx, context, {
      action: audits[action],
      entityType: "sales_order",
      entityId: id,
      branchId: order.branchId,
      before: { status: order.status },
      after: { status: values.status },
      reason: reason ?? null,
    });
  });
  return salesOrderDto(db, id);
}

// Challans (B2B-04, 05) ---------------------------------------------------------------------------

/** B2B-04/05: the goods that leave on one truck, with their tax invoice on the company's credit. */
export async function issueChallan(
  context: AuthedContext,
  body: ChallanBody,
): Promise<{ challan: ChallanDto; created: boolean }> {
  const existing = await repo.findChallan(db, body.id);
  if (existing) {
    if (existing.salesOrderId !== body.salesOrderId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different challan has this id");
    }
    return { challan: await challanDto(db, body.id), created: false };
  }
  const now = new Date();
  const businessDate = businessDateOf(now);
  await db.transaction(async (tx) => {
    const order = await lockVisibleOrder(tx, context, body.salesOrderId);
    if (order.status !== "confirmed" && order.status !== "partially_delivered") {
      throw invalidState("The order", order.status);
    }
    const company = await repo.lockBusiness(tx, order.customerId);
    if (!company) throw notFound("Business customer");
    assertTrading(company);
    const items = await repo.lockSalesOrderItems(tx, order.id);
    const byVariant = new Map(items.map((item) => [item.variantId, item]));
    const over = body.lines.filter((line) => {
      const item = byVariant.get(line.variantId);
      return !item || line.qtyMilli > item.qtyMilli - item.deliveredMilli;
    });
    if (over.length > 0) {
      throw ruleError(
        BUSINESS_RULES.CHALLAN_EXCEEDS_ORDER,
        "The challan has more than is still open on the order",
        {
          lines: over.map((line) => ({
            variantId: line.variantId,
            qtyMilli: line.qtyMilli,
            openMilli: (() => {
              const item = byVariant.get(line.variantId);
              return item ? item.qtyMilli - item.deliveredMilli : 0;
            })(),
          })),
        },
      );
    }
    const address = await addressFor(tx, company.customerId, body.addressId ?? order.addressId);

    // The invoice: the agreed price of what is on the truck, plus the delivery charge.
    const freeDelivery =
      company.freeDeliveryFromPaisa !== null && order.totalPaisa >= company.freeDeliveryFromPaisa;
    const chargeAmount = freeDelivery ? 0 : company.deliveryChargePaisa;
    const lines = body.lines.map((line) => {
      const item = byVariant.get(line.variantId);
      if (!item) throw new AppError("INTERNAL", "order line missing");
      return {
        id: item.id,
        variantId: line.variantId,
        qtyMilli: line.qtyMilli,
        labelPricePaisa: lineAmount(paisa(item.unitPricePaisa), milliQty(line.qtyMilli)),
      };
    });
    const { items: catalog, limitPeriods } = await snapshot.pricingItems(tx, {
      branchId: order.branchId,
      variantIds: lines.map((line) => line.variantId),
      today: businessDate,
      withStock: false,
    });
    const customer = await snapshot.pricingCustomer(tx, {
      customerId: company.customerId,
      branchId: order.branchId,
      channel: "b2b",
      today: businessDate,
      limitPeriods,
    });
    if (!customer) {
      throw ruleError(BUSINESS_RULES.BUSINESS_CUSTOMER_INACTIVE, "The customer is deactivated");
    }
    const rules = await snapshot.pricingRules(tx, { branchId: order.branchId, userId: null });
    const charges =
      chargeAmount > 0
        ? [await deliveryCharge(newId(), chargeAmount, tx, "Delivery (challan)")]
        : [];
    const price = (payments: CartPayment[]): PricingResult =>
      priceCart(
        {
          branchId: order.branchId,
          channel: "b2b",
          at: now.toISOString(),
          customerId: company.customerId,
          lines,
          charges,
          couponCodes: [],
          payments,
        },
        { items: catalog, promotions: [], coupons: [], customer },
        rules,
      );
    const due = price([]).totals.balanceDuePaisa;
    // B2B-05: the invoice goes on the company's credit account (it must allow B2B).
    if (due > 0) {
      const credit = await repo.creditOf(tx, company.customerId);
      if (!credit || !credit.allowedChannels.includes("b2b")) {
        throw ruleError(
          BUSINESS_RULES.B2B_CREDIT_REQUIRED,
          "Open a credit account that allows B2B for this company before delivering",
          { customerId: company.customerId },
        );
      }
    }
    const payments: CartPayment[] = due > 0 ? [{ method: "credit", amountPaisa: due }] : [];
    const result = price(payments);
    const blocking = result.issues.filter((issue) => issue.severity !== "warning");
    const [first] = blocking;
    if (first) {
      throw ruleError(first.rule ?? BUSINESS_RULES.PRICING_MISMATCH, first.message, {
        issues: blocking,
      });
    }

    if (result.totals.creditPaisa > 0) {
      await creditLedger.assertCanBuy(tx, {
        customerId: company.customerId,
        amountPaisa: result.totals.creditPaisa,
        businessDate,
        overrideApproved: false,
        place: { branchId: order.branchId, channel: "b2b" },
      });
    }
    const terminalId = await ordersRepository.onlineTerminalOf(tx, order.branchId, newId);
    const saleId = newId();
    const drugClassOf = new Map(catalog.map((item) => [item.variantId, item.drugClass]));
    await pharmacy.dispenseForSale(tx, context, {
      id: saleId,
      branchId: order.branchId,
      customerId: company.customerId,
      businessDate,
      prescriptionId: null,
      lines: result.lines.map((line) => ({
        variantId: line.variantId,
        qtyMilli: line.qtyMilli,
        drugClass: drugClassOf.get(line.variantId),
      })),
    });
    const where = address?.address as unknown as StoreAddress | undefined;
    await writeSale(tx, context, {
      branchId: order.branchId,
      terminalId,
      shift: null,
      channel: "b2b",
      body: {
        id: saleId,
        customerId: company.customerId,
        origin: "online",
        notes: `Challan for sales order ${order.number}${order.customerRef ? ` (PO ${order.customerRef})` : ""}`,
        buyer: {
          name: company.legalName,
          // Mushak-6.3 names the buyer's address: the delivery address, else the company's name.
          address: where
            ? formatBdAddress({
                line: where.line,
                area: where.area,
                upazila: where.upazila,
                district: where.district,
                postcode: where.postcode,
              })
            : company.legalName,
          bin: company.bin,
        },
      },
      campaignCodes: payments.map(() => null),
      soldAt: now,
      businessDate,
      result,
      items: catalog,
      vatRegistered: rules.vatRegistered,
      offline: false,
      offlineNotes: {},
      approvals: [],
      creditDueDate: addBusinessDays(businessDate, company.paymentTermsDays),
    });
    const number = await issueNumber(tx, {
      branchId: order.branchId,
      docType: "challan",
      businessDate,
    });
    await repo.insertChallan(tx, {
      id: body.id,
      number,
      branchId: order.branchId,
      customerId: company.customerId,
      salesOrderId: order.id,
      addressId: address?.id ?? null,
      saleId,
      saleSoldAt: now,
      deliveryChargePaisa: chargeAmount,
      vehicleNo: body.vehicleNo,
      driverName: body.driverName,
      driverPhone: body.driverPhone,
      notes: body.notes,
      issuedBy: context.actor.id,
      issuedAt: now,
    });
    const totals = new Map(result.lines.map((line) => [line.sourceLineId, line.lineTotalPaisa]));
    await repo.insertChallanItems(
      tx,
      lines.map((line) => {
        const item = byVariant.get(line.variantId);
        return {
          id: newId(),
          challanId: body.id,
          salesOrderItemId: line.id,
          variantId: line.variantId,
          qtyMilli: line.qtyMilli,
          unitPricePaisa: item?.unitPricePaisa ?? 0,
          lineTotalPaisa: totals.get(line.id) ?? line.labelPricePaisa,
        };
      }),
    );
    for (const line of lines) await repo.addDelivered(tx, line.id, line.qtyMilli);
    const sent = new Map(lines.map((line) => [line.id, line.qtyMilli]));
    const complete = items.every(
      (item) => item.deliveredMilli + (sent.get(item.id) ?? 0) >= item.qtyMilli,
    );
    const status: SalesOrderStatus = complete ? "delivered" : "partially_delivered";
    await repo.updateSalesOrder(tx, order.id, { status });
    await audit.record(tx, context, {
      action: "challan.issued",
      entityType: "challan",
      entityId: body.id,
      branchId: order.branchId,
      after: {
        number,
        salesOrderId: order.id,
        saleId,
        totalPaisa: result.totals.totalPaisa,
        deliveryChargePaisa: chargeAmount,
        orderStatus: status,
        lines: lines.map((line) => ({ variantId: line.variantId, qtyMilli: line.qtyMilli })),
      },
    });
  });
  return { challan: await challanDto(db, body.id), created: true };
}

/** Proof of delivery: who took the goods, where. */
export async function deliverChallan(
  context: AuthedContext,
  id: string,
  body: DeliverBody,
): Promise<ChallanDto> {
  await db.transaction(async (tx) => {
    const challan = await repo.lockChallan(tx, id);
    if (!challan || !(await canSee(context, tx, challan))) throw notFound("Challan");
    if (challan.status !== "issued") throw invalidState("The challan", challan.status);
    const now = new Date();
    await repo.updateChallan(tx, id, {
      status: "delivered",
      deliveredAt: now,
      receivedBy: body.receivedBy,
      deliveredLocation: body.location ?? null,
      ...(body.note ? { notes: [challan.notes, body.note].filter(Boolean).join("\n") } : {}),
    });
    await audit.record(tx, context, {
      action: "challan.delivered",
      entityType: "challan",
      entityId: id,
      branchId: challan.branchId,
      before: { status: challan.status },
      after: { status: "delivered", receivedBy: body.receivedBy, location: body.location ?? null },
    });
  });
  return challanDto(db, id);
}

/** Nightly: quotes past their last day expire. */
export async function expireQuotes(now = new Date()): Promise<number> {
  const today = businessDateOf(now);
  return db.transaction(async (tx) => {
    const expired = await repo.expireQuotes(tx, today);
    return expired.length;
  });
}
