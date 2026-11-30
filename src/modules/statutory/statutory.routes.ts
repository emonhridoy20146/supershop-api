import { createStatutoryValueBodySchema, statutoryValueParamsSchema } from "@supershop/shared";
import { Router } from "express";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as statutoryService from "./statutory.service";

/** /api/v1/statutory-parameters — rates, thresholds and dates set by law (ORG-14). */
export const statutoryRouter: Router = Router();

statutoryRouter.get("/", requireAuth(), requirePermission("settings.view"), async (_req, res) => {
  res.json({ data: await statutoryService.list() });
});

const addSchemas = { body: createStatutoryValueBodySchema };
statutoryRouter.post(
  "/",
  requireAuth(),
  requirePermission("settings.update"),
  validate(addSchemas),
  async (req, res) => {
    const { body } = input(req, addSchemas);
    res.status(201).json({ data: await statutoryService.add(authedCtx(req), body) });
  },
);

const removeSchemas = { params: statutoryValueParamsSchema };
statutoryRouter.delete(
  "/values/:id",
  requireAuth(),
  requirePermission("settings.update"),
  validate(removeSchemas),
  async (req, res) => {
    const { params } = input(req, removeSchemas);
    await statutoryService.remove(authedCtx(req), params.id);
    res.status(204).end();
  },
);
