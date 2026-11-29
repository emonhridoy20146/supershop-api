import {
  branchListQuerySchema,
  createBranchBodySchema,
  idParamSchema,
  reasonBodySchema,
  updateBranchBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as branchesService from "./branches.service";

/** /api/v1/branches (ORG-02). */
export const branchesRouter: Router = Router();

const listSchemas = { query: branchListQuerySchema };
branchesRouter.get(
  "/",
  requireAuth(),
  requirePermission("branch.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await branchesService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createSchemas = { body: createBranchBodySchema };
branchesRouter.post(
  "/",
  requireAuth(),
  requirePermission("branch.manage"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { branch, created } = await branchesService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: branch });
  },
);

const idSchemas = { params: idParamSchema };
branchesRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("branch.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await branchesService.get(authedCtx(req), params.id) });
  },
);

const updateSchemas = { params: idParamSchema, body: updateBranchBodySchema };
branchesRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("branch.manage"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await branchesService.update(authedCtx(req), params.id, body) });
  },
);

const deactivateSchemas = { params: idParamSchema, body: reasonBodySchema };
branchesRouter.post(
  "/:id/deactivate",
  requireAuth(),
  requirePermission("branch.manage"),
  validate(deactivateSchemas),
  async (req, res) => {
    const { params, body } = input(req, deactivateSchemas);
    res.json({
      data: await branchesService.setActive(authedCtx(req), params.id, false, body.reason),
    });
  },
);

branchesRouter.post(
  "/:id/activate",
  requireAuth(),
  requirePermission("branch.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await branchesService.setActive(authedCtx(req), params.id, true, null) });
  },
);
