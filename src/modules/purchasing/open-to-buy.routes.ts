import {
  createOtbBudgetBodySchema,
  idParamSchema,
  otbBudgetListQuerySchema,
  updateOtbBudgetBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as budgets from "./open-to-buy.service";

/** /api/v1/otb-budgets — open-to-buy budgets (PUR-15, D-194). */
export const otbBudgetsRouter: Router = Router();
otbBudgetsRouter.use(requireAuth());

const listSchemas = { query: otbBudgetListQuerySchema };
otbBudgetsRouter.get("/", requirePermission("po.view"), validate(listSchemas), async (req, res) => {
  const { query } = input(req, listSchemas);
  const result = await budgets.list(authedCtx(req), query);
  res.json({ data: result.rows, meta: listMeta(query, result.total) });
});

const idSchemas = { params: idParamSchema };
otbBudgetsRouter.get(
  "/:id",
  requirePermission("po.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await budgets.get(authedCtx(req), params.id) });
  },
);

const createSchemas = { body: createOtbBudgetBodySchema };
otbBudgetsRouter.post(
  "/",
  requirePermission("otb.manage"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { budget, created } = await budgets.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: budget });
  },
);

const updateSchemas = { params: idParamSchema, body: updateOtbBudgetBodySchema };
otbBudgetsRouter.patch(
  "/:id",
  requirePermission("otb.manage"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await budgets.update(authedCtx(req), params.id, body) });
  },
);
