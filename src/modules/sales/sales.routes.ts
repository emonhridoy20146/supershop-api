import {
  idSchema,
  createReceiptLinkBodySchema,
  createSaleBodySchema,
  createSaleReturnBodySchema,
  idParamSchema,
  receiptTokenParamSchema,
  saleListQuerySchema,
  reviewSaleBodySchema,
  saleReturnListQuerySchema,
  voidSaleBodySchema,
  receiptCaptureTokenParamSchema,
  sendEReceiptBodySchema,
  submitReceiptCaptureBodySchema,
} from "@supershop/shared";
import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { notFound } from "../../lib/errors";
import { shareLinkLimiter } from "../../middleware/rate-limit";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import {
  requireAnyPermission,
  requireAuth,
  requireBranch,
  requirePermission,
} from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import * as eReceipts from "./e-receipts.service";
import * as receiptsService from "./receipts.service";
import * as returnsService from "./returns.service";
import * as salesService from "./sales.service";

/** /api/v1/sales — POS sales, priced again on the server (task 3.9). */
export const salesRouter: Router = Router();

const createSchemas = { body: createSaleBodySchema };
salesRouter.post(
  "/",
  requireAuth(),
  requirePermission("pos.access"),
  requireBranch(),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { sale, created } = await salesService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: sale });
  },
);

const listSchemas = { query: saleListQuerySchema };
salesRouter.get(
  "/",
  requireAuth(),
  requirePermission("sale.view"),
  optionalBranch(),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await salesService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const idSchemas = { params: idParamSchema };
const chainSchemas = { query: z.strictObject({ terminalId: idSchema }) };
/** VAT-20: checks a counter's hash-chained invoices. */
salesRouter.get(
  "/invoice-chain/verify",
  requireAuth(),
  requirePermission("audit.verify"),
  validate(chainSchemas),
  async (req, res) => {
    const { query } = input(req, chainSchemas);
    res.json({ data: await salesService.verifyInvoiceChain(authedCtx(req), query.terminalId) });
  },
);

salesRouter.get(
  "/:id",
  requireAuth(),
  requireAnyPermission("sale.view", "pos.access"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await salesService.get(authedCtx(req), params.id) });
  },
);

const returnSchemas = { params: idParamSchema, body: createSaleReturnBodySchema };
salesRouter.post(
  "/:id/returns",
  requireAuth(),
  requirePermission("sale.return"),
  requireBranch(),
  validate(returnSchemas),
  async (req, res) => {
    const { params, body } = input(req, returnSchemas);
    const { saleReturn, created } = await returnsService.createReturn(
      authedCtx(req),
      params.id,
      body,
    );
    res.status(created ? 201 : 200).json({ data: saleReturn });
  },
);

const voidSchemas = { params: idParamSchema, body: voidSaleBodySchema };
salesRouter.post(
  "/:id/void",
  requireAuth(),
  requirePermission("sale.void"),
  requireBranch(),
  validate(voidSchemas),
  async (req, res) => {
    const { params, body } = input(req, voidSchemas);
    res.json({ data: await returnsService.voidSale(authedCtx(req), params.id, body) });
  },
);

const reviewSchemas = { params: idParamSchema, body: reviewSaleBodySchema };
/** POS-28: clear a flagged sale; flagged sales are listed with `GET /sales?needsReview=true`. */
salesRouter.post(
  "/:id/review",
  requireAuth(),
  requirePermission("sale.review"),
  validate(reviewSchemas),
  async (req, res) => {
    const { params, body } = input(req, reviewSchemas);
    res.json({ data: await salesService.review(authedCtx(req), params.id, body.note) });
  },
);

/** /api/v1/sale-returns — returns by id (POS-09). */
export const saleReturnsRouter: Router = Router();

const returnListSchemas = { query: saleReturnListQuerySchema };
saleReturnsRouter.get(
  "/",
  requireAuth(),
  requireAnyPermission("sale.view", "sale.return"),
  validate(returnListSchemas),
  async (req, res) => {
    const { query } = input(req, returnListSchemas);
    const result = await returnsService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

saleReturnsRouter.get(
  "/:id",
  requireAuth(),
  requireAnyPermission("sale.view", "sale.return"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await returnsService.getReturn(authedCtx(req), params.id) });
  },
);

salesRouter.get(
  "/:id/receipt",
  requireAuth(),
  requireAnyPermission("sale.view", "pos.access"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await receiptsService.receipt(authedCtx(req), params.id) });
  },
);

salesRouter.post(
  "/:id/reprint",
  requireAuth(),
  requirePermission("sale.reprint"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await receiptsService.reprint(authedCtx(req), params.id) });
  },
);

const eReceiptSchemas = { params: idParamSchema, body: sendEReceiptBodySchema };
/** POS-33 (D-195): the receipt link by WhatsApp, e-mail or SMS. */
salesRouter.post(
  "/:id/e-receipt",
  requireAuth(),
  requireAnyPermission("sale.reprint", "pos.access"),
  validate(eReceiptSchemas),
  async (req, res) => {
    const { params, body } = input(req, eReceiptSchemas);
    res.status(201).json({ data: await eReceipts.send(authedCtx(req), params.id, body) });
  },
);

const linkSchemas = { params: idParamSchema, body: createReceiptLinkBodySchema };
salesRouter.post(
  "/:id/receipt-link",
  requireAuth(),
  requireAnyPermission("sale.reprint", "pos.access"),
  validate(linkSchemas),
  async (req, res) => {
    const { params, body } = input(req, linkSchemas);
    res.status(201).json({
      data: await receiptsService.createLink(authedCtx(req), params.id, body.validDays, body.smsTo),
    });
  },
);

/**
 * PUBLIC (docs/06-security.md §3): /api/v1/public/receipts/:token — the unguessable token is the
 * credential; rate-limited per address; unknown, lapsed and revoked links all answer 404.
 */
export const publicReceiptsRouter: Router = Router();

const receiptToken: RequestHandler = (req, _res, next) => {
  const parsed = receiptTokenParamSchema.safeParse(req.params);
  if (!parsed.success) throw notFound("Receipt");
  req.parsed = { params: parsed.data };
  next();
};
publicReceiptsRouter.get("/:token", shareLinkLimiter, receiptToken, async (req, res) => {
  const { params } = input(req, { params: receiptTokenParamSchema });
  res.setHeader("Cache-Control", "private, no-store");
  res.json({ data: await receiptsService.publicReceipt(params.token) });
});

/**
 * PUBLIC (docs/06-security.md §3): /api/v1/public/receipt-captures/:token — the customer display's
 * QR page (POS-33, D-195). The unguessable token is the credential; rate-limited per address; a
 * capture takes one answer and closes after `receipt.captureMinutes`.
 */
export const publicReceiptCapturesRouter: Router = Router();

const captureToken: RequestHandler = (req, _res, next) => {
  const parsed = receiptCaptureTokenParamSchema.safeParse(req.params);
  if (!parsed.success) throw notFound("Receipt capture");
  req.parsed = { ...req.parsed, params: parsed.data };
  next();
};
publicReceiptCapturesRouter.get("/:token", shareLinkLimiter, captureToken, async (req, res) => {
  const { params } = input(req, { params: receiptCaptureTokenParamSchema });
  res.setHeader("Cache-Control", "private, no-store");
  res.json({ data: await eReceipts.publicCapture(params.token) });
});
const submitSchemas = { body: submitReceiptCaptureBodySchema };
publicReceiptCapturesRouter.post(
  "/:token",
  shareLinkLimiter,
  validate(submitSchemas),
  captureToken,
  async (req, res) => {
    const { params } = input(req, { params: receiptCaptureTokenParamSchema });
    const { body } = input(req, submitSchemas);
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ data: await eReceipts.submitCapture(params.token, body) });
  },
);
