import {
  idParamSchema,
  portalDateListQuerySchema,
  portalLedgerQuerySchema,
  portalPurchaseOrderListQuerySchema,
  portalStatementQuerySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { sendPdf } from "../../lib/pdf";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as portal from "./portal.service";

/**
 * /api/v1/supplier-portal — a supplier user's own orders, receipts, returns, payments, ledger
 * and (when shared) stock and sales (SUP-01…06). Supplier accounts only (`supplier_portal.access`);
 * the supplier is taken from the session, never from the request.
 */
export const supplierPortalRouter: Router = Router();
supplierPortalRouter.use(requireAuth(), requirePermission("supplier_portal.access"));

supplierPortalRouter.get("/me", async (req, res) => {
  res.json({ data: await portal.me(authedCtx(req)) });
});

supplierPortalRouter.get("/dashboard", async (req, res) => {
  res.json({ data: await portal.dashboard(authedCtx(req)) });
});

const orderListSchemas = { query: portalPurchaseOrderListQuerySchema };
supplierPortalRouter.get("/purchase-orders", validate(orderListSchemas), async (req, res) => {
  const { query } = input(req, orderListSchemas);
  const { rows, total } = await portal.orders(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const idSchemas = { params: idParamSchema };
supplierPortalRouter.get("/purchase-orders/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await portal.order(authedCtx(req), params.id) });
});

supplierPortalRouter.get("/purchase-orders/:id/pdf", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  const { bytes, fileName } = await portal.orderPdf(authedCtx(req), params.id);
  sendPdf(res, bytes, fileName);
});

const dateListSchemas = { query: portalDateListQuerySchema };
supplierPortalRouter.get("/goods-receipts", validate(dateListSchemas), async (req, res) => {
  const { query } = input(req, dateListSchemas);
  const { rows, total } = await portal.receipts(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

supplierPortalRouter.get("/goods-receipts/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await portal.receipt(authedCtx(req), params.id) });
});

supplierPortalRouter.get("/purchase-returns", validate(dateListSchemas), async (req, res) => {
  const { query } = input(req, dateListSchemas);
  const { rows, total } = await portal.returns(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

supplierPortalRouter.get("/purchase-returns/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await portal.returnDoc(authedCtx(req), params.id) });
});

supplierPortalRouter.get("/payments", validate(dateListSchemas), async (req, res) => {
  const { query } = input(req, dateListSchemas);
  const { rows, total } = await portal.payments(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const ledgerSchemas = { query: portalLedgerQuerySchema };
supplierPortalRouter.get("/ledger", validate(ledgerSchemas), async (req, res) => {
  const { query } = input(req, ledgerSchemas);
  const { ledger, total } = await portal.ledger(authedCtx(req), query);
  res.json({ data: ledger, meta: listMeta(query, total) });
});

const statementSchemas = { query: portalStatementQuerySchema };
supplierPortalRouter.get("/statement", validate(statementSchemas), async (req, res) => {
  const { query } = input(req, statementSchemas);
  const file = await portal.statement(authedCtx(req), query);
  if (file.contentType === "application/pdf") {
    sendPdf(res, file.bytes, file.fileName);
    return;
  }
  res.setHeader("Content-Type", file.contentType);
  res.setHeader("Content-Length", String(file.bytes.length));
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Content-Disposition", `attachment; filename="${file.fileName}"`);
  res.end(file.bytes);
});

supplierPortalRouter.get("/products", async (req, res) => {
  res.json({ data: await portal.products(authedCtx(req)) });
});
