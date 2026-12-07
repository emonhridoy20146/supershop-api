import { cashFlowStatementQuerySchema, cashForecastQuerySchema } from "@supershop/shared";
import { Router } from "express";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as cashFlow from "./cash-flow.service";

/**
 * /api/v1/cash-flow — the cash-flow statement and the cash forecast (FIN-07; D-180), within the
 * caller's branches.
 */
export const cashFlowRouter: Router = Router();
cashFlowRouter.use(requireAuth());

const statementSchemas = { query: cashFlowStatementQuerySchema };
cashFlowRouter.get(
  "/statement",
  requirePermission("report.accounting"),
  validate(statementSchemas),
  async (req, res) => {
    const { query } = input(req, statementSchemas);
    res.json({ data: await cashFlow.statement(authedCtx(req), query) });
  },
);

const forecastSchemas = { query: cashForecastQuerySchema };
cashFlowRouter.get(
  "/forecast",
  requirePermission("report.accounting"),
  validate(forecastSchemas),
  async (req, res) => {
    const { query } = input(req, forecastSchemas);
    res.json({ data: await cashFlow.forecast(authedCtx(req), query) });
  },
);
