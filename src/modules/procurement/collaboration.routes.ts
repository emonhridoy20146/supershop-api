import {
  asnListQuerySchema,
  createSupplierDocumentBodySchema,
  idParamSchema,
  reasonBodySchema,
  receiveAsnBodySchema,
  supplierDocumentListQuerySchema,
} from "@supershop/shared";
import { Router } from "express";
import { z } from "zod";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as asns from "./asns.service";
import * as documents from "./supplier-documents.service";

const idSchemas = { params: idParamSchema };

/** /api/v1/asns — advance shipping notices from suppliers, and receiving against them (SRM-07). */
export const asnsRouter: Router = Router();

const listSchemas = { query: asnListQuerySchema };
asnsRouter.get(
  "/",
  requireAuth(),
  requirePermission("grn.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await asns.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

asnsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("grn.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await asns.get(authedCtx(req), params.id) });
  },
);

const receiveSchemas = { params: idParamSchema, body: receiveAsnBodySchema };
asnsRouter.post(
  "/:id/receive",
  requireAuth(),
  requirePermission("grn.create"),
  validate(receiveSchemas),
  async (req, res) => {
    const { params, body } = input(req, receiveSchemas);
    res.status(201).json({ data: await asns.receive(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/supplier-documents — suppliers' licences, certificates and agreements (SRM-10). */
export const supplierDocumentsRouter: Router = Router();

const documentListSchemas = {
  query: supplierDocumentListQuerySchema.extend({ supplierId: idParamSchema.shape.id }),
};
supplierDocumentsRouter.get(
  "/",
  requireAuth(),
  requirePermission("supplier.view"),
  validate(documentListSchemas),
  async (req, res) => {
    const { query } = input(req, documentListSchemas);
    res.json({ data: await documents.list(query.supplierId, query.status, query.state) });
  },
);

const addSchemas = {
  params: z.strictObject({ supplierId: idParamSchema.shape.id }),
  body: createSupplierDocumentBodySchema,
};
supplierDocumentsRouter.post(
  "/suppliers/:supplierId",
  requireAuth(),
  requirePermission("supplier.manage"),
  validate(addSchemas),
  async (req, res) => {
    const { params, body } = input(req, addSchemas);
    const { document, created } = await documents.add(authedCtx(req), params.supplierId, body);
    res.status(created ? 201 : 200).json({ data: document });
  },
);

const deactivateSchemas = { params: idParamSchema, body: reasonBodySchema };
supplierDocumentsRouter.post(
  "/:id/deactivate",
  requireAuth(),
  requirePermission("supplier.manage"),
  validate(deactivateSchemas),
  async (req, res) => {
    const { params, body } = input(req, deactivateSchemas);
    res.json({ data: await documents.deactivate(authedCtx(req), params.id, body.reason) });
  },
);
