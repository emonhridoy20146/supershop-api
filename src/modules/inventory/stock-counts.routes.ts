import {
  createStockCountBodySchema,
  idParamSchema,
  postStockCountBodySchema,
  reasonBodySchema,
  stockCountLinesBodySchema,
  stockCountLinesQuerySchema,
  stockCountListQuerySchema,
  stockCountScanBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requireBranch, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import * as countsService from "./stock-counts.service";

/** /api/v1/stock-counts — full and cycle counts with snapshot, scan, review and post (INV-06). */
export const stockCountsRouter: Router = Router();

const listSchemas = { query: stockCountListQuerySchema };
stockCountsRouter.get(
  "/",
  requireAuth(),
  requirePermission("stock.view"),
  optionalBranch(),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await countsService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createSchemas = { body: createStockCountBodySchema };
stockCountsRouter.post(
  "/",
  requireAuth(),
  requirePermission("stock.count"),
  requireBranch(),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { count, created } = await countsService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: count });
  },
);

const idSchemas = { params: idParamSchema };
stockCountsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("stock.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await countsService.get(authedCtx(req), params.id) });
  },
);

const linesSchemas = { params: idParamSchema, query: stockCountLinesQuerySchema };
stockCountsRouter.get(
  "/:id/lines",
  requireAuth(),
  requirePermission("stock.view"),
  validate(linesSchemas),
  async (req, res) => {
    const { params, query } = input(req, linesSchemas);
    const result = await countsService.lines(authedCtx(req), params.id, query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const setLinesSchemas = { params: idParamSchema, body: stockCountLinesBodySchema };
stockCountsRouter.put(
  "/:id/lines",
  requireAuth(),
  requirePermission("stock.count"),
  validate(setLinesSchemas),
  async (req, res) => {
    const { params, body } = input(req, setLinesSchemas);
    res.json({ data: await countsService.setLines(authedCtx(req), params.id, body) });
  },
);

const scanSchemas = { params: idParamSchema, body: stockCountScanBodySchema };
stockCountsRouter.post(
  "/:id/scan",
  requireAuth(),
  requirePermission("stock.count"),
  validate(scanSchemas),
  async (req, res) => {
    const { params, body } = input(req, scanSchemas);
    res.json({ data: await countsService.scan(authedCtx(req), params.id, body) });
  },
);

stockCountsRouter.post(
  "/:id/review",
  requireAuth(),
  requirePermission("stock.count"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await countsService.review(authedCtx(req), params.id) });
  },
);

stockCountsRouter.post(
  "/:id/reopen",
  requireAuth(),
  requirePermission("stock.count"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await countsService.reopen(authedCtx(req), params.id) });
  },
);

const postSchemas = { params: idParamSchema, body: postStockCountBodySchema };
stockCountsRouter.post(
  "/:id/post",
  requireAuth(),
  requirePermission("stock.count.post"),
  validate(postSchemas),
  async (req, res) => {
    const { params, body } = input(req, postSchemas);
    res.json({ data: await countsService.post(authedCtx(req), params.id, body.uncounted) });
  },
);

const cancelSchemas = { params: idParamSchema, body: reasonBodySchema };
stockCountsRouter.post(
  "/:id/cancel",
  requireAuth(),
  requirePermission("stock.count"),
  validate(cancelSchemas),
  async (req, res) => {
    const { params, body } = input(req, cancelSchemas);
    res.json({ data: await countsService.cancel(authedCtx(req), params.id, body.reason) });
  },
);
