import {
  binLabelsBodySchema,
  binListQuerySchema,
  binMoveBodySchema,
  binStockQuerySchema,
  branchQuerySchema,
  cancelPutawayBodySchema,
  completePutawayBodySchema,
  createBinBodySchema,
  createPutawayTaskBodySchema,
  createQualityCheckBodySchema,
  generateBinsBodySchema,
  idParamSchema,
  putawayListQuerySchema,
  putawayZoneRulesBodySchema,
  qualityCheckListQuerySchema,
  releaseQualityCheckBodySchema,
  unbinnedStockQuerySchema,
  updateBinBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import { resolveBranchId } from "../inventory/scope";
import * as binsService from "./bins.service";
import * as putawayService from "./putaway.service";
import * as qualityService from "./quality.service";

const idSchemas = { params: idParamSchema };

/** /api/v1/bins — bin layout, labels and bin stock (WMS-02). */
export const binsRouter: Router = Router();

const binListSchemas = { query: binListQuerySchema };
binsRouter.get(
  "/",
  requireAuth(),
  requirePermission("warehouse.view"),
  validate(binListSchemas),
  async (req, res) => {
    const { query } = input(req, binListSchemas);
    const result = await binsService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createBinSchemas = { body: createBinBodySchema };
binsRouter.post(
  "/",
  requireAuth(),
  requirePermission("bin.manage"),
  validate(createBinSchemas),
  async (req, res) => {
    const { body } = input(req, createBinSchemas);
    const { bin, created } = await binsService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: bin });
  },
);

const generateSchemas = { body: generateBinsBodySchema };
binsRouter.post(
  "/generate",
  requireAuth(),
  requirePermission("bin.manage"),
  validate(generateSchemas),
  async (req, res) => {
    const { body } = input(req, generateSchemas);
    res.status(201).json({ data: await binsService.generate(authedCtx(req), body) });
  },
);

const labelSchemas = { body: binLabelsBodySchema };
binsRouter.post(
  "/labels",
  requireAuth(),
  requirePermission("bin.manage"),
  validate(labelSchemas),
  async (req, res) => {
    const { body } = input(req, labelSchemas);
    res.json({ data: await binsService.labels(authedCtx(req), body.binIds) });
  },
);

const stockSchemas = { query: binStockQuerySchema };
binsRouter.get(
  "/stock",
  requireAuth(),
  requirePermission("warehouse.view"),
  validate(stockSchemas),
  async (req, res) => {
    const { query } = input(req, stockSchemas);
    const result = await binsService.stock(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const unbinnedSchemas = { query: unbinnedStockQuerySchema };
binsRouter.get(
  "/unbinned",
  requireAuth(),
  requirePermission("warehouse.view"),
  validate(unbinnedSchemas),
  async (req, res) => {
    const { query } = input(req, unbinnedSchemas);
    const result = await binsService.unbinned(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const moveSchemas = { body: binMoveBodySchema };
binsRouter.post(
  "/moves",
  requireAuth(),
  requirePermission("putaway.perform"),
  validate(moveSchemas),
  async (req, res) => {
    const { body } = input(req, moveSchemas);
    res.json({ data: await binsService.move(authedCtx(req), body) });
  },
);

binsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("warehouse.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await binsService.get(authedCtx(req), params.id) });
  },
);

const updateBinSchemas = { params: idParamSchema, body: updateBinBodySchema };
binsRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("bin.manage"),
  validate(updateBinSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateBinSchemas);
    res.json({ data: await binsService.update(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/putaway-tasks — directed put-away (WMS-03). */
export const putawayTasksRouter: Router = Router();

const putawayListSchemas = { query: putawayListQuerySchema };
putawayTasksRouter.get(
  "/",
  requireAuth(),
  requirePermission("warehouse.view"),
  validate(putawayListSchemas),
  async (req, res) => {
    const { query } = input(req, putawayListSchemas);
    const result = await putawayService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createTaskSchemas = { body: createPutawayTaskBodySchema };
putawayTasksRouter.post(
  "/",
  requireAuth(),
  requirePermission("putaway.perform"),
  validate(createTaskSchemas),
  async (req, res) => {
    const { body } = input(req, createTaskSchemas);
    const { task, created } = await putawayService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: task });
  },
);

const zoneQuerySchemas = { query: branchQuerySchema };
putawayTasksRouter.get(
  "/zones",
  requireAuth(),
  requirePermission("warehouse.view"),
  optionalBranch(),
  validate(zoneQuerySchemas),
  async (req, res) => {
    const { query } = input(req, zoneQuerySchemas);
    const context = authedCtx(req);
    res.json({
      data: await putawayService.zoneRules(context, resolveBranchId(context, query.branchId)),
    });
  },
);

const zoneSetSchemas = { query: branchQuerySchema, body: putawayZoneRulesBodySchema };
putawayTasksRouter.put(
  "/zones",
  requireAuth(),
  requirePermission("bin.manage"),
  optionalBranch(),
  validate(zoneSetSchemas),
  async (req, res) => {
    const { query, body } = input(req, zoneSetSchemas);
    const context = authedCtx(req);
    res.json({
      data: await putawayService.setZoneRules(
        context,
        resolveBranchId(context, query.branchId),
        body,
      ),
    });
  },
);

putawayTasksRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("warehouse.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await putawayService.get(authedCtx(req), params.id) });
  },
);

const completeSchemas = { params: idParamSchema, body: completePutawayBodySchema };
putawayTasksRouter.post(
  "/:id/complete",
  requireAuth(),
  requirePermission("putaway.perform"),
  validate(completeSchemas),
  async (req, res) => {
    const { params, body } = input(req, completeSchemas);
    res.json({ data: await putawayService.complete(authedCtx(req), params.id, body) });
  },
);

const cancelSchemas = { params: idParamSchema, body: cancelPutawayBodySchema };
putawayTasksRouter.post(
  "/:id/cancel",
  requireAuth(),
  requirePermission("putaway.perform"),
  validate(cancelSchemas),
  async (req, res) => {
    const { params, body } = input(req, cancelSchemas);
    res.json({ data: await putawayService.cancel(authedCtx(req), params.id, body.reason) });
  },
);

/** /api/v1/quality-checks — quality check on receipt, quarantine and release (WMS-09). */
export const qualityChecksRouter: Router = Router();

const qualityListSchemas = { query: qualityCheckListQuerySchema };
qualityChecksRouter.get(
  "/",
  requireAuth(),
  requirePermission("warehouse.view"),
  validate(qualityListSchemas),
  async (req, res) => {
    const { query } = input(req, qualityListSchemas);
    const result = await qualityService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createCheckSchemas = { body: createQualityCheckBodySchema };
qualityChecksRouter.post(
  "/",
  requireAuth(),
  requirePermission("quality.check"),
  validate(createCheckSchemas),
  async (req, res) => {
    const { body } = input(req, createCheckSchemas);
    const { check, created } = await qualityService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: check });
  },
);

qualityChecksRouter.get(
  "/receipts/:id",
  requireAuth(),
  requirePermission("warehouse.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await qualityService.receiptSummary(authedCtx(req), params.id) });
  },
);

qualityChecksRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("warehouse.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await qualityService.get(authedCtx(req), params.id) });
  },
);

const releaseSchemas = { params: idParamSchema, body: releaseQualityCheckBodySchema };
qualityChecksRouter.post(
  "/:id/release",
  requireAuth(),
  requirePermission("quality.release"),
  validate(releaseSchemas),
  async (req, res) => {
    const { params, body } = input(req, releaseSchemas);
    res.json({ data: await qualityService.release(authedCtx(req), params.id, body) });
  },
);
