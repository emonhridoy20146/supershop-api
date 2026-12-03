import {
  cancelProductionOrderBodySchema,
  completeProductionOrderBodySchema,
  createProductionOrderBodySchema,
  createProductionPlanBodySchema,
  createRecipeBodySchema,
  idParamSchema,
  productionOrderListQuerySchema,
  productionSheetQuerySchema,
  productionSuggestionQuerySchema,
  productionVarianceQuerySchema,
  recipeCostingQuerySchema,
  recipeListQuerySchema,
  recipeVatCoefficientBodySchema,
  retireRecipeBodySchema,
  reviseRecipeBodySchema,
  updateRecipeBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as production from "./production.service";

const idSchemas = { params: idParamSchema };
const view = requirePermission("production.view");
const run = requirePermission("production.run");
const manage = requirePermission("production.manage");

/** /api/v1/recipes — recipes (bills of materials) for in-house production (PRD-01). */
export const recipesRouter: Router = Router();
recipesRouter.use(requireAuth());

const recipeListSchemas = { query: recipeListQuerySchema };
recipesRouter.get("/", view, validate(recipeListSchemas), async (req, res) => {
  const { query } = input(req, recipeListSchemas);
  const { rows, total } = await production.listRecipes(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const createRecipeSchemas = { body: createRecipeBodySchema };
recipesRouter.post("/", manage, validate(createRecipeSchemas), async (req, res) => {
  const { body } = input(req, createRecipeSchemas);
  const { recipe, created } = await production.createRecipe(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: recipe });
});

recipesRouter.get("/:id", view, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await production.getRecipe(authedCtx(req), params.id) });
});

const updateRecipeSchemas = { params: idParamSchema, body: updateRecipeBodySchema };
recipesRouter.put("/:id", manage, validate(updateRecipeSchemas), async (req, res) => {
  const { params, body } = input(req, updateRecipeSchemas);
  res.json({ data: await production.updateRecipe(authedCtx(req), params.id, body) });
});

recipesRouter.post("/:id/activate", manage, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await production.activateRecipe(authedCtx(req), params.id) });
});

const reviseSchemas = { params: idParamSchema, body: reviseRecipeBodySchema };
recipesRouter.post("/:id/revise", manage, validate(reviseSchemas), async (req, res) => {
  const { params, body } = input(req, reviseSchemas);
  const { recipe, created } = await production.reviseRecipe(authedCtx(req), params.id, body);
  res.status(created ? 201 : 200).json({ data: recipe });
});

const retireSchemas = { params: idParamSchema, body: retireRecipeBodySchema };
recipesRouter.post("/:id/retire", manage, validate(retireSchemas), async (req, res) => {
  const { params, body } = input(req, retireSchemas);
  res.json({ data: await production.retireRecipe(authedCtx(req), params.id, body.reason) });
});

const costingSchemas = { params: idParamSchema, query: recipeCostingQuerySchema };
recipesRouter.get(
  "/:id/costing",
  view,
  requirePermission("cost.view"),
  validate(costingSchemas),
  async (req, res) => {
    const { params, query } = input(req, costingSchemas);
    res.json({ data: await production.recipeCostingAt(authedCtx(req), params.id, query.branchId) });
  },
);

const vatSchemas = { params: idParamSchema, body: recipeVatCoefficientBodySchema };
recipesRouter.post(
  "/:id/vat-coefficient",
  view,
  requirePermission("vat.adjust"),
  validate(vatSchemas),
  async (req, res) => {
    const { params, body } = input(req, vatSchemas);
    const { coefficient, created } = await production.draftVatCoefficient(
      authedCtx(req),
      params.id,
      body,
    );
    res.status(created ? 201 : 200).json({ data: coefficient });
  },
);

/** /api/v1/production — production orders, planning, the daily sheet and labels (PRD-01, 02). */
export const productionRouter: Router = Router();
productionRouter.use(requireAuth());

const orderListSchemas = { query: productionOrderListQuerySchema };
productionRouter.get("/orders", view, validate(orderListSchemas), async (req, res) => {
  const { query } = input(req, orderListSchemas);
  const { rows, total } = await production.listOrders(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const createOrderSchemas = { body: createProductionOrderBodySchema };
productionRouter.post("/orders", run, validate(createOrderSchemas), async (req, res) => {
  const { body } = input(req, createOrderSchemas);
  const { order, created } = await production.createOrder(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: order });
});

productionRouter.get("/orders/:id", view, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await production.getOrder(authedCtx(req), params.id) });
});

productionRouter.post("/orders/:id/start", run, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await production.startOrder(authedCtx(req), params.id) });
});

const completeSchemas = { params: idParamSchema, body: completeProductionOrderBodySchema };
productionRouter.post("/orders/:id/complete", run, validate(completeSchemas), async (req, res) => {
  const { params, body } = input(req, completeSchemas);
  res.json({ data: await production.completeOrder(authedCtx(req), params.id, body) });
});

const cancelSchemas = { params: idParamSchema, body: cancelProductionOrderBodySchema };
productionRouter.post("/orders/:id/cancel", run, validate(cancelSchemas), async (req, res) => {
  const { params, body } = input(req, cancelSchemas);
  res.json({ data: await production.cancelOrder(authedCtx(req), params.id, body.reason) });
});

productionRouter.get("/orders/:id/labels", view, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await production.labels(authedCtx(req), params.id) });
});

const suggestionSchemas = { query: productionSuggestionQuerySchema };
productionRouter.get("/suggestions", view, validate(suggestionSchemas), async (req, res) => {
  const { query } = input(req, suggestionSchemas);
  res.json({ data: await production.suggestions(authedCtx(req), query.branchId, query.date) });
});

const planSchemas = { body: createProductionPlanBodySchema };
productionRouter.post("/plans", run, validate(planSchemas), async (req, res) => {
  const { body } = input(req, planSchemas);
  res.status(201).json({ data: await production.createPlan(authedCtx(req), body) });
});

const sheetSchemas = { query: productionSheetQuerySchema };
productionRouter.get("/sheet", view, validate(sheetSchemas), async (req, res) => {
  const { query } = input(req, sheetSchemas);
  res.json({ data: await production.sheet(authedCtx(req), query.branchId, query.date) });
});

const varianceSchemas = { query: productionVarianceQuerySchema };
productionRouter.get("/variance", view, validate(varianceSchemas), async (req, res) => {
  const { query } = input(req, varianceSchemas);
  res.json({ data: await production.variance(authedCtx(req), query) });
});
