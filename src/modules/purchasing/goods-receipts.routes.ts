import {
  attachFileBodySchema,
  attachmentParamsSchema,
  createGoodsReceiptBodySchema,
  goodsReceiptListQuerySchema,
  idParamSchema,
  postGoodsReceiptBodySchema,
  updateGoodsReceiptBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requireBranch, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import * as receiptsService from "./goods-receipts.service";

/** /api/v1/goods-receipts — receiving against an order or direct (PUR-05, 06, 08, 09). */
export const goodsReceiptsRouter: Router = Router();

const listSchemas = { query: goodsReceiptListQuerySchema };
goodsReceiptsRouter.get(
  "/",
  requireAuth(),
  requirePermission("grn.view"),
  optionalBranch(),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total } = await receiptsService.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createSchemas = { body: createGoodsReceiptBodySchema };
goodsReceiptsRouter.post(
  "/",
  requireAuth(),
  requirePermission("grn.create"),
  requireBranch(),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { receipt, created } = await receiptsService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: receipt });
  },
);

const idSchemas = { params: idParamSchema };
goodsReceiptsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("grn.view"),
  optionalBranch(),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await receiptsService.get(authedCtx(req), params.id) });
  },
);

const updateSchemas = { params: idParamSchema, body: updateGoodsReceiptBodySchema };
goodsReceiptsRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("grn.create"),
  optionalBranch(),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await receiptsService.update(authedCtx(req), params.id, body) });
  },
);

goodsReceiptsRouter.delete(
  "/:id",
  requireAuth(),
  requirePermission("grn.create"),
  optionalBranch(),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    await receiptsService.remove(authedCtx(req), params.id);
    res.status(204).end();
  },
);

const postSchemas = { params: idParamSchema, body: postGoodsReceiptBodySchema };
goodsReceiptsRouter.post(
  "/:id/post",
  requireAuth(),
  requirePermission("grn.post"),
  optionalBranch(),
  validate(postSchemas),
  async (req, res) => {
    const { params, body } = input(req, postSchemas);
    res.json({ data: await receiptsService.post(authedCtx(req), params.id, body) });
  },
);

const attachSchemas = { params: idParamSchema, body: attachFileBodySchema };
goodsReceiptsRouter.post(
  "/:id/attachments",
  requireAuth(),
  requirePermission("grn.create"),
  optionalBranch(),
  validate(attachSchemas),
  async (req, res) => {
    const { params, body } = input(req, attachSchemas);
    res.json({ data: await receiptsService.attach(authedCtx(req), params.id, body.fileId) });
  },
);

const attachmentSchemas = { params: attachmentParamsSchema };
goodsReceiptsRouter.delete(
  "/:id/attachments/:fileId",
  requireAuth(),
  requirePermission("grn.create"),
  optionalBranch(),
  validate(attachmentSchemas),
  async (req, res) => {
    const { params } = input(req, attachmentSchemas);
    await receiptsService.detach(authedCtx(req), params.id, params.fileId);
    res.status(204).end();
  },
);
