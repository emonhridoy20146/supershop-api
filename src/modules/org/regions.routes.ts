import {
  createRegionBodySchema,
  idParamSchema,
  reasonBodySchema,
  regionListQuerySchema,
  updateRegionBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as regionsService from "./regions.service";

/** /api/v1/regions — regions/areas grouping branches (ORG-11). */
export const regionsRouter: Router = Router();

const listSchemas = { query: regionListQuerySchema };
regionsRouter.get(
  "/",
  requireAuth(),
  requirePermission("branch.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await regionsService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createSchemas = { body: createRegionBodySchema };
regionsRouter.post(
  "/",
  requireAuth(),
  requirePermission("branch.manage"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { region, created } = await regionsService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: region });
  },
);

const idSchemas = { params: idParamSchema };
regionsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("branch.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await regionsService.get(authedCtx(req), params.id) });
  },
);

const updateSchemas = { params: idParamSchema, body: updateRegionBodySchema };
regionsRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("branch.manage"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await regionsService.update(authedCtx(req), params.id, body) });
  },
);

const deactivateSchemas = { params: idParamSchema, body: reasonBodySchema };
regionsRouter.post(
  "/:id/deactivate",
  requireAuth(),
  requirePermission("branch.manage"),
  validate(deactivateSchemas),
  async (req, res) => {
    const { params, body } = input(req, deactivateSchemas);
    res.json({
      data: await regionsService.setActive(authedCtx(req), params.id, false, body.reason),
    });
  },
);

regionsRouter.post(
  "/:id/activate",
  requireAuth(),
  requirePermission("branch.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await regionsService.setActive(authedCtx(req), params.id, true, null) });
  },
);
