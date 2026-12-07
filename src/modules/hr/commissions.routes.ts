import {
  commissionCalculateBodySchema,
  commissionEarningListQuerySchema,
  commissionSchemeBodySchema,
  commissionSchemeListQuerySchema,
  idParamSchema,
  updateCommissionSchemeBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as commissions from "./commissions.service";

const HTTP_CREATED = 201;

/** /api/v1/commissions — HRM-09 commission and incentive schemes and their earnings (D-178). */
export const commissionsRouter: Router = Router();
commissionsRouter.use(requireAuth());

const schemeListSchemas = { query: commissionSchemeListQuerySchema };
commissionsRouter.get(
  "/schemes",
  requirePermission("commission.view"),
  validate(schemeListSchemas),
  async (req, res) => {
    const { query } = input(req, schemeListSchemas);
    const { rows, total } = await commissions.listSchemes(query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const idSchemas = { params: idParamSchema };
commissionsRouter.get(
  "/schemes/:id",
  requirePermission("commission.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await commissions.getScheme(params.id) });
  },
);

const createSchemas = { body: commissionSchemeBodySchema };
commissionsRouter.post(
  "/schemes",
  requirePermission("commission.manage"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    res.status(HTTP_CREATED).json({ data: await commissions.createScheme(authedCtx(req), body) });
  },
);

const updateSchemas = { params: idParamSchema, body: updateCommissionSchemeBodySchema };
commissionsRouter.patch(
  "/schemes/:id",
  requirePermission("commission.manage"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await commissions.updateScheme(authedCtx(req), params.id, body) });
  },
);

const calculateSchemas = { body: commissionCalculateBodySchema };
commissionsRouter.post(
  "/calculate",
  requirePermission("commission.manage"),
  validate(calculateSchemas),
  async (req, res) => {
    const { body } = input(req, calculateSchemas);
    res.json({ data: await commissions.calculate(authedCtx(req), body) });
  },
);

const earningSchemas = { query: commissionEarningListQuerySchema };
commissionsRouter.get(
  "/earnings",
  requirePermission("commission.view"),
  validate(earningSchemas),
  async (req, res) => {
    const { query } = input(req, earningSchemas);
    const { rows, total } = await commissions.listEarnings(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);
