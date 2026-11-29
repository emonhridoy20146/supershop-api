import {
  idParamSchema,
  numberSeriesQuerySchema,
  updateNumberSeriesBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as seriesService from "./number-series.service";

/** /api/v1/number-series — document number series per branch and terminal (ORG-08). */
export const numberSeriesRouter: Router = Router();

const listSchemas = { query: numberSeriesQuerySchema };
numberSeriesRouter.get(
  "/",
  requireAuth(),
  requirePermission("settings.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    res.json({ data: await seriesService.list(authedCtx(req), query.branchId) });
  },
);

const updateSchemas = { params: idParamSchema, body: updateNumberSeriesBodySchema };
numberSeriesRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("number_series.manage"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await seriesService.update(authedCtx(req), params.id, body) });
  },
);
