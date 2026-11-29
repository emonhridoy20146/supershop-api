import {
  approvePurchaseOrderBodySchema,
  createPurchaseOrderBodySchema,
  documentReasonBodySchema,
  idParamSchema,
  purchaseOrderListQuerySchema,
  shareLinkBodySchema,
  shareTokenParamSchema,
  updatePurchaseOrderBodySchema,
} from "@supershop/shared";
import { Router, type RequestHandler, type Response } from "express";
import { notFound } from "../../lib/errors";
import { listMeta } from "../../lib/pagination";
import { authedCtx, ctx } from "../../lib/request-context";
import { requireAuth, requireBranch, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { shareLinkLimiter } from "../../middleware/rate-limit";
import { input, validate } from "../../middleware/validate";
import { renderPurchaseOrderPdf } from "./purchase-order-pdf";
import * as ordersService from "./purchase-orders.service";

function sendPdf(res: Response, bytes: Buffer, fileName: string): void {
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Length", String(bytes.length));
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${fileName.replace(/[^A-Za-z0-9._-]/g, "_")}"`,
  );
  res.end(bytes);
}

/** /api/v1/purchase-orders — purchase orders with approval, PDF and share link (PUR-03). */
export const purchaseOrdersRouter: Router = Router();

const listSchemas = { query: purchaseOrderListQuerySchema };
purchaseOrdersRouter.get(
  "/",
  requireAuth(),
  requirePermission("po.view"),
  optionalBranch(),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total } = await ordersService.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createSchemas = { body: createPurchaseOrderBodySchema };
purchaseOrdersRouter.post(
  "/",
  requireAuth(),
  requirePermission("po.create"),
  requireBranch(),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { order, created } = await ordersService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: order });
  },
);

const idSchemas = { params: idParamSchema };
purchaseOrdersRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("po.view"),
  optionalBranch(),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await ordersService.get(authedCtx(req), params.id) });
  },
);

const updateSchemas = { params: idParamSchema, body: updatePurchaseOrderBodySchema };
purchaseOrdersRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("po.create"),
  optionalBranch(),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await ordersService.update(authedCtx(req), params.id, body) });
  },
);

purchaseOrdersRouter.delete(
  "/:id",
  requireAuth(),
  requirePermission("po.create"),
  optionalBranch(),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    await ordersService.remove(authedCtx(req), params.id);
    res.status(204).end();
  },
);

const approveSchemas = { params: idParamSchema, body: approvePurchaseOrderBodySchema };
purchaseOrdersRouter.post(
  "/:id/approve",
  requireAuth(),
  requirePermission("po.approve"),
  optionalBranch(),
  validate(approveSchemas),
  async (req, res) => {
    const { params, body } = input(req, approveSchemas);
    res.json({ data: await ordersService.approve(authedCtx(req), params.id, body) });
  },
);

const reasonSchemas = { params: idParamSchema, body: documentReasonBodySchema };
purchaseOrdersRouter.post(
  "/:id/cancel",
  requireAuth(),
  requirePermission("po.cancel"),
  optionalBranch(),
  validate(reasonSchemas),
  async (req, res) => {
    const { params, body } = input(req, reasonSchemas);
    res.json({ data: await ordersService.cancel(authedCtx(req), params.id, body.reason) });
  },
);

purchaseOrdersRouter.post(
  "/:id/close",
  requireAuth(),
  requirePermission("po.cancel"),
  optionalBranch(),
  validate(reasonSchemas),
  async (req, res) => {
    const { params, body } = input(req, reasonSchemas);
    res.json({ data: await ordersService.close(authedCtx(req), params.id, body.reason) });
  },
);

purchaseOrdersRouter.get(
  "/:id/pdf",
  requireAuth(),
  requirePermission("po.view"),
  optionalBranch(),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    const document = await ordersService.documentFor(authedCtx(req), params.id);
    sendPdf(res, await renderPurchaseOrderPdf(document), ordersService.pdfFileName(document));
  },
);

const shareSchemas = { params: idParamSchema, body: shareLinkBodySchema };
purchaseOrdersRouter.post(
  "/:id/share",
  requireAuth(),
  requirePermission("po.share"),
  optionalBranch(),
  validate(shareSchemas),
  async (req, res) => {
    const { params, body } = input(req, shareSchemas);
    res
      .status(201)
      .json({ data: await ordersService.share(authedCtx(req), params.id, body.validDays) });
  },
);

purchaseOrdersRouter.delete(
  "/:id/share",
  requireAuth(),
  requirePermission("po.share"),
  optionalBranch(),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    await ordersService.revokeShare(authedCtx(req), params.id);
    res.status(204).end();
  },
);

/**
 * /api/v1/public/purchase-orders — the share link a supplier opens without an account (PUR-03).
 * PUBLIC (docs/06-security.md §3): the unguessable token is the credential; rate-limited per
 * network address; unknown, expired and revoked links all answer 404.
 */
export const publicPurchaseOrdersRouter: Router = Router();

const tokenSchemas = { params: shareTokenParamSchema };
/** Validates the token like `validate()`, but a malformed link is as unknown as any other. */
const tokenParam: RequestHandler = (req, _res, next) => {
  const parsed = shareTokenParamSchema.safeParse(req.params);
  if (!parsed.success) throw notFound("Purchase order");
  req.parsed = { params: parsed.data };
  next();
};
publicPurchaseOrdersRouter.get("/:token", shareLinkLimiter, tokenParam, async (req, res) => {
  const { params } = input(req, tokenSchemas);
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.json({ data: await ordersService.publicOrder(ctx(req), params.token) });
});

publicPurchaseOrdersRouter.get("/:token/pdf", shareLinkLimiter, tokenParam, async (req, res) => {
  const { params } = input(req, tokenSchemas);
  const document = await ordersService.publicOrder(ctx(req), params.token);
  res.setHeader("Referrer-Policy", "no-referrer");
  sendPdf(res, await renderPurchaseOrderPdf(document), ordersService.pdfFileName(document));
});
