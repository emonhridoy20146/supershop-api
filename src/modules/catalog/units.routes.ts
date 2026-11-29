import {
  unitListQuerySchema,
  createUnitBodySchema,
  idParamSchema,
  reasonBodySchema,
  updateUnitBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as unitsService from "./units.service";

/** /api/v1/units — units of the catalog (CAT-01). */
export const unitsRouter: Router = Router();

const listSchemas = { query: unitListQuerySchema };
unitsRouter.get(
  "/",
  requireAuth(),
  requirePermission("product.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await unitsService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createSchemas = { body: createUnitBodySchema };
unitsRouter.post(
  "/",
  requireAuth(),
  requirePermission("unit.manage"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { unit, created } = await unitsService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: unit });
  },
);

const idSchemas = { params: idParamSchema };
unitsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("product.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await unitsService.get(authedCtx(req), params.id) });
  },
);

const updateSchemas = { params: idParamSchema, body: updateUnitBodySchema };
unitsRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("unit.manage"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await unitsService.update(authedCtx(req), params.id, body) });
  },
);

const deactivateSchemas = { params: idParamSchema, body: reasonBodySchema };
unitsRouter.post(
  "/:id/deactivate",
  requireAuth(),
  requirePermission("unit.manage"),
  validate(deactivateSchemas),
  async (req, res) => {
    const { params, body } = input(req, deactivateSchemas);
    res.json({
      data: await unitsService.setActive(authedCtx(req), params.id, false, body.reason),
    });
  },
);

unitsRouter.post(
  "/:id/activate",
  requireAuth(),
  requirePermission("unit.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await unitsService.setActive(authedCtx(req), params.id, true, null) });
  },
);
