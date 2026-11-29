import {
  categoryListQuerySchema,
  createCategoryBodySchema,
  idParamSchema,
  reasonBodySchema,
  updateCategoryBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as categoriesService from "./categories.service";

/** /api/v1/categories — the three-level category tree (CAT-01). */
export const categoriesRouter: Router = Router();

const listSchemas = { query: categoryListQuerySchema };
categoriesRouter.get(
  "/",
  requireAuth(),
  requirePermission("product.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await categoriesService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createSchemas = { body: createCategoryBodySchema };
categoriesRouter.post(
  "/",
  requireAuth(),
  requirePermission("category.manage"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { category, created } = await categoriesService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: category });
  },
);

const idSchemas = { params: idParamSchema };
categoriesRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("product.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await categoriesService.get(authedCtx(req), params.id) });
  },
);

const updateSchemas = { params: idParamSchema, body: updateCategoryBodySchema };
categoriesRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("category.manage"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await categoriesService.update(authedCtx(req), params.id, body) });
  },
);

const deactivateSchemas = { params: idParamSchema, body: reasonBodySchema };
categoriesRouter.post(
  "/:id/deactivate",
  requireAuth(),
  requirePermission("category.manage"),
  validate(deactivateSchemas),
  async (req, res) => {
    const { params, body } = input(req, deactivateSchemas);
    res.json({
      data: await categoriesService.setActive(authedCtx(req), params.id, false, body.reason),
    });
  },
);

categoriesRouter.post(
  "/:id/activate",
  requireAuth(),
  requirePermission("category.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await categoriesService.setActive(authedCtx(req), params.id, true, null) });
  },
);
