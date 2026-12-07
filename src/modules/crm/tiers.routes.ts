import {
  createTierBodySchema,
  idParamSchema,
  setCustomerTierBodySchema,
  tierBodySchema,
  tierListQuerySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as tiers from "./tiers.service";

const viewTiers = requirePermission("customer.view");
const manageTiers = requirePermission("tier.manage");
const idSchemas = { params: idParamSchema };

/**
 * /api/v1/tiers/… (task 7.6, MKT-01, D-168): membership tiers, a customer's tier with its
 * history, setting it by hand and running the evaluation now.
 */
export const tiersRouter: Router = Router();
tiersRouter.use(requireAuth());

const listSchemas = { query: tierListQuerySchema };
tiersRouter.get("/", viewTiers, validate(listSchemas), async (req, res) => {
  const { query } = input(req, listSchemas);
  const { rows, total } = await tiers.list(query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const createSchemas = { body: createTierBodySchema };
tiersRouter.post("/", manageTiers, validate(createSchemas), async (req, res) => {
  const { body } = input(req, createSchemas);
  const { tier, created } = await tiers.create(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: tier });
});

tiersRouter.post("/evaluate", manageTiers, async (req, res) => {
  res.json({ data: await tiers.evaluateAll(new Date(), authedCtx(req)) });
});

tiersRouter.get("/customers/:id", viewTiers, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await tiers.customerTier(params.id) });
});

const setSchemas = { params: idParamSchema, body: setCustomerTierBodySchema };
tiersRouter.put("/customers/:id", manageTiers, validate(setSchemas), async (req, res) => {
  const { params, body } = input(req, setSchemas);
  res.json({ data: await tiers.setCustomerTier(authedCtx(req), params.id, body) });
});

tiersRouter.get("/:id", viewTiers, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await tiers.get(params.id) });
});

const updateSchemas = { params: idParamSchema, body: tierBodySchema };
tiersRouter.patch("/:id", manageTiers, validate(updateSchemas), async (req, res) => {
  const { params, body } = input(req, updateSchemas);
  res.json({ data: await tiers.update(authedCtx(req), params.id, body) });
});
