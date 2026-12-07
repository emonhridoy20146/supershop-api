import {
  QUOTE_ACTIONS,
  SALES_ORDER_ACTIONS,
  beatBodySchema,
  beatListQuerySchema,
  businessBuyerBodySchema,
  businessCustomerListQuerySchema,
  businessDateSchema,
  challanListQuerySchema,
  convertQuoteBodySchema,
  createBusinessCustomerBodySchema,
  createChallanBodySchema,
  createPriceListBodySchema,
  createQuoteBodySchema,
  createSalesOrderBodySchema,
  creditOpenItemsQuerySchema,
  customerStatementQuerySchema,
  deliverChallanBodySchema,
  idParamSchema,
  idSchema,
  portalCatalogQuerySchema,
  portalOrderBodySchema,
  portalSheetBodySchema,
  priceListListQuerySchema,
  quoteActionBodySchema,
  quoteListQuerySchema,
  salesOrderListQuerySchema,
  updateBeatBodySchema,
  updateBusinessBuyerBodySchema,
  updateBusinessCustomerBodySchema,
  updatePriceListBodySchema,
  updateQuoteBodySchema,
  updateSalesOrderBodySchema,
  visitBodySchema,
  visitListQuerySchema,
} from "@supershop/shared";
import { Router } from "express";
import { z } from "zod";
import { listMeta } from "../../lib/pagination";
import { sendPdf } from "../../lib/pdf";
import { authedCtx } from "../../lib/request-context";
import { requireAnyPermission, requireAuth, requirePermission } from "../../middleware/auth";
import { storefrontLimiter } from "../../middleware/rate-limit";
import { input, validate } from "../../middleware/validate";
import * as accountsService from "../credit/credit-accounts.service";
import * as reportsService from "../credit/credit-reports.service";
import { renderStatementPdf, statementFileName } from "../credit/statement-pdf";
import * as documents from "./b2b-documents.service";
import * as customers from "./business-customers.service";
import * as portal from "./business-portal.service";
import * as field from "./field-sales.service";

const HTTP_CREATED = 201;
const HTTP_OK = 200;
const idSchemas = { params: idParamSchema };

/**
 * /api/v1/b2b — the back office of business trade (B2B-01…08, D-173): companies, price lists,
 * quotes, sales orders, challans with their invoices, beats and visits. Closed by default; each
 * route names its permission, and staff see the companies of their branches.
 */
export const b2bRouter: Router = Router();
b2bRouter.use(requireAuth());

// Business customers ------------------------------------------------------------------------------

const customerListSchemas = { query: businessCustomerListQuerySchema };
b2bRouter.get(
  "/customers",
  requirePermission("business_customer.view"),
  validate(customerListSchemas),
  async (req, res) => {
    const { query } = input(req, customerListSchemas);
    const { rows, total } = await customers.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const customerCreateSchemas = { body: createBusinessCustomerBodySchema };
b2bRouter.post(
  "/customers",
  requirePermission("business_customer.manage"),
  validate(customerCreateSchemas),
  async (req, res) => {
    const { body } = input(req, customerCreateSchemas);
    const { customer, created } = await customers.create(authedCtx(req), body);
    res.status(created ? HTTP_CREATED : HTTP_OK).json({ data: customer });
  },
);

b2bRouter.get(
  "/customers/:id",
  requirePermission("business_customer.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await customers.get(authedCtx(req), params.id) });
  },
);

const customerUpdateSchemas = { params: idParamSchema, body: updateBusinessCustomerBodySchema };
b2bRouter.patch(
  "/customers/:id",
  requirePermission("business_customer.manage"),
  validate(customerUpdateSchemas),
  async (req, res) => {
    const { params, body } = input(req, customerUpdateSchemas);
    res.json({ data: await customers.update(authedCtx(req), params.id, body) });
  },
);

const buyerCreateSchemas = { params: idParamSchema, body: businessBuyerBodySchema };
b2bRouter.post(
  "/customers/:id/buyers",
  requirePermission("business_customer.manage"),
  validate(buyerCreateSchemas),
  async (req, res) => {
    const { params, body } = input(req, buyerCreateSchemas);
    const { customer, created } = await customers.addBuyer(authedCtx(req), params.id, body);
    res.status(created ? HTTP_CREATED : HTTP_OK).json({ data: customer });
  },
);

const buyerUpdateSchemas = {
  params: z.strictObject({ id: idSchema, buyerId: idSchema }),
  body: updateBusinessBuyerBodySchema,
};
b2bRouter.patch(
  "/customers/:id/buyers/:buyerId",
  requirePermission("business_customer.manage"),
  validate(buyerUpdateSchemas),
  async (req, res) => {
    const { params, body } = input(req, buyerUpdateSchemas);
    res.json({
      data: await customers.updateBuyer(authedCtx(req), params.id, params.buyerId, body),
    });
  },
);

// Price lists -------------------------------------------------------------------------------------

const priceListListSchemas = { query: priceListListQuerySchema };
b2bRouter.get(
  "/price-lists",
  requirePermission("business_customer.view"),
  validate(priceListListSchemas),
  async (req, res) => {
    const { query } = input(req, priceListListSchemas);
    const { rows, total } = await customers.listPriceLists(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const priceListCreateSchemas = { body: createPriceListBodySchema };
b2bRouter.post(
  "/price-lists",
  requirePermission("business_price_list.manage"),
  validate(priceListCreateSchemas),
  async (req, res) => {
    const { body } = input(req, priceListCreateSchemas);
    const { priceList, created } = await customers.createPriceList(authedCtx(req), body);
    res.status(created ? HTTP_CREATED : HTTP_OK).json({ data: priceList });
  },
);

b2bRouter.get(
  "/price-lists/:id",
  requirePermission("business_customer.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await customers.getPriceList(authedCtx(req), params.id) });
  },
);

const priceListUpdateSchemas = { params: idParamSchema, body: updatePriceListBodySchema };
b2bRouter.patch(
  "/price-lists/:id",
  requirePermission("business_price_list.manage"),
  validate(priceListUpdateSchemas),
  async (req, res) => {
    const { params, body } = input(req, priceListUpdateSchemas);
    res.json({ data: await customers.updatePriceList(authedCtx(req), params.id, body) });
  },
);

// Quotes ------------------------------------------------------------------------------------------

const quoteListSchemas = { query: quoteListQuerySchema };
b2bRouter.get(
  "/quotes",
  requirePermission("business_customer.view"),
  validate(quoteListSchemas),
  async (req, res) => {
    const { query } = input(req, quoteListSchemas);
    const { rows, total } = await documents.listQuotes(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const quoteCreateSchemas = { body: createQuoteBodySchema };
b2bRouter.post(
  "/quotes",
  requirePermission("quote.create"),
  validate(quoteCreateSchemas),
  async (req, res) => {
    const { body } = input(req, quoteCreateSchemas);
    const { quote, created } = await documents.createQuote(authedCtx(req), body);
    res.status(created ? HTTP_CREATED : HTTP_OK).json({ data: quote });
  },
);

b2bRouter.get(
  "/quotes/:id",
  requirePermission("business_customer.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await documents.getQuote(authedCtx(req), params.id) });
  },
);

const quoteUpdateSchemas = { params: idParamSchema, body: updateQuoteBodySchema };
b2bRouter.patch(
  "/quotes/:id",
  requirePermission("quote.create"),
  validate(quoteUpdateSchemas),
  async (req, res) => {
    const { params, body } = input(req, quoteUpdateSchemas);
    res.json({ data: await documents.updateQuote(authedCtx(req), params.id, body) });
  },
);

const convertSchemas = { params: idParamSchema, body: convertQuoteBodySchema };
b2bRouter.post(
  "/quotes/:id/convert",
  requirePermission("sales_order.manage"),
  validate(convertSchemas),
  async (req, res) => {
    const { params, body } = input(req, convertSchemas);
    const { order, created } = await documents.convertQuote(authedCtx(req), params.id, body);
    res.status(created ? HTTP_CREATED : HTTP_OK).json({ data: order });
  },
);

const quoteActionSchemas = {
  params: z.strictObject({ id: idSchema, action: z.enum(QUOTE_ACTIONS) }),
  body: quoteActionBodySchema,
};
b2bRouter.post(
  "/quotes/:id/:action",
  requireAnyPermission("quote.create", "quote.approve"),
  validate(quoteActionSchemas),
  async (req, res) => {
    const { params, body } = input(req, quoteActionSchemas);
    res.json({
      data: await documents.actOnQuote(authedCtx(req), params.id, params.action, body.reason),
    });
  },
);

// Sales orders ------------------------------------------------------------------------------------

const orderListSchemas = { query: salesOrderListQuerySchema };
b2bRouter.get(
  "/sales-orders",
  requirePermission("business_customer.view"),
  validate(orderListSchemas),
  async (req, res) => {
    const { query } = input(req, orderListSchemas);
    const { rows, total } = await documents.listSalesOrders(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const orderCreateSchemas = { body: createSalesOrderBodySchema };
b2bRouter.post(
  "/sales-orders",
  requirePermission("sales_order.manage"),
  validate(orderCreateSchemas),
  async (req, res) => {
    const { body } = input(req, orderCreateSchemas);
    const { order, created } = await documents.createSalesOrder(authedCtx(req), body);
    res.status(created ? HTTP_CREATED : HTTP_OK).json({ data: order });
  },
);

b2bRouter.get(
  "/sales-orders/:id",
  requirePermission("business_customer.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await documents.getSalesOrder(authedCtx(req), params.id) });
  },
);

const orderUpdateSchemas = { params: idParamSchema, body: updateSalesOrderBodySchema };
b2bRouter.patch(
  "/sales-orders/:id",
  requirePermission("sales_order.manage"),
  validate(orderUpdateSchemas),
  async (req, res) => {
    const { params, body } = input(req, orderUpdateSchemas);
    res.json({ data: await documents.updateSalesOrder(authedCtx(req), params.id, body) });
  },
);

const orderActionSchemas = {
  params: z.strictObject({ id: idSchema, action: z.enum(SALES_ORDER_ACTIONS) }),
  body: quoteActionBodySchema,
};
b2bRouter.post(
  "/sales-orders/:id/:action",
  requirePermission("sales_order.manage"),
  validate(orderActionSchemas),
  async (req, res) => {
    const { params, body } = input(req, orderActionSchemas);
    res.json({
      data: await documents.actOnSalesOrder(authedCtx(req), params.id, params.action, body.reason),
    });
  },
);

// Challans ----------------------------------------------------------------------------------------

const challanListSchemas = { query: challanListQuerySchema };
b2bRouter.get(
  "/challans",
  requirePermission("business_customer.view"),
  validate(challanListSchemas),
  async (req, res) => {
    const { query } = input(req, challanListSchemas);
    const { rows, total } = await documents.listChallans(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const challanCreateSchemas = { body: createChallanBodySchema };
b2bRouter.post(
  "/challans",
  requirePermission("challan.create"),
  validate(challanCreateSchemas),
  async (req, res) => {
    const { body } = input(req, challanCreateSchemas);
    const { challan, created } = await documents.issueChallan(authedCtx(req), body);
    res.status(created ? HTTP_CREATED : HTTP_OK).json({ data: challan });
  },
);

b2bRouter.get(
  "/challans/:id",
  requirePermission("business_customer.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await documents.getChallan(authedCtx(req), params.id) });
  },
);

const deliverSchemas = { params: idParamSchema, body: deliverChallanBodySchema };
b2bRouter.post(
  "/challans/:id/deliver",
  requirePermission("challan.create"),
  validate(deliverSchemas),
  async (req, res) => {
    const { params, body } = input(req, deliverSchemas);
    res.json({ data: await documents.deliverChallan(authedCtx(req), params.id, body) });
  },
);

// Beats, visits and the rep's day (B2B-06) --------------------------------------------------------

const beatListSchemas = { query: beatListQuerySchema };
b2bRouter.get(
  "/beats",
  requireAnyPermission("beat.manage", "field_sales.access"),
  validate(beatListSchemas),
  async (req, res) => {
    const { query } = input(req, beatListSchemas);
    const { rows, total } = await field.listBeats(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const beatCreateSchemas = { body: beatBodySchema };
b2bRouter.post(
  "/beats",
  requirePermission("beat.manage"),
  validate(beatCreateSchemas),
  async (req, res) => {
    const { body } = input(req, beatCreateSchemas);
    const { beat, created } = await field.createBeat(authedCtx(req), body);
    res.status(created ? HTTP_CREATED : HTTP_OK).json({ data: beat });
  },
);

b2bRouter.get(
  "/beats/:id",
  requireAnyPermission("beat.manage", "field_sales.access"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await field.getBeat(authedCtx(req), params.id) });
  },
);

const beatUpdateSchemas = { params: idParamSchema, body: updateBeatBodySchema };
b2bRouter.patch(
  "/beats/:id",
  requirePermission("beat.manage"),
  validate(beatUpdateSchemas),
  async (req, res) => {
    const { params, body } = input(req, beatUpdateSchemas);
    res.json({ data: await field.updateBeat(authedCtx(req), params.id, body) });
  },
);

const visitListSchemas = { query: visitListQuerySchema };
b2bRouter.get(
  "/visits",
  requireAnyPermission("beat.manage", "field_sales.access"),
  validate(visitListSchemas),
  async (req, res) => {
    const { query } = input(req, visitListSchemas);
    const { rows, total } = await field.listVisits(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const visitSchemas = { body: visitBodySchema };
b2bRouter.post(
  "/visits",
  requirePermission("field_sales.access"),
  validate(visitSchemas),
  async (req, res) => {
    const { body } = input(req, visitSchemas);
    const { visit, created } = await field.recordVisit(authedCtx(req), body);
    res.status(created ? HTTP_CREATED : HTTP_OK).json({ data: visit });
  },
);

const daySchemas = { query: z.strictObject({ date: businessDateSchema.optional() }) };
b2bRouter.get(
  "/field-day",
  requirePermission("field_sales.access"),
  validate(daySchemas),
  async (req, res) => {
    const { query } = input(req, daySchemas);
    res.json({ data: await field.fieldDay(authedCtx(req), query.date) });
  },
);

/** The rep takes an order at the customer's shop (source `field`). */
b2bRouter.post(
  "/field-orders",
  requirePermission("field_sales.access"),
  validate(orderCreateSchemas),
  async (req, res) => {
    const { body } = input(req, orderCreateSchemas);
    const { order, created } = await documents.createSalesOrder(authedCtx(req), body, "field");
    res.status(created ? HTTP_CREATED : HTTP_OK).json({ data: order });
  },
);

/**
 * /api/v1/business-portal — a company's buyers (B2B-03, 07, D-173). A customer session of the
 * `b2b_buyer` role; what a buyer may do also follows their buyer role (buyer, approver, finance).
 */
export const businessPortalRouter: Router = Router();
businessPortalRouter.use(
  storefrontLimiter,
  requireAuth(),
  requirePermission("business_portal.access"),
);

businessPortalRouter.get("/me", async (req, res) => {
  res.json({ data: await portal.me(authedCtx(req)) });
});

const catalogSchemas = { query: portalCatalogQuerySchema };
businessPortalRouter.get("/catalog", validate(catalogSchemas), async (req, res) => {
  const { query } = input(req, catalogSchemas);
  const { rows, total } = await portal.catalog(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const portalOrderSchemas = { body: portalOrderBodySchema };
businessPortalRouter.post(
  "/orders",
  requirePermission("business_portal.order"),
  validate(portalOrderSchemas),
  async (req, res) => {
    const { body } = input(req, portalOrderSchemas);
    const { order, created } = await portal.placeOrder(authedCtx(req), body);
    res.status(created ? HTTP_CREATED : HTTP_OK).json({ data: order });
  },
);

const sheetSchemas = { body: portalSheetBodySchema };
businessPortalRouter.post(
  "/orders/sheet",
  requirePermission("business_portal.order"),
  validate(sheetSchemas),
  async (req, res) => {
    const { body } = input(req, sheetSchemas);
    res.json({ data: await portal.readSheet(authedCtx(req), body.csv) });
  },
);

businessPortalRouter.get("/orders", validate(orderListSchemas), async (req, res) => {
  const { query } = input(req, orderListSchemas);
  await portal.buyerOf(authedCtx(req));
  const { rows, total } = await documents.listSalesOrders(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

businessPortalRouter.get("/orders/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  await portal.buyerOf(authedCtx(req));
  res.json({ data: await documents.getSalesOrder(authedCtx(req), params.id) });
});

const reorderSchemas = { params: idParamSchema, body: z.strictObject({ id: idSchema }) };
businessPortalRouter.post(
  "/orders/:id/reorder",
  requirePermission("business_portal.order"),
  validate(reorderSchemas),
  async (req, res) => {
    const { params, body } = input(req, reorderSchemas);
    const { order, created } = await portal.reorder(authedCtx(req), params.id, body.id);
    res.status(created ? HTTP_CREATED : HTTP_OK).json({ data: order });
  },
);

const decideSchemas = {
  params: z.strictObject({ id: idSchema, decision: z.enum(["approve", "cancel"]) }),
  body: quoteActionBodySchema,
};
businessPortalRouter.post(
  "/orders/:id/:decision",
  requirePermission("business_portal.order"),
  validate(decideSchemas),
  async (req, res) => {
    const { params, body } = input(req, decideSchemas);
    res.json({
      data: await portal.decideOrder(authedCtx(req), params.id, params.decision, body.reason),
    });
  },
);

businessPortalRouter.get("/quotes", validate(quoteListSchemas), async (req, res) => {
  const { query } = input(req, quoteListSchemas);
  await portal.buyerOf(authedCtx(req));
  const { rows, total } = await documents.listQuotes(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

businessPortalRouter.get("/quotes/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  await portal.buyerOf(authedCtx(req));
  res.json({ data: await documents.getQuote(authedCtx(req), params.id) });
});

const answerSchemas = {
  params: z.strictObject({ id: idSchema, answer: z.enum(["accept", "decline"]) }),
  body: quoteActionBodySchema,
};
businessPortalRouter.post(
  "/quotes/:id/:answer",
  requirePermission("business_portal.order"),
  validate(answerSchemas),
  async (req, res) => {
    const { params, body } = input(req, answerSchemas);
    res.json({
      data: await portal.answerQuote(authedCtx(req), params.id, params.answer, body.reason),
    });
  },
);

businessPortalRouter.get("/challans", validate(challanListSchemas), async (req, res) => {
  const { query } = input(req, challanListSchemas);
  await portal.buyerOf(authedCtx(req));
  const { rows, total } = await documents.listChallans(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

businessPortalRouter.get("/challans/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  await portal.buyerOf(authedCtx(req));
  res.json({ data: await documents.getChallan(authedCtx(req), params.id) });
});

const invoiceSchemas = { query: creditOpenItemsQuerySchema };
businessPortalRouter.get(
  "/invoices",
  requirePermission("business_portal.finance"),
  validate(invoiceSchemas),
  async (req, res) => {
    const { query } = input(req, invoiceSchemas);
    const companyId = await portal.financeCompany(authedCtx(req));
    const result = await accountsService.openItems(authedCtx(req), companyId, query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const statementSchemas = { query: customerStatementQuerySchema };
businessPortalRouter.get(
  "/statement",
  requirePermission("business_portal.finance"),
  validate(statementSchemas),
  async (req, res) => {
    const { query } = input(req, statementSchemas);
    const companyId = await portal.financeCompany(authedCtx(req));
    res.json({ data: await reportsService.statement(authedCtx(req), companyId, query) });
  },
);

businessPortalRouter.get(
  "/statement.pdf",
  requirePermission("business_portal.finance"),
  validate(statementSchemas),
  async (req, res) => {
    const { query } = input(req, statementSchemas);
    const companyId = await portal.financeCompany(authedCtx(req));
    const statement = await reportsService.statement(authedCtx(req), companyId, query);
    sendPdf(res, await renderStatementPdf(statement), statementFileName(statement));
  },
);
