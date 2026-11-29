import { createRepackBodySchema, idParamSchema, repackListQuerySchema } from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requireBranch, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import * as repacksService from "./repacks.service";

/** /api/v1/repacks — bulk SKUs repacked into retail SKUs, with wastage (CAT-10). */
export const repacksRouter: Router = Router();

const listSchemas = { query: repackListQuerySchema };
repacksRouter.get(
  "/",
  requireAuth(),
  requirePermission("stock.view"),
  optionalBranch(),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await repacksService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createSchemas = { body: createRepackBodySchema };
repacksRouter.post(
  "/",
  requireAuth(),
  requirePermission("repack.create"),
  requireBranch(),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { repack, created } = await repacksService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: repack });
  },
);

const idSchemas = { params: idParamSchema };
repacksRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("stock.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await repacksService.get(authedCtx(req), params.id) });
  },
);

/** The legal content of the pack labels (CAT-25); refused while incomplete or expired. */
repacksRouter.get(
  "/:id/labels",
  requireAuth(),
  requirePermission("label.print"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await repacksService.labels(authedCtx(req), params.id) });
  },
);
