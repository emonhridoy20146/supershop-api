import {
  brandListQuerySchema,
  createBrandBodySchema,
  idParamSchema,
  reasonBodySchema,
  updateBrandBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as brandsService from "./brands.service";

/** /api/v1/brands — brands of the catalog (CAT-01). */
export const brandsRouter: Router = Router();

const listSchemas = { query: brandListQuerySchema };
brandsRouter.get(
  "/",
  requireAuth(),
  requirePermission("product.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await brandsService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createSchemas = { body: createBrandBodySchema };
brandsRouter.post(
  "/",
  requireAuth(),
  requirePermission("brand.manage"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { brand, created } = await brandsService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: brand });
  },
);

const idSchemas = { params: idParamSchema };
brandsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("product.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await brandsService.get(authedCtx(req), params.id) });
  },
);

const updateSchemas = { params: idParamSchema, body: updateBrandBodySchema };
brandsRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("brand.manage"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await brandsService.update(authedCtx(req), params.id, body) });
  },
);

const deactivateSchemas = { params: idParamSchema, body: reasonBodySchema };
brandsRouter.post(
  "/:id/deactivate",
  requireAuth(),
  requirePermission("brand.manage"),
  validate(deactivateSchemas),
  async (req, res) => {
    const { params, body } = input(req, deactivateSchemas);
    res.json({
      data: await brandsService.setActive(authedCtx(req), params.id, false, body.reason),
    });
  },
);

brandsRouter.post(
  "/:id/activate",
  requireAuth(),
  requirePermission("brand.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await brandsService.setActive(authedCtx(req), params.id, true, null) });
  },
);
