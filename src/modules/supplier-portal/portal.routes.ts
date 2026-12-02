import {
  asnListQuerySchema,
  createAsnBodySchema,
  createSupplierDocumentBodySchema,
  idParamSchema,
  portalDateListQuerySchema,
  portalLedgerQuerySchema,
  portalPurchaseOrderListQuerySchema,
  portalStatementQuerySchema,
  reasonBodySchema,
  respondPurchaseOrderBodySchema,
  supplierDocumentListQuerySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { sendPdf } from "../../lib/pdf";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as collaboration from "./collaboration.service";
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

// Task 6.8 (D-136): answers, shipping notices and documents ----------------------------------

const respondSchemas = { params: idParamSchema, body: respondPurchaseOrderBodySchema };
supplierPortalRouter.post(
  "/purchase-orders/:id/respond",
  requirePermission("supplier_portal.respond"),
  validate(respondSchemas),
  async (req, res) => {
    const { params, body } = input(req, respondSchemas);
    await collaboration.respond(authedCtx(req), params.id, body);
    res.json({ data: await portal.order(authedCtx(req), params.id) });
  },
);

const asnListSchemas = {
  query: asnListQuerySchema.pick({
    page: true,
    pageSize: true,
    status: true,
    purchaseOrderId: true,
  }),
};
supplierPortalRouter.get("/asns", validate(asnListSchemas), async (req, res) => {
  const { query } = input(req, asnListSchemas);
  const { rows, total } = await collaboration.asns(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const createAsnSchemas = { body: createAsnBodySchema };
supplierPortalRouter.post(
  "/asns",
  requirePermission("supplier_portal.asn"),
  validate(createAsnSchemas),
  async (req, res) => {
    const { body } = input(req, createAsnSchemas);
    res.status(201).json({ data: await collaboration.createAsn(authedCtx(req), body) });
  },
);

const settlementListSchemas = { query: portalDateListQuerySchema };
supplierPortalRouter.get(
  "/consignment-settlements",
  validate(settlementListSchemas),
  async (req, res) => {
    const { query } = input(req, settlementListSchemas);
    const { rows, total } = await collaboration.consignmentSettlements(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

supplierPortalRouter.get("/consignment-settlements/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await collaboration.consignmentSettlement(authedCtx(req), params.id) });
});

supplierPortalRouter.get("/asns/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await collaboration.asn(authedCtx(req), params.id) });
});

const reasonSchemas = { params: idParamSchema, body: reasonBodySchema };
supplierPortalRouter.post(
  "/asns/:id/cancel",
  requirePermission("supplier_portal.asn"),
  validate(reasonSchemas),
  async (req, res) => {
    const { params, body } = input(req, reasonSchemas);
    res.json({ data: await collaboration.cancelAsn(authedCtx(req), params.id, body.reason) });
  },
);

const documentListSchemas = { query: supplierDocumentListQuerySchema };
supplierPortalRouter.get("/documents", validate(documentListSchemas), async (req, res) => {
  const { query } = input(req, documentListSchemas);
  res.json({ data: await collaboration.listDocuments(authedCtx(req), query) });
});

const addDocumentSchemas = { body: createSupplierDocumentBodySchema };
supplierPortalRouter.post(
  "/documents",
  requirePermission("supplier_portal.documents"),
  validate(addDocumentSchemas),
  async (req, res) => {
    const { body } = input(req, addDocumentSchemas);
    res.status(201).json({ data: await collaboration.addDocument(authedCtx(req), body) });
  },
);

supplierPortalRouter.get("/documents/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await collaboration.document(authedCtx(req), params.id) });
});

supplierPortalRouter.get("/documents/:id/content", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  const { file, bytes } = await collaboration.documentContent(authedCtx(req), params.id);
  res.setHeader("Content-Type", file.mime);
  res.setHeader("Content-Length", String(bytes.length));
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Content-Security-Policy", "default-src 'none'; img-src 'self'; sandbox");
  res.setHeader("Content-Disposition", "inline");
  res.end(bytes);
});

supplierPortalRouter.post(
  "/documents/:id/withdraw",
  requirePermission("supplier_portal.documents"),
  validate(reasonSchemas),
  async (req, res) => {
    const { params, body } = input(req, reasonSchemas);
    res.json({
      data: await collaboration.withdrawDocument(authedCtx(req), params.id, body.reason),
    });
  },
);
