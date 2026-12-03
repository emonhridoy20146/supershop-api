import {
  createLegalEntityBodySchema,
  idParamSchema,
  updateLegalEntityBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as entities from "./legal-entities.service";

/** /api/v1/legal-entities — the owner's companies, each with its own BIN (ORG-13). */
export const legalEntitiesRouter: Router = Router();
legalEntitiesRouter.use(requireAuth());

legalEntitiesRouter.get("/", requirePermission("business.view"), async (_req, res) => {
  res.json({ data: await entities.list() });
});

const createSchemas = { body: createLegalEntityBodySchema };
legalEntitiesRouter.post(
  "/",
  requirePermission("business.update"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { entity, created } = await entities.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: entity });
  },
);

const idSchemas = { params: idParamSchema };
legalEntitiesRouter.get(
  "/:id",
  requirePermission("business.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await entities.get(params.id) });
  },
);

const updateSchemas = { params: idParamSchema, body: updateLegalEntityBodySchema };
legalEntitiesRouter.patch(
  "/:id",
  requirePermission("business.update"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await entities.update(authedCtx(req), params.id, body) });
  },
);
