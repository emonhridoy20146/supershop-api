/**
 * The business portal (B2B-03, 07; task 7.11, D-173): a company's buyers sign in with their own
 * phone and see the company's prices, order by SKU or barcode (typed or from a sheet), reorder,
 * follow quotes, orders and challans, and (approver, finance) see invoices and statements.
 * A `buyer` places orders that wait for the company's approver; an approver's orders go straight
 * to the shop.
 */
import type { portalCatalogQuerySchema, portalOrderBodySchema } from "@supershop/shared";
import {
  BUSINESS_RULES,
  businessDateOf,
  milliQty,
  type BuyerRole,
  type BusinessPortalItemDto,
  type PortalMeDto,
  type PortalSheetResultDto,
  type SalesOrderDto,
} from "@supershop/shared";
import type { z } from "zod";
import { db, type DbOrTx } from "../../db/client";
import { forbidden, notFound, ruleError } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import { lineVariants } from "../inventory/scope";
import * as snapshot from "../pos/snapshot.service";
import * as documents from "./b2b-documents.service";
import * as repo from "./b2b.repository";
import { assertTrading, customerDto, requireBusiness } from "./business-customers.service";

type CatalogQuery = z.output<typeof portalCatalogQuerySchema>;
type OrderBody = z.output<typeof portalOrderBodySchema>;

const ONE_UNIT_MILLI = 1000;
const MILLI_DIGITS = 3;
const SHEET_MAX_ROWS = 200;
/** Units with up to 3 decimals: matches "2", "2.5", "0.250"; rejects "2.5000", "-1", "1e3". */
const UNITS_PATTERN = /^(\d{1,9})(?:\.(\d{1,3}))?$/;
/** A line break, Windows or Unix: splits "a\r\nb" and "a\nb" into two rows. */
const ROW_BREAK = /\r?\n/;
/** A cell separator: comma, semicolon or tab, so "SKU1,2", "SKU1;2" and "SKU1\t2" all split. */
const CELL_BREAK = /[,;\t]/;

/** The signed-in buyer and their company; 403 for anyone else. */
export async function buyerOf(context: AuthedContext, database: DbOrTx = db) {
  const buyer =
    context.actor.type === "customer"
      ? await repo.buyerByUser(database, context.actor.id)
      : undefined;
  if (!buyer || !buyer.isActive) throw forbidden("Sign in as a buyer of a business customer");
  const company = await requireBusiness(database, buyer.customerId);
  return { buyer, company };
}

function assertRole(role: BuyerRole, allowed: readonly BuyerRole[], what: string): void {
  if (!allowed.includes(role)) throw forbidden(`Your buyer role cannot ${what}`);
}

export async function me(context: AuthedContext): Promise<PortalMeDto> {
  const { buyer, company } = await buyerOf(context);
  return {
    buyer: { id: buyer.id, name: buyer.name, role: buyer.role },
    company: await customerDto(db, company.customerId),
  };
}

/** The company's price of one unit of each SKU, with its quantity breaks. */
async function portalItems(
  database: DbOrTx,
  company: repo.BusinessCustomerRow,
  catalog: Awaited<ReturnType<typeof snapshot.pricingItems>>["items"],
): Promise<BusinessPortalItemDto[]> {
  const sellable = catalog.filter((item) => item.status === "active" && !item.saleBlockedReason);
  if (sellable.length === 0) return [];
  const today = businessDateOf(new Date());
  const { result } = await documents.companyPrices(
    database,
    company,
    sellable.map((item) => ({ variantId: item.variantId, qtyMilli: ONE_UNIT_MILLI })),
    today,
  );
  const unitPrice = new Map(result.lines.map((line) => [line.sourceLineId, line.unitPricePaisa]));
  const names = await lineVariants(
    database,
    sellable.map((item) => item.variantId),
  );
  const listId = company.status === "active" ? company.priceListId : null;
  return sellable.map((item) => {
    const variant = names.get(item.variantId);
    return {
      variantId: item.variantId,
      sku: item.sku,
      barcode: item.barcodes[0]?.code ?? null,
      name: variant?.name ?? item.name,
      productName: variant?.productName ?? item.name,
      unitCode: item.unitCode,
      unitPricePaisa: unitPrice.get(item.variantId) ?? item.basePricePaisa,
      shelfPricePaisa: item.branchPricePaisa ?? item.zonePricePaisa ?? item.basePricePaisa,
      breaks: (item.priceListPrices ?? [])
        .filter((price) => price.priceListId === listId)
        .map((price) => ({ minQtyMilli: price.minQtyMilli ?? 0, pricePaisa: price.pricePaisa })),
      inStock: (item.onHandMilli ?? 0) > 0,
    };
  });
}

export async function catalog(
  context: AuthedContext,
  query: CatalogQuery,
): Promise<{ rows: BusinessPortalItemDto[]; total: number }> {
  const { company } = await buyerOf(context);
  const { items } = await snapshot.pricingItems(db, {
    branchId: company.branchId,
    variantIds: "all",
    today: businessDateOf(new Date()),
    withStock: true,
  });
  const text = query.q?.toLowerCase();
  const matching = items
    .filter((item) => item.status === "active" && !item.saleBlockedReason)
    .filter((item) => !query.categoryId || item.categoryIds.includes(query.categoryId))
    .filter(
      (item) =>
        !text ||
        item.name.toLowerCase().includes(text) ||
        item.sku.toLowerCase().includes(text) ||
        item.barcodes.some((code) => code.code === query.q),
    )
    .sort((a, b) =>
      query.sort.direction === "asc" ? a.name.localeCompare(b.name) : b.name.localeCompare(a.name),
    );
  const start = (query.page - 1) * query.pageSize;
  const page = matching.slice(start, start + query.pageSize);
  return { rows: await portalItems(db, company, page), total: matching.length };
}

/** Finds each code as a SKU or barcode of the company's branch. */
async function resolveCodes(
  company: repo.BusinessCustomerRow,
  codes: readonly string[],
): Promise<Map<string, Awaited<ReturnType<typeof snapshot.pricingItems>>["items"][number]>> {
  const { items } = await snapshot.pricingItems(db, {
    branchId: company.branchId,
    variantIds: "all",
    today: businessDateOf(new Date()),
    withStock: true,
  });
  const byCode = new Map<string, (typeof items)[number]>();
  items
    .filter((item) => item.status === "active" && !item.saleBlockedReason)
    .forEach((item) => {
      byCode.set(item.sku.toLowerCase(), item);
      item.barcodes.forEach((code) => byCode.set(code.code.toLowerCase(), item));
    });
  return new Map(
    codes.flatMap((code) => {
      const item = byCode.get(code.trim().toLowerCase());
      return item ? [[code, item] as const] : [];
    }),
  );
}

/** B2B-03: an order by SKU or barcode. A buyer's order waits for the approver. */
export async function placeOrder(
  context: AuthedContext,
  body: OrderBody,
): Promise<{ order: SalesOrderDto; created: boolean }> {
  const { buyer, company } = await buyerOf(context);
  assertRole(buyer.role, ["buyer", "approver"], "place orders");
  assertTrading(company);
  const found = await resolveCodes(
    company,
    body.lines.map((line) => line.code),
  );
  const unknown = body.lines.filter((line) => !found.has(line.code));
  if (unknown.length > 0) {
    throw ruleError(BUSINESS_RULES.B2B_UNKNOWN_PRODUCT, "Some codes match no product", {
      codes: unknown.map((line) => line.code),
    });
  }
  // The same product typed twice is one line.
  const quantities = body.lines.reduce((sum, line) => {
    const variantId = found.get(line.code)?.variantId ?? "";
    return sum.set(variantId, (sum.get(variantId) ?? 0) + line.qtyMilli);
  }, new Map<string, number>());
  return documents.createSalesOrder(
    context,
    {
      id: body.id,
      customerId: company.customerId,
      addressId: body.addressId,
      requestedDate: body.requestedDate,
      customerRef: body.customerRef,
      notes: body.notes,
      confirm: buyer.role === "approver",
      lines: [...quantities].map(([variantId, qtyMilli]) => ({
        variantId,
        qtyMilli: milliQty(qtyMilli),
      })),
    },
    "portal",
  );
}

/** A quantity in units ("2", "2.5", "0.250") as milli-units, without floating point. */
function milliOf(text: string): number | null {
  const match = UNITS_PATTERN.exec(text.trim());
  if (!match) return null;
  const whole = Number.parseInt(match[1] ?? "0", 10);
  const fraction = Number.parseInt((match[2] ?? "").padEnd(MILLI_DIGITS, "0"), 10);
  const value = whole * ONE_UNIT_MILLI + fraction;
  return value > 0 ? value : null;
}

/** B2B-03: reads an order sheet (`code,qty` per row) into lines and problems; nothing is saved. */
export async function readSheet(
  context: AuthedContext,
  csv: string,
): Promise<PortalSheetResultDto> {
  const { buyer, company } = await buyerOf(context);
  assertRole(buyer.role, ["buyer", "approver"], "place orders");
  const rows = csv
    .split(ROW_BREAK)
    .map((line, index) => ({
      row: index + 1,
      cells: line.split(CELL_BREAK).map((cell) => cell.trim()),
    }))
    .filter((entry) => entry.cells.some((cell) => cell.length > 0));
  const [head] = rows;
  // A first row whose quantity is not a number is the header.
  const body =
    head && milliOf(head.cells[1] ?? "") === null && rows.length > 1 ? rows.slice(1) : rows;
  const limited = body.slice(0, SHEET_MAX_ROWS);
  const found = await resolveCodes(
    company,
    limited.map((entry) => entry.cells[0] ?? ""),
  );
  const items = await portalItems(db, company, [
    ...new Map([...found.values()].map((item) => [item.variantId, item])).values(),
  ]);
  const itemOf = new Map(items.map((item) => [item.variantId, item]));
  const parsed = limited.map((entry) => {
    const code = entry.cells[0] ?? "";
    const qtyMilli = milliOf(entry.cells[1] ?? "");
    const match = found.get(code);
    const item = match ? itemOf.get(match.variantId) : undefined;
    if (!code) return { problem: { row: entry.row, code, message: "No product code" } };
    if (qtyMilli === null) {
      return { problem: { row: entry.row, code, message: "The quantity is not a number above 0" } };
    }
    if (!item) return { problem: { row: entry.row, code, message: "No product has this code" } };
    return { line: { code, qtyMilli, item } };
  });
  return {
    lines: parsed.flatMap((entry) => (entry.line ? [entry.line] : [])),
    problems: [
      ...parsed.flatMap((entry) => (entry.problem ? [entry.problem] : [])),
      ...(body.length > SHEET_MAX_ROWS
        ? [
            {
              row: SHEET_MAX_ROWS + 1,
              code: "",
              message: `Only the first ${SHEET_MAX_ROWS} rows are read`,
            },
          ]
        : []),
    ],
  };
}

/** B2B-03: the lines of an earlier order again, at today's prices. */
export async function reorder(
  context: AuthedContext,
  salesOrderId: string,
  newOrderId: string,
): Promise<{ order: SalesOrderDto; created: boolean }> {
  const { buyer, company } = await buyerOf(context);
  assertRole(buyer.role, ["buyer", "approver"], "place orders");
  const earlier = await repo.findSalesOrder(db, salesOrderId);
  if (!earlier || earlier.customerId !== company.customerId) throw notFound("Sales order");
  const items = await repo.salesOrderItemsOf(db, salesOrderId);
  return documents.createSalesOrder(
    context,
    {
      id: newOrderId,
      customerId: company.customerId,
      addressId: earlier.addressId,
      requestedDate: null,
      customerRef: null,
      notes: `Reorder of ${earlier.number}`,
      confirm: buyer.role === "approver",
      lines: items.map((item) => ({
        variantId: item.variantId,
        qtyMilli: milliQty(item.qtyMilli),
      })),
    },
    "portal",
  );
}

/** The company's approver sends a buyer's order to the shop (or cancels it). */
export async function decideOrder(
  context: AuthedContext,
  id: string,
  decision: "approve" | "cancel",
  reason: string | undefined,
): Promise<SalesOrderDto> {
  const { buyer, company } = await buyerOf(context);
  assertRole(buyer.role, ["approver"], "approve orders");
  const order = await repo.findSalesOrder(db, id);
  if (!order || order.customerId !== company.customerId) throw notFound("Sales order");
  return documents.actOnSalesOrder(
    context,
    id,
    decision === "approve" ? "confirm" : "cancel",
    reason,
  );
}

/** Approver and finance see invoices, statements and payments. */
export async function financeCompany(context: AuthedContext): Promise<string> {
  const { buyer, company } = await buyerOf(context);
  assertRole(buyer.role, ["approver", "finance"], "see the accounts");
  return company.customerId;
}

/** Quotes: the company accepts or declines what was sent (an approver). */
export async function answerQuote(
  context: AuthedContext,
  id: string,
  action: "accept" | "decline",
  reason: string | undefined,
) {
  const { buyer } = await buyerOf(context);
  assertRole(buyer.role, ["approver"], "answer quotes");
  return documents.actOnQuote(context, id, action, reason);
}
