import {
  billListQuerySchema,
  decideSupplierInvoiceBodySchema,
  idParamSchema,
  idSchema,
  submitSupplierInvoiceBodySchema,
  supplierInvoiceListQuerySchema,
} from "@supershop/shared";
import { Router } from "express";
import { z } from "zod";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { sendStoredFile } from "../../lib/send-file";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as bills from "./supplier-bills.service";

const idSchemas = { params: idParamSchema };

/** /api/v1/supplier-invoices — suppliers' invoices against posted receipts (SUP-17). */
export const supplierInvoicesRouter: Router = Router();
supplierInvoicesRouter.use(requireAuth());

const listSchemas = { query: supplierInvoiceListQuerySchema };
supplierInvoicesRouter.get(
  "/",
  requirePermission("grn.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total } = await bills.listInvoices(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const recordSchemas = { body: submitSupplierInvoiceBodySchema };
supplierInvoicesRouter.post(
  "/",
  requirePermission("supplier_payment.create"),
  validate(recordSchemas),
  async (req, res) => {
    const { body } = input(req, recordSchemas);
    const { invoice, created } = await bills.recordInvoice(authedCtx(req), null, body, "staff");
    res.status(created ? 201 : 200).json({ data: invoice });
  },
);

supplierInvoicesRouter.get(
  "/:id",
  requirePermission("grn.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await bills.getInvoice(authedCtx(req), params.id) });
  },
);

supplierInvoicesRouter.get(
  "/:id/file",
  requirePermission("grn.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    const { file, bytes } = await bills.staffInvoiceFile(authedCtx(req), params.id);
    sendStoredFile(res, file, bytes);
  },
);

const decideSchemas = { params: idParamSchema, body: decideSupplierInvoiceBodySchema };
supplierInvoicesRouter.post(
  "/:id/decide",
  requirePermission("supplier_payment.create"),
  validate(decideSchemas),
  async (req, res) => {
    const { params, body } = input(req, decideSchemas);
    res.json({ data: await bills.decideInvoice(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/supplier-bills — bills with three-way match, ageing and expected payment (SUP-08). */
export const supplierBillsRouter: Router = Router();
supplierBillsRouter.use(requireAuth());

const billSchemas = { query: billListQuerySchema };
supplierBillsRouter.get(
  "/",
  requirePermission("supplier_payment.view"),
  validate(billSchemas),
  async (req, res) => {
    const { query } = input(req, billSchemas);
    const { rows, total } = await bills.bills(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const ageingSchemas = {
  query: z.strictObject({ supplierId: idSchema.optional(), branchId: idSchema.optional() }),
};
supplierBillsRouter.get(
  "/ageing",
  requirePermission("supplier_payment.view"),
  validate(ageingSchemas),
  async (req, res) => {
    const { query } = input(req, ageingSchemas);
    res.json({ data: await bills.supplierAgeing(authedCtx(req), query) });
  },
);

/** SUP-07: the receiving outcome of a posted receipt. */
supplierBillsRouter.get(
  "/receipts/:id/outcome",
  requirePermission("grn.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await bills.outcome(authedCtx(req), params.id) });
  },
);
