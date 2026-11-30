import {
  createGovernmentPriceBodySchema,
  governmentPriceListQuerySchema,
  idParamSchema,
  priceListQuerySchema,
  purchaseLimitBodySchema,
  purchaseLimitListQuerySchema,
  purchaseLimitScopeQuerySchema,
  textSchema,
} from "@supershop/shared";
import { Router } from "express";
import { z } from "zod";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAnyPermission, requireAuth, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import * as controlsService from "./price-controls.service";
import * as priceListService from "./price-list.service";

/** /api/v1/government-prices — government-fixed maximum prices (PRC-10). */
export const governmentPricesRouter: Router = Router();

const listSchemas = { query: governmentPriceListQuerySchema };
governmentPricesRouter.get(
  "/",
  requireAuth(),
  requireAnyPermission("product.view", "promotion.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await controlsService.listGovernmentPrices(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createSchemas = { body: createGovernmentPriceBodySchema };
governmentPricesRouter.post(
  "/",
  requireAuth(),
  requirePermission("product.price.update"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { price, created } = await controlsService.createGovernmentPrice(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: price });
  },
);

const deactivateSchemas = {
  params: idParamSchema,
  body: z.strictObject({ reason: textSchema(300) }),
};
governmentPricesRouter.post(
  "/:id/deactivate",
  requireAuth(),
  requirePermission("product.price.update"),
  validate(deactivateSchemas),
  async (req, res) => {
    const { params, body } = input(req, deactivateSchemas);
    res.json({
      data: await controlsService.deactivateGovernmentPrice(authedCtx(req), params.id, body.reason),
    });
  },
);

/** /api/v1/purchase-limits — per-customer limits during shortages (PRC-20). */
export const purchaseLimitsRouter: Router = Router();

const limitListSchemas = { query: purchaseLimitListQuerySchema };
purchaseLimitsRouter.get(
  "/",
  requireAuth(),
  requireAnyPermission("product.view", "promotion.view"),
  validate(limitListSchemas),
  async (req, res) => {
    const { query } = input(req, limitListSchemas);
    const result = await controlsService.listLimits(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const setSchemas = {
  params: z.strictObject({ variantId: idParamSchema.shape.id }),
  query: purchaseLimitScopeQuerySchema,
  body: purchaseLimitBodySchema,
};
/** `PUT /purchase-limits/:variantId?branchId=` — omit the branch for every branch. */
purchaseLimitsRouter.put(
  "/:variantId",
  requireAuth(),
  requirePermission("promotion.manage"),
  validate(setSchemas),
  async (req, res) => {
    const { params, query, body } = input(req, setSchemas);
    res.json({
      data: await controlsService.setLimit(
        authedCtx(req),
        params.variantId,
        query.branchId ?? null,
        body,
      ),
    });
  },
);

/** /api/v1/price-list — the branch's printable price list (PRC-11). */
export const priceListRouter: Router = Router();

const priceListSchemas = { query: priceListQuerySchema };
priceListRouter.get(
  "/",
  requireAuth(),
  requirePermission("product.view"),
  optionalBranch(),
  validate(priceListSchemas),
  async (req, res) => {
    const { query } = input(req, priceListSchemas);
    res.json({ data: await priceListService.priceList(authedCtx(req), query) });
  },
);
