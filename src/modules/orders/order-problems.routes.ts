import {
  idParamSchema,
  orderProblemListQuerySchema,
  resolveOrderProblemBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as problems from "./order-problems.service";

/**
 * /api/v1/order-problems — customers' problem reports on delivered orders (ONL-24, D-207):
 * the review queue, one report, and the decision (approve with a remedy, or reject).
 */
export const orderProblemsRouter: Router = Router();
orderProblemsRouter.use(requireAuth());

const listSchemas = { query: orderProblemListQuerySchema };
orderProblemsRouter.get(
  "/",
  requirePermission("order.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total } = await problems.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const idSchemas = { params: idParamSchema };
orderProblemsRouter.get(
  "/:id",
  requirePermission("order.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await problems.get(authedCtx(req), params.id) });
  },
);

const resolveSchemas = { params: idParamSchema, body: resolveOrderProblemBodySchema };
orderProblemsRouter.post(
  "/:id/resolve",
  requirePermission("order.manage"),
  validate(resolveSchemas),
  async (req, res) => {
    const { params, body } = input(req, resolveSchemas);
    res.json({ data: await problems.resolve(authedCtx(req), params.id, body) });
  },
);
