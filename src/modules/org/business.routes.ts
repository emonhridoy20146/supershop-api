import { businessUpdateBodySchema } from "@supershop/shared";
import { Router } from "express";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as businessService from "./business.service";

/** /api/v1/business — the business profile and tax settings (ORG-01, ORG-05). */
export const businessRouter: Router = Router();

businessRouter.get("/", requireAuth(), requirePermission("business.view"), async (_req, res) => {
  res.json({ data: await businessService.get() });
});

const updateSchemas = { body: businessUpdateBodySchema };
businessRouter.patch(
  "/",
  requireAuth(),
  requirePermission("business.update"),
  validate(updateSchemas),
  async (req, res) => {
    const { body } = input(req, updateSchemas);
    res.json({ data: await businessService.update(authedCtx(req), body) });
  },
);
