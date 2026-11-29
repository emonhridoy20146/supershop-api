import {
  approvalNoteBodySchema,
  createDestructionBodySchema,
  destructionListQuerySchema,
  idParamSchema,
  reasonBodySchema,
  updateDestructionBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requireBranch, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import * as destructionsService from "./destructions.service";

/** /api/v1/destructions — the destruction register of expired and unsafe goods (INV-12). */
export const destructionsRouter: Router = Router();

const listSchemas = { query: destructionListQuerySchema };
destructionsRouter.get(
  "/",
  requireAuth(),
  requirePermission("stock.view"),
  optionalBranch(),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await destructionsService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createSchemas = { body: createDestructionBodySchema };
destructionsRouter.post(
  "/",
  requireAuth(),
  requirePermission("destruction.create"),
  requireBranch(),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { destruction, created } = await destructionsService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: destruction });
  },
);

const idSchemas = { params: idParamSchema };
destructionsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("stock.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await destructionsService.get(authedCtx(req), params.id) });
  },
);

const updateSchemas = { params: idParamSchema, body: updateDestructionBodySchema };
destructionsRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("destruction.create"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await destructionsService.update(authedCtx(req), params.id, body) });
  },
);

destructionsRouter.delete(
  "/:id",
  requireAuth(),
  requirePermission("destruction.create"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    await destructionsService.remove(authedCtx(req), params.id);
    res.status(204).end();
  },
);

const approveSchemas = { params: idParamSchema, body: approvalNoteBodySchema };
destructionsRouter.post(
  "/:id/approve",
  requireAuth(),
  requirePermission("stock.adjust.approve"),
  validate(approveSchemas),
  async (req, res) => {
    const { params, body } = input(req, approveSchemas);
    res.json({ data: await destructionsService.approve(authedCtx(req), params.id, body.note) });
  },
);

const rejectSchemas = { params: idParamSchema, body: reasonBodySchema };
destructionsRouter.post(
  "/:id/reject",
  requireAuth(),
  requirePermission("stock.adjust.approve"),
  validate(rejectSchemas),
  async (req, res) => {
    const { params, body } = input(req, rejectSchemas);
    res.json({ data: await destructionsService.reject(authedCtx(req), params.id, body.reason) });
  },
);
