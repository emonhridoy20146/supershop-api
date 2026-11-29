import {
  createPriceGroupBodySchema,
  idParamSchema,
  priceGroupListQuerySchema,
  priceGroupPricesQuerySchema,
  priceGroupRegionsBodySchema,
  updatePriceGroupBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as groupsService from "./price-groups.service";

/** /api/v1/price-groups — zone prices over regions (PRC-12). Prices change via /price-changes. */
export const priceGroupsRouter: Router = Router();

const listSchemas = { query: priceGroupListQuerySchema };
priceGroupsRouter.get(
  "/",
  requireAuth(),
  requirePermission("product.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await groupsService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createSchemas = { body: createPriceGroupBodySchema };
priceGroupsRouter.post(
  "/",
  requireAuth(),
  requirePermission("product.price.update"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { group, created } = await groupsService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: group });
  },
);

const idSchemas = { params: idParamSchema };
priceGroupsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("product.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await groupsService.get(authedCtx(req), params.id) });
  },
);

const updateSchemas = { params: idParamSchema, body: updatePriceGroupBodySchema };
priceGroupsRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("product.price.update"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await groupsService.update(authedCtx(req), params.id, body) });
  },
);

for (const [path, isActive] of [
  ["deactivate", false],
  ["activate", true],
] as const) {
  priceGroupsRouter.post(
    `/:id/${path}`,
    requireAuth(),
    requirePermission("product.price.update"),
    validate(idSchemas),
    async (req, res) => {
      const { params } = input(req, idSchemas);
      res.json({ data: await groupsService.setActive(authedCtx(req), params.id, isActive) });
    },
  );
}

const regionsSchemas = { params: idParamSchema, body: priceGroupRegionsBodySchema };
priceGroupsRouter.put(
  "/:id/regions",
  requireAuth(),
  requirePermission("product.price.update"),
  validate(regionsSchemas),
  async (req, res) => {
    const { params, body } = input(req, regionsSchemas);
    res.json({ data: await groupsService.setRegions(authedCtx(req), params.id, body.regionIds) });
  },
);

const pricesSchemas = { params: idParamSchema, query: priceGroupPricesQuerySchema };
priceGroupsRouter.get(
  "/:id/prices",
  requireAuth(),
  requirePermission("product.view"),
  validate(pricesSchemas),
  async (req, res) => {
    const { params, query } = input(req, pricesSchemas);
    const result = await groupsService.prices(authedCtx(req), params.id, query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);
