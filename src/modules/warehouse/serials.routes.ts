import {
  branchQuerySchema,
  correctSerialBodySchema,
  countPlansBodySchema,
  idParamSchema,
  moveSerialBodySchema,
  reasonBodySchema,
  registerSerialsBodySchema,
  runCountPlanBodySchema,
  serialListQuerySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAnyPermission, requireAuth, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import { resolveBranchId } from "../inventory/scope";
import * as countPlans from "./count-plans.service";
import * as serials from "./serials.service";

const idSchemas = { params: idParamSchema };

/** /api/v1/count-plans — bin cycle-count plans by ABC class (WMS-10). */
export const countPlansRouter: Router = Router();

const branchSchemas = { query: branchQuerySchema };
countPlansRouter.get(
  "/",
  requireAuth(),
  requirePermission("warehouse.view"),
  optionalBranch(),
  validate(branchSchemas),
  async (req, res) => {
    const { query } = input(req, branchSchemas);
    const context = authedCtx(req);
    res.json({ data: await countPlans.list(context, resolveBranchId(context, query.branchId)) });
  },
);

const setSchemas = { query: branchQuerySchema, body: countPlansBodySchema };
countPlansRouter.put(
  "/",
  requireAuth(),
  requirePermission("count_plan.manage"),
  optionalBranch(),
  validate(setSchemas),
  async (req, res) => {
    const { query, body } = input(req, setSchemas);
    const context = authedCtx(req);
    res.json({
      data: await countPlans.set(context, resolveBranchId(context, query.branchId), body),
    });
  },
);

countPlansRouter.get(
  "/sheets/:id",
  requireAuth(),
  requirePermission("warehouse.view", "stock.count"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await countPlans.sheet(authedCtx(req), params.id) });
  },
);

const runSchemas = { params: idParamSchema, body: runCountPlanBodySchema };
countPlansRouter.post(
  "/:id/run",
  requireAuth(),
  requirePermission("count_plan.manage"),
  validate(runSchemas),
  async (req, res) => {
    const { params, body } = input(req, runSchemas);
    res.json({ data: await countPlans.run(authedCtx(req), params.id, body.locationId) });
  },
);

/** /api/v1/serials — serial / IMEI look-up, warranty and corrections (WMS-11, CAT-15, POS-24). */
export const serialsRouter: Router = Router();

const listSchemas = { query: serialListQuerySchema };
serialsRouter.get(
  "/",
  requireAuth(),
  requirePermission("serial.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await serials.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const registerSchemas = { body: registerSerialsBodySchema };
serialsRouter.post(
  "/register",
  requireAuth(),
  requirePermission("serial.manage"),
  optionalBranch(),
  validate(registerSchemas),
  async (req, res) => {
    const { body } = input(req, registerSchemas);
    res.status(201).json({ data: await serials.register(authedCtx(req), body) });
  },
);

serialsRouter.get(
  "/warranty-slips/:id",
  requireAuth(),
  requireAnyPermission("serial.view", "sale.view", "pos.access"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await serials.warrantySlip(authedCtx(req), params.id) });
  },
);

serialsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("serial.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await serials.get(authedCtx(req), params.id) });
  },
);

const correctSchemas = { params: idParamSchema, body: correctSerialBodySchema };
serialsRouter.post(
  "/:id/correct",
  requireAuth(),
  requirePermission("serial.manage"),
  validate(correctSchemas),
  async (req, res) => {
    const { params, body } = input(req, correctSchemas);
    res.json({ data: await serials.correct(authedCtx(req), params.id, body) });
  },
);

const moveSchemas = { params: idParamSchema, body: moveSerialBodySchema };
serialsRouter.post(
  "/:id/move",
  requireAuth(),
  requirePermission("serial.manage"),
  validate(moveSchemas),
  async (req, res) => {
    const { params, body } = input(req, moveSchemas);
    res.json({ data: await serials.move(authedCtx(req), params.id, body) });
  },
);

const scrapSchemas = { params: idParamSchema, body: reasonBodySchema };
serialsRouter.post(
  "/:id/scrap",
  requireAuth(),
  requirePermission("serial.manage"),
  validate(scrapSchemas),
  async (req, res) => {
    const { params, body } = input(req, scrapSchemas);
    res.json({ data: await serials.scrap(authedCtx(req), params.id, body.reason) });
  },
);
