import {
  postPurchaseReturnBodySchema,
  createPurchaseReturnBodySchema,
  idParamSchema,
  purchaseReturnListQuerySchema,
  updatePurchaseReturnBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requireBranch, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import * as returnsService from "./purchase-returns.service";

/** /api/v1/purchase-returns — goods sent back to the supplier (PUR-07). */
export const purchaseReturnsRouter: Router = Router();

const listSchemas = { query: purchaseReturnListQuerySchema };
purchaseReturnsRouter.get(
  "/",
  requireAuth(),
  requirePermission("purchase_return.view"),
  optionalBranch(),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total } = await returnsService.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createSchemas = { body: createPurchaseReturnBodySchema };
purchaseReturnsRouter.post(
  "/",
  requireAuth(),
  requirePermission("purchase_return.create"),
  requireBranch(),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { purchaseReturn, created } = await returnsService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: purchaseReturn });
  },
);

const idSchemas = { params: idParamSchema };
const postSchemas = { params: idParamSchema, body: postPurchaseReturnBodySchema };
purchaseReturnsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("purchase_return.view"),
  optionalBranch(),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await returnsService.get(authedCtx(req), params.id) });
  },
);

const updateSchemas = { params: idParamSchema, body: updatePurchaseReturnBodySchema };
purchaseReturnsRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("purchase_return.create"),
  optionalBranch(),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await returnsService.update(authedCtx(req), params.id, body) });
  },
);

purchaseReturnsRouter.delete(
  "/:id",
  requireAuth(),
  requirePermission("purchase_return.create"),
  optionalBranch(),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    await returnsService.remove(authedCtx(req), params.id);
    res.status(204).end();
  },
);

purchaseReturnsRouter.post(
  "/:id/post",
  requireAuth(),
  requirePermission("purchase_return.post"),
  optionalBranch(),
  validate(postSchemas),
  async (req, res) => {
    const { params, body } = input(req, postSchemas);
    res.json({ data: await returnsService.post(authedCtx(req), params.id, body) });
  },
);
