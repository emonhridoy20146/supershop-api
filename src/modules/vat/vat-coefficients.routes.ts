import {
  cancelVatCoefficientBodySchema,
  createVatCoefficientBodySchema,
  idParamSchema,
  submitVatCoefficientBodySchema,
  updateVatCoefficientBodySchema,
  vatCoefficientListQuerySchema,
  vatCoefficientPriceCheckQuerySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { sendPdf } from "../../lib/pdf";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as coefficients from "./vat-coefficients.service";

const idSchemas = { params: idParamSchema };

/** /api/v1/vat-coefficients — Mushak-4.3 input–output coefficient declarations (VAT-13). */
export const vatCoefficientsRouter: Router = Router();
vatCoefficientsRouter.use(requireAuth());

const listSchemas = { query: vatCoefficientListQuerySchema };
vatCoefficientsRouter.get(
  "/",
  requirePermission("vat.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total } = await coefficients.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const priceCheckSchemas = { query: vatCoefficientPriceCheckQuerySchema };
vatCoefficientsRouter.get(
  "/price-check",
  requirePermission("vat.view"),
  validate(priceCheckSchemas),
  async (req, res) => {
    const { query } = input(req, priceCheckSchemas);
    res.json({ data: await coefficients.priceCheck(authedCtx(req), query) });
  },
);

const createSchemas = { body: createVatCoefficientBodySchema };
vatCoefficientsRouter.post(
  "/",
  requirePermission("vat.adjust"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { coefficient, created } = await coefficients.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: coefficient });
  },
);

vatCoefficientsRouter.get(
  "/:id",
  requirePermission("vat.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await coefficients.get(authedCtx(req), params.id) });
  },
);

vatCoefficientsRouter.get(
  "/:id/pdf",
  requirePermission("vat.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    const file = await coefficients.pdf(authedCtx(req), params.id);
    sendPdf(res, file.bytes, file.fileName);
  },
);

const updateSchemas = { params: idParamSchema, body: updateVatCoefficientBodySchema };
vatCoefficientsRouter.put(
  "/:id",
  requirePermission("vat.adjust"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await coefficients.update(authedCtx(req), params.id, body) });
  },
);

const submitSchemas = { params: idParamSchema, body: submitVatCoefficientBodySchema };
vatCoefficientsRouter.post(
  "/:id/submit",
  requirePermission("vat.adjust"),
  validate(submitSchemas),
  async (req, res) => {
    const { params, body } = input(req, submitSchemas);
    res.json({ data: await coefficients.submit(authedCtx(req), params.id, body) });
  },
);

const cancelSchemas = { params: idParamSchema, body: cancelVatCoefficientBodySchema };
vatCoefficientsRouter.post(
  "/:id/cancel",
  requirePermission("vat.adjust"),
  validate(cancelSchemas),
  async (req, res) => {
    const { params, body } = input(req, cancelSchemas);
    res.json({ data: await coefficients.cancel(authedCtx(req), params.id, body) });
  },
);
