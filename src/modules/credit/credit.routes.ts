import {
  createCreditMonthInvoiceBodySchema,
  creditMonthInvoiceListQuerySchema,
  creditLimitReviewQuerySchema,
  changeCreditLimitBodySchema,
  changeCreditStatusBodySchema,
  creditAccountListQuerySchema,
  creditAdjustmentBodySchema,
  creditAgeingQuerySchema,
  creditCheckBodySchema,
  creditLedgerQuerySchema,
  creditOpenItemsQuerySchema,
  creditOpeningBalanceBodySchema,
  creditOverdueQuerySchema,
  creditProvisionBodySchema,
  creditProvisionListQuerySchema,
  creditProvisionPreviewQuerySchema,
  creditWriteOffBodySchema,
  customerStatementQuerySchema,
  idParamSchema,
  openCreditAccountBodySchema,
  updateCreditAccountBodySchema,
  sendStatementLinkBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { sendPdf } from "../../lib/pdf";
import { authedCtx } from "../../lib/request-context";
import {
  requireAnyPermission,
  requireAuth,
  requireBranch,
  requirePermission,
} from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import {
  dueReminderAccountLimiter,
  dueReminderUserLimiter,
  statementSendAccountLimiter,
  statementSendUserLimiter,
} from "../../middleware/rate-limit";
import { input, validate } from "../../middleware/validate";
import * as accountsService from "./credit-accounts.service";
import * as notifyService from "./credit-notify.service";
import * as reportsService from "./credit-reports.service";
import * as limitReview from "./limit-review.service";
import { monthInvoiceFileName, renderMonthInvoicePdf } from "./month-invoice-pdf";
import * as monthInvoices from "./month-invoices.service";
import { db } from "../../db/client";
import { findBusiness } from "../org/business.repository";
import * as provisionsService from "./provisions.service";
import { renderStatementPdf, statementFileName } from "./statement-pdf";

/**
 * /api/v1/credit-accounts — credit (baki) accounts by customer id: terms, limit, status, ledger,
 * open items and the POS check (CRD-01…05, 10). Collections are under /customer-payments (3.11).
 */
export const creditAccountsRouter: Router = Router();

const idSchemas = { params: idParamSchema };

const listSchemas = { query: creditAccountListQuerySchema };
creditAccountsRouter.get(
  "/",
  requireAuth(),
  requirePermission("credit.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await accountsService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const openSchemas = { body: openCreditAccountBodySchema };
creditAccountsRouter.post(
  "/",
  requireAuth(),
  requirePermission("credit.account.manage"),
  optionalBranch(),
  validate(openSchemas),
  async (req, res) => {
    const { body } = input(req, openSchemas);
    const { account, created } = await accountsService.open(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: account });
  },
);

creditAccountsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("credit.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await accountsService.get(authedCtx(req), params.id) });
  },
);

/** CRD-21 (D-198): this account's limit review suggestion. */
creditAccountsRouter.get(
  "/:id/limit-review",
  requireAuth(),
  requirePermission("credit.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await limitReview.forAccount(authedCtx(req), params.id) });
  },
);

const termsSchemas = { params: idParamSchema, body: updateCreditAccountBodySchema };
creditAccountsRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("credit.account.manage"),
  optionalBranch(),
  validate(termsSchemas),
  async (req, res) => {
    const { params, body } = input(req, termsSchemas);
    res.json({ data: await accountsService.updateTerms(authedCtx(req), params.id, body) });
  },
);

const sendStatementSchemas = { params: idParamSchema, body: sendStatementLinkBodySchema };
creditAccountsRouter.post(
  "/:id/statement-link",
  requireAuth(),
  requirePermission("credit.collect"),
  statementSendUserLimiter,
  statementSendAccountLimiter,
  validate(sendStatementSchemas),
  async (req, res) => {
    const { params, body } = input(req, sendStatementSchemas);
    res.json({ data: await notifyService.sendStatementNow(authedCtx(req), params.id, body) });
  },
);

/** CRD-08 (D-228): a due reminder by SMS now, with the amount, due date and balance. */
const dueReminderSchemas = { params: idParamSchema };
creditAccountsRouter.post(
  "/:id/due-reminder",
  requireAuth(),
  requirePermission("credit.collect"),
  dueReminderUserLimiter,
  dueReminderAccountLimiter,
  validate(dueReminderSchemas),
  async (req, res) => {
    const { params } = input(req, dueReminderSchemas);
    res.json({ data: await notifyService.sendDueReminderNow(authedCtx(req), params.id) });
  },
);

const limitSchemas = { params: idParamSchema, body: changeCreditLimitBodySchema };
creditAccountsRouter.post(
  "/:id/limit",
  requireAuth(),
  requirePermission("credit.limit.update"),
  optionalBranch(),
  validate(limitSchemas),
  async (req, res) => {
    const { params, body } = input(req, limitSchemas);
    res.json({ data: await accountsService.changeLimit(authedCtx(req), params.id, body) });
  },
);

creditAccountsRouter.get(
  "/:id/limit-changes",
  requireAuth(),
  requirePermission("credit.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await accountsService.limitHistory(authedCtx(req), params.id) });
  },
);

const statusSchemas = { params: idParamSchema, body: changeCreditStatusBodySchema };
creditAccountsRouter.post(
  "/:id/status",
  requireAuth(),
  requirePermission("credit.account.manage"),
  optionalBranch(),
  validate(statusSchemas),
  async (req, res) => {
    const { params, body } = input(req, statusSchemas);
    res.json({ data: await accountsService.changeStatus(authedCtx(req), params.id, body) });
  },
);

const ledgerSchemas = { params: idParamSchema, query: creditLedgerQuerySchema };
creditAccountsRouter.get(
  "/:id/ledger",
  requireAuth(),
  requirePermission("credit.view"),
  validate(ledgerSchemas),
  async (req, res) => {
    const { params, query } = input(req, ledgerSchemas);
    const result = await accountsService.ledger(authedCtx(req), params.id, query);
    res.json({ data: result.page, meta: listMeta(query, result.total) });
  },
);

const itemsSchemas = { params: idParamSchema, query: creditOpenItemsQuerySchema };
creditAccountsRouter.get(
  "/:id/items",
  requireAuth(),
  requirePermission("credit.view"),
  validate(itemsSchemas),
  async (req, res) => {
    const { params, query } = input(req, itemsSchemas);
    const result = await accountsService.openItems(authedCtx(req), params.id, query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const checkSchemas = { params: idParamSchema, body: creditCheckBodySchema };
creditAccountsRouter.post(
  "/:id/check",
  requireAuth(),
  requireAnyPermission("pos.access", "credit.view"),
  optionalBranch(),
  validate(checkSchemas),
  async (req, res) => {
    const { params, body } = input(req, checkSchemas);
    res.json({
      data: await accountsService.check(authedCtx(req), params.id, body.amountPaisa, body.channel),
    });
  },
);

const openingSchemas = { params: idParamSchema, body: creditOpeningBalanceBodySchema };
creditAccountsRouter.post(
  "/:id/opening-balances",
  requireAuth(),
  requirePermission("credit.account.manage"),
  requireBranch(),
  validate(openingSchemas),
  async (req, res) => {
    const { params, body } = input(req, openingSchemas);
    const { account, created } = await accountsService.addOpeningBalance(
      authedCtx(req),
      params.id,
      body,
    );
    res.status(created ? 201 : 200).json({ data: account });
  },
);

const adjustSchemas = { params: idParamSchema, body: creditAdjustmentBodySchema };
creditAccountsRouter.post(
  "/:id/adjustments",
  requireAuth(),
  requirePermission("credit.account.manage"),
  requireBranch(),
  validate(adjustSchemas),
  async (req, res) => {
    const { params, body } = input(req, adjustSchemas);
    const { account, created } = await accountsService.adjust(authedCtx(req), params.id, body);
    res.status(created ? 201 : 200).json({ data: account });
  },
);

// CRD-09/12: statement and write-off

const statementSchemas = { params: idParamSchema, query: customerStatementQuerySchema };
creditAccountsRouter.get(
  "/:id/statement",
  requireAuth(),
  requirePermission("credit.view"),
  validate(statementSchemas),
  async (req, res) => {
    const { params, query } = input(req, statementSchemas);
    res.json({ data: await reportsService.statement(authedCtx(req), params.id, query) });
  },
);

creditAccountsRouter.get(
  "/:id/statement.pdf",
  requireAuth(),
  requirePermission("credit.view"),
  validate(statementSchemas),
  async (req, res) => {
    const { params, query } = input(req, statementSchemas);
    const statement = await reportsService.statement(authedCtx(req), params.id, query);
    sendPdf(res, await renderStatementPdf(statement), statementFileName(statement));
  },
);

const writeOffSchemas = { params: idParamSchema, body: creditWriteOffBodySchema };
creditAccountsRouter.post(
  "/:id/write-off",
  requireAuth(),
  requirePermission("credit.write_off"),
  requireBranch(),
  validate(writeOffSchemas),
  async (req, res) => {
    const { params, body } = input(req, writeOffSchemas);
    const result = await reportsService.writeOff(authedCtx(req), params.id, body);
    res.status(result.created ? 201 : 200).json({ data: result });
  },
);

/** /api/v1/credit-reports — ageing and the overdue list (CRD-07). */
export const creditReportsRouter: Router = Router();

const ageingSchemas = { query: creditAgeingQuerySchema };
creditReportsRouter.get(
  "/ageing",
  requireAuth(),
  requirePermission("credit.view"),
  validate(ageingSchemas),
  async (req, res) => {
    const { query } = input(req, ageingSchemas);
    res.json({ data: await reportsService.ageing(authedCtx(req), query) });
  },
);

const overdueSchemas = { query: creditOverdueQuerySchema };
creditReportsRouter.get(
  "/overdue",
  requireAuth(),
  requirePermission("credit.view"),
  validate(overdueSchemas),
  async (req, res) => {
    const { query } = input(req, overdueSchemas);
    const { rows, total, outstandingPaisa } = await reportsService.overdue(authedCtx(req), query);
    res.json({ data: rows, meta: { ...listMeta(query, total), outstandingPaisa } });
  },
);

const limitReviewSchemas = { query: creditLimitReviewQuerySchema };
/** CRD-21 (D-198): accounts whose limit should be raised or lowered, with the reasons. */
creditReportsRouter.get(
  "/limit-review",
  requireAuth(),
  requirePermission("credit.view"),
  validate(limitReviewSchemas),
  async (req, res) => {
    const { query } = input(req, limitReviewSchemas);
    const { rows, total } = await limitReview.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

/**
 * /api/v1/credit-provisions — the doubtful-debt provision (CRD-22): preview what the open bills
 * need, post the change, and the history. Company-wide; owner (`credit.write_off`).
 */
export const creditProvisionsRouter: Router = Router();

const provisionPreviewSchemas = { query: creditProvisionPreviewQuerySchema };
creditProvisionsRouter.get(
  "/preview",
  requireAuth(),
  requirePermission("credit.write_off"),
  validate(provisionPreviewSchemas),
  async (req, res) => {
    const { query } = input(req, provisionPreviewSchemas);
    res.json({ data: await provisionsService.preview(authedCtx(req), query) });
  },
);

const provisionListSchemas = { query: creditProvisionListQuerySchema };
creditProvisionsRouter.get(
  "/",
  requireAuth(),
  requirePermission("credit.write_off"),
  validate(provisionListSchemas),
  async (req, res) => {
    const { query } = input(req, provisionListSchemas);
    const { rows, total } = await provisionsService.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

creditProvisionsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("credit.write_off"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await provisionsService.get(authedCtx(req), params.id) });
  },
);

const provisionPostSchemas = { body: creditProvisionBodySchema };
creditProvisionsRouter.post(
  "/",
  requireAuth(),
  requirePermission("credit.write_off"),
  validate(provisionPostSchemas),
  async (req, res) => {
    const { body } = input(req, provisionPostSchemas);
    const result = await provisionsService.post(authedCtx(req), body);
    res.status(result.created ? 201 : 200).json({ data: result.provision });
  },
);

/** /api/v1/credit-month-invoices — monthly consolidated credit invoices (CRD-23, D-199). */
export const creditMonthInvoicesRouter: Router = Router();
creditMonthInvoicesRouter.use(requireAuth());

const monthListSchemas = { query: creditMonthInvoiceListQuerySchema };
creditMonthInvoicesRouter.get(
  "/",
  requirePermission("credit.view"),
  validate(monthListSchemas),
  async (req, res) => {
    const { query } = input(req, monthListSchemas);
    const result = await monthInvoices.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

creditMonthInvoicesRouter.get(
  "/:id",
  requirePermission("credit.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await monthInvoices.get(authedCtx(req), params.id) });
  },
);

creditMonthInvoicesRouter.get(
  "/:id/invoice.pdf",
  requirePermission("credit.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    const invoice = await monthInvoices.get(authedCtx(req), params.id);
    const shop = await findBusiness(db);
    const pdf = await renderMonthInvoicePdf(invoice, {
      name: shop?.name ?? "",
      address: shop?.address ?? null,
      bin: shop?.bin ?? null,
    });
    sendPdf(res, pdf, monthInvoiceFileName(invoice));
  },
);

const monthIssueSchemas = { body: createCreditMonthInvoiceBodySchema };
creditMonthInvoicesRouter.post(
  "/",
  requirePermission("credit.account.manage"),
  validate(monthIssueSchemas),
  async (req, res) => {
    const { body } = input(req, monthIssueSchemas);
    const { invoice, created } = await monthInvoices.issue(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: invoice });
  },
);
