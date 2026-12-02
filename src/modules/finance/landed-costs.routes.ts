import {
  createLandedCostBodySchema,
  idParamSchema,
  landedCostListQuerySchema,
  previewLandedCostBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as landedCosts from "./landed-costs.service";

/** /api/v1/landed-costs — charges spread over posted goods receipts (FIN-01). */
export const landedCostsRouter: Router = Router();
landedCostsRouter.use(requireAuth(), requirePermission("landed_cost.manage"));

const listSchemas = { query: landedCostListQuerySchema };
landedCostsRouter.get("/", validate(listSchemas), async (req, res) => {
  const { query } = input(req, listSchemas);
  const { rows, total } = await landedCosts.list(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const previewSchemas = { body: previewLandedCostBodySchema };
landedCostsRouter.post("/preview", validate(previewSchemas), async (req, res) => {
  const { body } = input(req, previewSchemas);
  res.json({ data: await landedCosts.preview(authedCtx(req), body) });
});

const createSchemas = { body: createLandedCostBodySchema };
landedCostsRouter.post("/", validate(createSchemas), async (req, res) => {
  const { body } = input(req, createSchemas);
  const { landedCost, created } = await landedCosts.create(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: landedCost });
});

const idSchemas = { params: idParamSchema };
landedCostsRouter.get("/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await landedCosts.get(authedCtx(req), params.id) });
});
