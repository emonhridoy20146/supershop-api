import {
  budgetQuerySchema,
  budgetVsActualQuerySchema,
  costCentreListQuerySchema,
  createCostCentreBodySchema,
  createPettyCashFloatBodySchema,
  idParamSchema,
  pettyCashEntryBodySchema,
  pettyCashEntryListQuerySchema,
  setBudgetsBodySchema,
  updateCostCentreBodySchema,
  updatePettyCashFloatBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAnyPermission, requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as budgets from "./budgets.service";
import * as pettyCash from "./petty-cash.service";

const idSchemas = { params: idParamSchema };

/** /api/v1/cost-centres — departments on journal lines (FIN-05). */
export const costCentresRouter: Router = Router();
costCentresRouter.use(requireAuth());

const ccListSchemas = { query: costCentreListQuerySchema };
costCentresRouter.get(
  "/",
  requireAnyPermission("account.view", "cost_centre.manage"),
  validate(ccListSchemas),
  async (req, res) => {
    const { query } = input(req, ccListSchemas);
    res.json({ data: await budgets.listCostCentres(authedCtx(req), query) });
  },
);

const ccCreateSchemas = { body: createCostCentreBodySchema };
costCentresRouter.post(
  "/",
  requirePermission("cost_centre.manage"),
  validate(ccCreateSchemas),
  async (req, res) => {
    const { body } = input(req, ccCreateSchemas);
    const { costCentre, created } = await budgets.createCostCentre(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: costCentre });
  },
);

costCentresRouter.get(
  "/:id",
  requireAnyPermission("account.view", "cost_centre.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await budgets.getCostCentre(authedCtx(req), params.id) });
  },
);

const ccUpdateSchemas = { params: idParamSchema, body: updateCostCentreBodySchema };
costCentresRouter.patch(
  "/:id",
  requirePermission("cost_centre.manage"),
  validate(ccUpdateSchemas),
  async (req, res) => {
    const { params, body } = input(req, ccUpdateSchemas);
    res.json({ data: await budgets.updateCostCentre(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/budgets — budgets per account, branch, cost centre and month (FIN-04). */
export const budgetsRouter: Router = Router();
budgetsRouter.use(requireAuth());

const budgetSchemas = { query: budgetQuerySchema };
budgetsRouter.get(
  "/",
  requirePermission("budget.view"),
  validate(budgetSchemas),
  async (req, res) => {
    const { query } = input(req, budgetSchemas);
    res.json({ data: await budgets.getBudgets(authedCtx(req), query) });
  },
);

const setSchemas = { body: setBudgetsBodySchema };
budgetsRouter.put(
  "/",
  requirePermission("budget.manage"),
  validate(setSchemas),
  async (req, res) => {
    const { body } = input(req, setSchemas);
    res.json({ data: await budgets.setBudgets(authedCtx(req), body) });
  },
);

const vsSchemas = { query: budgetVsActualQuerySchema };
budgetsRouter.get(
  "/vs-actual",
  requirePermission("budget.view"),
  validate(vsSchemas),
  async (req, res) => {
    const { query } = input(req, vsSchemas);
    res.json({ data: await budgets.budgetVsActual(authedCtx(req), query) });
  },
);

/** /api/v1/petty-cash — branch petty cash imprest (FIN-11). */
export const pettyCashRouter: Router = Router();
pettyCashRouter.use(requireAuth(), requirePermission("petty_cash.manage"));

pettyCashRouter.get("/", async (req, res) => {
  res.json({ data: await pettyCash.list(authedCtx(req)) });
});

const floatCreateSchemas = { body: createPettyCashFloatBodySchema };
pettyCashRouter.post("/", validate(floatCreateSchemas), async (req, res) => {
  const { body } = input(req, floatCreateSchemas);
  const { float, created } = await pettyCash.create(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: float });
});

pettyCashRouter.get("/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await pettyCash.get(authedCtx(req), params.id) });
});

const floatUpdateSchemas = { params: idParamSchema, body: updatePettyCashFloatBodySchema };
pettyCashRouter.patch("/:id", validate(floatUpdateSchemas), async (req, res) => {
  const { params, body } = input(req, floatUpdateSchemas);
  res.json({ data: await pettyCash.update(authedCtx(req), params.id, body) });
});

const entryListSchemas = { params: idParamSchema, query: pettyCashEntryListQuerySchema };
pettyCashRouter.get("/:id/entries", validate(entryListSchemas), async (req, res) => {
  const { params, query } = input(req, entryListSchemas);
  const { rows, total } = await pettyCash.entries(authedCtx(req), params.id, query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const entrySchemas = { params: idParamSchema, body: pettyCashEntryBodySchema };
pettyCashRouter.post("/:id/entries", validate(entrySchemas), async (req, res) => {
  const { params, body } = input(req, entrySchemas);
  const { entry, created } = await pettyCash.addEntry(authedCtx(req), params.id, body);
  res.status(created ? 201 : 200).json({ data: entry });
});
