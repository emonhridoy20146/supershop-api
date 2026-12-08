import {
  bulkPriceChangeBodySchema,
  createPriceChangeBodySchema,
  idParamSchema,
  priceChangeListQuerySchema,
  rejectPriceChangeBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as priceChangesService from "./price-changes.service";

/** /api/v1/price-changes — selling prices with history and schedule (PRC-01, PRC-02). */
export const priceChangesRouter: Router = Router();

const listSchemas = { query: priceChangeListQuerySchema };
priceChangesRouter.get(
  "/",
  requireAuth(),
  requirePermission("product.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await priceChangesService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createSchemas = { body: createPriceChangeBodySchema };
priceChangesRouter.post(
  "/",
  requireAuth(),
  requirePermission("product.price.update"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { change, created } = await priceChangesService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: change });
  },
);

const bulkSchemas = { body: bulkPriceChangeBodySchema };
priceChangesRouter.post(
  "/bulk",
  requireAuth(),
  requirePermission("product.price.update"),
  validate(bulkSchemas),
  async (req, res) => {
    const { body } = input(req, bulkSchemas);
    const { changes, created } = await priceChangesService.createBulk(authedCtx(req), body);
    res.status(created > 0 ? 201 : 200).json({ data: changes });
  },
);

const idSchemas = { params: idParamSchema };
priceChangesRouter.post(
  "/:id/cancel",
  requireAuth(),
  requirePermission("product.price.update"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await priceChangesService.cancel(authedCtx(req), params.id) });
  },
);

// AUTH-16 maker-checker (D-188): a second person approves or rejects a requested change.
priceChangesRouter.post(
  "/:id/approve",
  requireAuth(),
  requirePermission("product.price.approve"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await priceChangesService.approve(authedCtx(req), params.id) });
  },
);

const rejectSchemas = { params: idParamSchema, body: rejectPriceChangeBodySchema };
priceChangesRouter.post(
  "/:id/reject",
  requireAuth(),
  requirePermission("product.price.approve"),
  validate(rejectSchemas),
  async (req, res) => {
    const { params, body } = input(req, rejectSchemas);
    res.json({ data: await priceChangesService.reject(authedCtx(req), params.id, body.reason) });
  },
);
