import {
  createPromotionFunderBodySchema,
  idParamSchema,
  promotionFunderListQuerySchema,
  updatePromotionFunderBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as funders from "./promotion-funders.service";

/** /api/v1/promotion-funders — banks and MFS providers that fund promotions (PRC-15, D-191). */
export const promotionFundersRouter: Router = Router();
promotionFundersRouter.use(requireAuth());

const idSchemas = { params: idParamSchema };
const listSchemas = { query: promotionFunderListQuerySchema };
promotionFundersRouter.get(
  "/",
  requirePermission("promotion.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await funders.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

promotionFundersRouter.get(
  "/:id",
  requirePermission("promotion.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await funders.get(authedCtx(req), params.id) });
  },
);

const createSchemas = { body: createPromotionFunderBodySchema };
promotionFundersRouter.post(
  "/",
  requirePermission("promotion_funder.manage"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { funder, created } = await funders.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: funder });
  },
);

const updateSchemas = { params: idParamSchema, body: updatePromotionFunderBodySchema };
promotionFundersRouter.patch(
  "/:id",
  requirePermission("promotion_funder.manage"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await funders.update(authedCtx(req), params.id, body) });
  },
);
