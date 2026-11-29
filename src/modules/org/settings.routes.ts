import {
  settingKeyParamSchema,
  settingsQuerySchema,
  updateSettingBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { z } from "zod";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as settingsService from "./settings.service";

/** /api/v1/settings — typed settings with branch overrides (ORG-05 and later groups). */
export const settingsRouter: Router = Router();

const listSchemas = { query: settingsQuerySchema };
settingsRouter.get(
  "/",
  requireAuth(),
  requirePermission("settings.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    res.json({ data: await settingsService.list(authedCtx(req), query.branchId) });
  },
);

const updateSchemas = { params: settingKeyParamSchema, body: updateSettingBodySchema };
settingsRouter.put(
  "/:key",
  requireAuth(),
  requirePermission("settings.update"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await settingsService.update(authedCtx(req), params.key, body) });
  },
);

const removeSchemas = {
  params: settingKeyParamSchema,
  query: z.strictObject({ branchId: settingsQuerySchema.shape.branchId.unwrap() }),
};
settingsRouter.delete(
  "/:key",
  requireAuth(),
  requirePermission("settings.update"),
  validate(removeSchemas),
  async (req, res) => {
    const { params, query } = input(req, removeSchemas);
    res.json({
      data: await settingsService.removeOverride(authedCtx(req), params.key, query.branchId),
    });
  },
);
