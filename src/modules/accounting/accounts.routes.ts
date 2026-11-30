import {
  createAccountBodySchema,
  idParamSchema,
  trialBalanceQuerySchema,
  updateAccountBodySchema,
  updatePeriodBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as accountsService from "./accounts.service";

/** /api/v1/accounts — the chart of accounts (ACC-01) and the trial balance (ACC-06). */
export const accountsRouter: Router = Router();

accountsRouter.get("/", requireAuth(), requirePermission("account.view"), async (req, res) => {
  res.json({ data: await accountsService.list(authedCtx(req)) });
});

const tbSchemas = { query: trialBalanceQuerySchema };
accountsRouter.get(
  "/trial-balance",
  requireAuth(),
  requirePermission("account.view"),
  validate(tbSchemas),
  async (req, res) => {
    const { query } = input(req, tbSchemas);
    res.json({ data: await accountsService.trialBalance(authedCtx(req), query) });
  },
);

const createSchemas = { body: createAccountBodySchema };
accountsRouter.post(
  "/",
  requireAuth(),
  requirePermission("account.manage"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { account, created } = await accountsService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: account });
  },
);

const updateSchemas = { params: idParamSchema, body: updateAccountBodySchema };
accountsRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("account.manage"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await accountsService.update(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/accounting-period — the fiscal year and the period lock date (ORG-09, ACC-07). */
export const accountingPeriodRouter: Router = Router();

const periodSchemas = { body: updatePeriodBodySchema };
accountingPeriodRouter.patch(
  "/",
  requireAuth(),
  requirePermission("period_lock.update"),
  validate(periodSchemas),
  async (req, res) => {
    const { body } = input(req, periodSchemas);
    res.json({ data: await accountsService.updatePeriod(authedCtx(req), body) });
  },
);
