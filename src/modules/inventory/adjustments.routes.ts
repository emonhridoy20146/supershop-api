import {
  adjustmentListQuerySchema,
  approvalNoteBodySchema,
  createAdjustmentBodySchema,
  idParamSchema,
  reasonBodySchema,
  updateAdjustmentBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requireBranch, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import * as adjustmentsService from "./adjustments.service";

/** /api/v1/adjustments — stock adjustments with reason codes and approval (INV-05). */
export const adjustmentsRouter: Router = Router();

const listSchemas = { query: adjustmentListQuerySchema };
adjustmentsRouter.get(
  "/",
  requireAuth(),
  requirePermission("stock.view"),
  optionalBranch(),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await adjustmentsService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createSchemas = { body: createAdjustmentBodySchema };
adjustmentsRouter.post(
  "/",
  requireAuth(),
  requirePermission("stock.adjust"),
  requireBranch(),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { adjustment, created } = await adjustmentsService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: adjustment });
  },
);

const idSchemas = { params: idParamSchema };
adjustmentsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("stock.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await adjustmentsService.get(authedCtx(req), params.id) });
  },
);

const updateSchemas = { params: idParamSchema, body: updateAdjustmentBodySchema };
adjustmentsRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("stock.adjust"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await adjustmentsService.update(authedCtx(req), params.id, body) });
  },
);

adjustmentsRouter.delete(
  "/:id",
  requireAuth(),
  requirePermission("stock.adjust"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    await adjustmentsService.remove(authedCtx(req), params.id);
    res.status(204).end();
  },
);

adjustmentsRouter.post(
  "/:id/submit",
  requireAuth(),
  requirePermission("stock.adjust"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await adjustmentsService.submit(authedCtx(req), params.id) });
  },
);

const approveSchemas = { params: idParamSchema, body: approvalNoteBodySchema };
adjustmentsRouter.post(
  "/:id/approve",
  requireAuth(),
  requirePermission("stock.adjust.approve"),
  validate(approveSchemas),
  async (req, res) => {
    const { params, body } = input(req, approveSchemas);
    res.json({ data: await adjustmentsService.approve(authedCtx(req), params.id, body.note) });
  },
);

const rejectSchemas = { params: idParamSchema, body: reasonBodySchema };
adjustmentsRouter.post(
  "/:id/reject",
  requireAuth(),
  requirePermission("stock.adjust.approve"),
  validate(rejectSchemas),
  async (req, res) => {
    const { params, body } = input(req, rejectSchemas);
    res.json({ data: await adjustmentsService.reject(authedCtx(req), params.id, body.reason) });
  },
);
