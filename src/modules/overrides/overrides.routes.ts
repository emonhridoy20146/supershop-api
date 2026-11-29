import {
  createOverrideBodySchema,
  idParamSchema,
  overrideApproversQuerySchema,
} from "@supershop/shared";
import { Router } from "express";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requireBranch, requirePermission } from "../../middleware/auth";
import { overridePinLimiter } from "../../middleware/rate-limit";
import { input, validate } from "../../middleware/validate";
import * as overridesService from "./overrides.service";

/** /api/v1/overrides — manager approvals by PIN at the counter (docs/06 §3). */
export const overridesRouter: Router = Router();

const approverSchemas = { query: overrideApproversQuerySchema };
overridesRouter.get(
  "/approvers",
  requireAuth(),
  requirePermission("pos.access"),
  requireBranch(),
  validate(approverSchemas),
  async (req, res) => {
    const { query } = input(req, approverSchemas);
    res.json({ data: await overridesService.approvers(authedCtx(req), query.type) });
  },
);

const createSchemas = { body: createOverrideBodySchema };
overridesRouter.post(
  "/",
  requireAuth(),
  requirePermission("pos.access"),
  requireBranch(),
  validate(createSchemas),
  overridePinLimiter,
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { override, created } = await overridesService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: override });
  },
);

const idSchemas = { params: idParamSchema };
overridesRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("pos.access"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await overridesService.get(authedCtx(req), params.id) });
  },
);
