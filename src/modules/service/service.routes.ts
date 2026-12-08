import {
  closeRecallBodySchema,
  consumerCaseDecisionBodySchema,
  consumerCaseEventBodySchema,
  consumerCaseListQuerySchema,
  consumerCasePaymentBodySchema,
  createConsumerCaseBodySchema,
  createRecallBodySchema,
  createTicketBodySchema,
  createWarrantyServiceBodySchema,
  idParamSchema,
  recallListQuerySchema,
  recallDisclosureBodySchema,
  recallNotifyBodySchema,
  recallSalesQuerySchema,
  statutoryComplaintReportQuerySchema,
  storeTicketBodySchema,
  storeTicketListQuerySchema,
  storeTicketMessageBodySchema,
  ticketActionBodySchema,
  ticketListQuerySchema,
  ticketMessageBodySchema,
  ticketStatusBodySchema,
  updateConsumerCaseBodySchema,
  updateTicketBodySchema,
  warrantyCheckQuerySchema,
  warrantyServiceListQuerySchema,
  warrantyServiceStatusBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { storefrontLimiter } from "../../middleware/rate-limit";
import { input, validate } from "../../middleware/validate";
import { customerOf } from "../store/checkout.service";
import * as consumerCases from "./consumer-cases.service";
import * as recalls from "./recalls.service";
import * as tickets from "./tickets.service";
import * as warranty from "./warranty.service";

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const idSchemas = { params: idParamSchema };
const created = (isNew: boolean) => (isNew ? HTTP_CREATED : HTTP_OK);

/** /api/v1/tickets — the service desk (SVC-01…03, 07; D-182). */
export const ticketsRouter: Router = Router();
ticketsRouter.use(requireAuth());

const ticketListSchemas = { query: ticketListQuerySchema };
ticketsRouter.get(
  "/",
  requirePermission("ticket.view"),
  validate(ticketListSchemas),
  async (req, res) => {
    const { query } = input(req, ticketListSchemas);
    const { rows, total } = await tickets.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createTicketSchemas = { body: createTicketBodySchema };
ticketsRouter.post(
  "/",
  requirePermission("ticket.manage"),
  validate(createTicketSchemas),
  async (req, res) => {
    const { body } = input(req, createTicketSchemas);
    const result = await tickets.create(authedCtx(req), body);
    res.status(created(result.created)).json({ data: result.ticket });
  },
);

/** SVC-06 (D-219): how online complaints met the statutory reply deadline. */
const statutoryReportSchemas = { query: statutoryComplaintReportQuerySchema };
ticketsRouter.get(
  "/statutory-report",
  requirePermission("ticket.view"),
  validate(statutoryReportSchemas),
  async (req, res) => {
    const { query } = input(req, statutoryReportSchemas);
    res.json({ data: await tickets.statutoryReport(authedCtx(req), query) });
  },
);

ticketsRouter.get(
  "/:id",
  requirePermission("ticket.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await tickets.get(authedCtx(req), params.id) });
  },
);

const updateTicketSchemas = { params: idParamSchema, body: updateTicketBodySchema };
ticketsRouter.patch(
  "/:id",
  requirePermission("ticket.manage"),
  validate(updateTicketSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateTicketSchemas);
    res.json({ data: await tickets.update(authedCtx(req), params.id, body) });
  },
);

const statusSchemas = { params: idParamSchema, body: ticketStatusBodySchema };
ticketsRouter.post(
  "/:id/status",
  requirePermission("ticket.manage"),
  validate(statusSchemas),
  async (req, res) => {
    const { params, body } = input(req, statusSchemas);
    res.json({ data: await tickets.changeStatus(authedCtx(req), params.id, body) });
  },
);

const messageSchemas = { params: idParamSchema, body: ticketMessageBodySchema };
ticketsRouter.post(
  "/:id/messages",
  requirePermission("ticket.manage"),
  validate(messageSchemas),
  async (req, res) => {
    const { params, body } = input(req, messageSchemas);
    res.json({ data: await tickets.addMessage(authedCtx(req), params.id, body) });
  },
);

const actionSchemas = { params: idParamSchema, body: ticketActionBodySchema };
ticketsRouter.post(
  "/:id/actions",
  requirePermission("ticket.manage"),
  validate(actionSchemas),
  async (req, res) => {
    const { params, body } = input(req, actionSchemas);
    res.json({ data: await tickets.takeAction(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/warranty-services — units in for warranty service (SVC-04). */
export const warrantyServicesRouter: Router = Router();
warrantyServicesRouter.use(requireAuth());

const checkSchemas = { query: warrantyCheckQuerySchema };
warrantyServicesRouter.get(
  "/check",
  requirePermission("ticket.view"),
  validate(checkSchemas),
  async (req, res) => {
    const { query } = input(req, checkSchemas);
    res.json({ data: await warranty.check(query) });
  },
);

const jobListSchemas = { query: warrantyServiceListQuerySchema };
warrantyServicesRouter.get(
  "/",
  requirePermission("ticket.view"),
  validate(jobListSchemas),
  async (req, res) => {
    const { query } = input(req, jobListSchemas);
    const { rows, total } = await warranty.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createJobSchemas = { body: createWarrantyServiceBodySchema };
warrantyServicesRouter.post(
  "/",
  requirePermission("ticket.manage"),
  validate(createJobSchemas),
  async (req, res) => {
    const { body } = input(req, createJobSchemas);
    const result = await warranty.create(authedCtx(req), body);
    res.status(created(result.created)).json({ data: result.job });
  },
);

warrantyServicesRouter.get(
  "/:id",
  requirePermission("ticket.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await warranty.get(authedCtx(req), params.id) });
  },
);

const jobStatusSchemas = { params: idParamSchema, body: warrantyServiceStatusBodySchema };
warrantyServicesRouter.post(
  "/:id/status",
  requirePermission("ticket.manage"),
  validate(jobStatusSchemas),
  async (req, res) => {
    const { params, body } = input(req, jobStatusSchemas);
    res.json({ data: await warranty.changeStatus(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/recalls — product recalls (SVC-05). Seeing one needs `product.view`. */
export const recallsRouter: Router = Router();
recallsRouter.use(requireAuth());

const recallListSchemas = { query: recallListQuerySchema };
recallsRouter.get(
  "/",
  requirePermission("product.view"),
  validate(recallListSchemas),
  async (req, res) => {
    const { query } = input(req, recallListSchemas);
    const { rows, total } = await recalls.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createRecallSchemas = { body: createRecallBodySchema };
recallsRouter.post(
  "/",
  requirePermission("recall.manage"),
  validate(createRecallSchemas),
  async (req, res) => {
    const { body } = input(req, createRecallSchemas);
    const result = await recalls.create(authedCtx(req), body);
    res.status(created(result.created)).json({ data: result.recall });
  },
);

recallsRouter.get(
  "/:id",
  requirePermission("product.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await recalls.get(authedCtx(req), params.id) });
  },
);

const recallSalesSchemas = { params: idParamSchema, query: recallSalesQuerySchema };
recallsRouter.get(
  "/:id/sales",
  requirePermission("recall.manage"),
  validate(recallSalesSchemas),
  async (req, res) => {
    const { params, query } = input(req, recallSalesSchemas);
    const { rows, total } = await recalls.sales(authedCtx(req), params.id, query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const notifySchemas = { params: idParamSchema, body: recallNotifyBodySchema };
recallsRouter.post(
  "/:id/notify",
  requirePermission("recall.manage"),
  validate(notifySchemas),
  async (req, res) => {
    const { params, body } = input(req, notifySchemas);
    res.json({ data: await recalls.notifyBuyers(authedCtx(req), params.id, body) });
  },
);

/** SVC-08 (D-219): a notice given to the authority or the public. */
const disclosureSchemas = { params: idParamSchema, body: recallDisclosureBodySchema };
recallsRouter.post(
  "/:id/disclosures",
  requirePermission("recall.manage"),
  validate(disclosureSchemas),
  async (req, res) => {
    const { params, body } = input(req, disclosureSchemas);
    res.json({ data: await recalls.addDisclosure(authedCtx(req), params.id, body) });
  },
);

const closeSchemas = { params: idParamSchema, body: closeRecallBodySchema };
recallsRouter.post(
  "/:id/close",
  requirePermission("recall.manage"),
  validate(closeSchemas),
  async (req, res) => {
    const { params, body } = input(req, closeSchemas);
    res.json({ data: await recalls.close(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/store/tickets — the customer's own requests from the web shop or app (SVC-01). */
export const storeTicketsRouter: Router = Router();
storeTicketsRouter.use(storefrontLimiter, requireAuth(), requirePermission("store.order"));

const storeListSchemas = { query: storeTicketListQuerySchema };
storeTicketsRouter.get("/", validate(storeListSchemas), async (req, res) => {
  const { query } = input(req, storeListSchemas);
  const { rows, total } = await tickets.storeList(await customerOf(authedCtx(req)), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const storeCreateSchemas = { body: storeTicketBodySchema };
storeTicketsRouter.post("/", validate(storeCreateSchemas), async (req, res) => {
  const { body } = input(req, storeCreateSchemas);
  const context = authedCtx(req);
  const result = await tickets.storeCreate(context, await customerOf(context), body);
  res.status(created(result.created)).json({ data: result.ticket });
});

storeTicketsRouter.get("/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await tickets.storeGet(await customerOf(authedCtx(req)), params.id) });
});

const storeReplySchemas = { params: idParamSchema, body: storeTicketMessageBodySchema };
storeTicketsRouter.post("/:id/messages", validate(storeReplySchemas), async (req, res) => {
  const { params, body } = input(req, storeReplySchemas);
  const context = authedCtx(req);
  res.json({
    data: await tickets.storeReply(context, await customerOf(context), params.id, body),
  });
});

/** /api/v1/consumer-cases — consumer-rights complaints against the business (SVC-07, D-219). */
export const consumerCasesRouter: Router = Router();
consumerCasesRouter.use(requireAuth());

const caseListSchemas = { query: consumerCaseListQuerySchema };
consumerCasesRouter.get(
  "/",
  requirePermission("consumer_case.view"),
  validate(caseListSchemas),
  async (req, res) => {
    const { query } = input(req, caseListSchemas);
    const { rows, total } = await consumerCases.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createCaseSchemas = { body: createConsumerCaseBodySchema };
consumerCasesRouter.post(
  "/",
  requirePermission("consumer_case.manage"),
  validate(createCaseSchemas),
  async (req, res) => {
    const { body } = input(req, createCaseSchemas);
    const result = await consumerCases.create(authedCtx(req), body);
    res.status(created(result.created)).json({ data: result.consumerCase });
  },
);

consumerCasesRouter.get(
  "/:id",
  requirePermission("consumer_case.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await consumerCases.get(authedCtx(req), params.id) });
  },
);

const updateCaseSchemas = { params: idParamSchema, body: updateConsumerCaseBodySchema };
consumerCasesRouter.patch(
  "/:id",
  requirePermission("consumer_case.manage"),
  validate(updateCaseSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateCaseSchemas);
    res.json({ data: await consumerCases.update(authedCtx(req), params.id, body) });
  },
);

const caseEventSchemas = { params: idParamSchema, body: consumerCaseEventBodySchema };
consumerCasesRouter.post(
  "/:id/events",
  requirePermission("consumer_case.manage"),
  validate(caseEventSchemas),
  async (req, res) => {
    const { params, body } = input(req, caseEventSchemas);
    res.json({ data: await consumerCases.addEvent(authedCtx(req), params.id, body) });
  },
);

const decisionSchemas = { params: idParamSchema, body: consumerCaseDecisionBodySchema };
consumerCasesRouter.post(
  "/:id/decision",
  requirePermission("consumer_case.manage"),
  validate(decisionSchemas),
  async (req, res) => {
    const { params, body } = input(req, decisionSchemas);
    res.json({ data: await consumerCases.decide(authedCtx(req), params.id, body) });
  },
);

const paymentSchemas = { params: idParamSchema, body: consumerCasePaymentBodySchema };
consumerCasesRouter.post(
  "/:id/payment",
  requirePermission("consumer_case.manage"),
  validate(paymentSchemas),
  async (req, res) => {
    const { params, body } = input(req, paymentSchemas);
    res.json({ data: await consumerCases.pay(authedCtx(req), params.id, body) });
  },
);
