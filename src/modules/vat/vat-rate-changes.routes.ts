import {
  approveVatRateChangeBodySchema,
  createVatRateChangeBodySchema,
  idParamSchema,
  rejectVatRateChangeBodySchema,
  vatRateChangeListQuerySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAnyPermission, requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as changes from "./vat-rate-changes.service";

const idSchemas = { params: idParamSchema };

/** /api/v1/vat-rate-changes — jointly approved product VAT-rate changes (AUTH-16, D-189). */
export const vatRateChangesRouter: Router = Router();
vatRateChangesRouter.use(requireAuth());

const listSchemas = { query: vatRateChangeListQuerySchema };
vatRateChangesRouter.get(
  "/",
  requireAnyPermission("product.view", "vat.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await changes.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

vatRateChangesRouter.get(
  "/:id",
  requireAnyPermission("product.view", "vat.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await changes.get(authedCtx(req), params.id) });
  },
);

const createSchemas = { body: createVatRateChangeBodySchema };
vatRateChangesRouter.post(
  "/",
  requirePermission("product.update"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { change, created } = await changes.request(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: change });
  },
);

const approveSchemas = { params: idParamSchema, body: approveVatRateChangeBodySchema };
vatRateChangesRouter.post(
  "/:id/approve",
  requireAnyPermission("vat_rate.approve_vat", "vat_rate.approve_finance"),
  validate(approveSchemas),
  async (req, res) => {
    const { params, body } = input(req, approveSchemas);
    res.json({ data: await changes.approve(authedCtx(req), params.id, body.as) });
  },
);

const rejectSchemas = { params: idParamSchema, body: rejectVatRateChangeBodySchema };
vatRateChangesRouter.post(
  "/:id/reject",
  requireAnyPermission("vat_rate.approve_vat", "vat_rate.approve_finance"),
  validate(rejectSchemas),
  async (req, res) => {
    const { params, body } = input(req, rejectSchemas);
    res.json({ data: await changes.reject(authedCtx(req), params.id, body.reason) });
  },
);

vatRateChangesRouter.post(
  "/:id/cancel",
  requirePermission("product.update"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await changes.cancel(authedCtx(req), params.id) });
  },
);
