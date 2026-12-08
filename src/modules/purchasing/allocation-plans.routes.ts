import {
  allocationPlanListQuerySchema,
  allocationSuggestQuerySchema,
  createAllocationPlanBodySchema,
  idParamSchema,
  updateAllocationPlanBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as plans from "./allocation-plans.service";

/** /api/v1/allocation-plans — the buyer's push to branches (PUR-15, D-194). */
export const allocationPlansRouter: Router = Router();
allocationPlansRouter.use(requireAuth());

const suggestSchemas = { query: allocationSuggestQuerySchema };
allocationPlansRouter.get(
  "/suggest",
  requirePermission("allocation.manage"),
  validate(suggestSchemas),
  async (req, res) => {
    const { query } = input(req, suggestSchemas);
    res.json({ data: await plans.suggest(authedCtx(req), query) });
  },
);

const listSchemas = { query: allocationPlanListQuerySchema };
allocationPlansRouter.get(
  "/",
  requirePermission("po.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await plans.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const idSchemas = { params: idParamSchema };
allocationPlansRouter.get(
  "/:id",
  requirePermission("po.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await plans.get(authedCtx(req), params.id) });
  },
);

const createSchemas = { body: createAllocationPlanBodySchema };
allocationPlansRouter.post(
  "/",
  requirePermission("allocation.manage"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { plan, created } = await plans.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: plan });
  },
);

const updateSchemas = { params: idParamSchema, body: updateAllocationPlanBodySchema };
allocationPlansRouter.patch(
  "/:id",
  requirePermission("allocation.manage"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await plans.update(authedCtx(req), params.id, body) });
  },
);

allocationPlansRouter.post(
  "/:id/release",
  requirePermission("allocation.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await plans.release(authedCtx(req), params.id) });
  },
);

allocationPlansRouter.post(
  "/:id/cancel",
  requirePermission("allocation.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await plans.cancel(authedCtx(req), params.id) });
  },
);
