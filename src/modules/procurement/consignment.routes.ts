import {
  consignmentPendingQuerySchema,
  consignmentSettlementListQuerySchema,
  consignmentStockQuerySchema,
  createConsignmentSettlementBodySchema,
  idParamSchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as consignment from "./consignment.service";

/** /api/v1/consignment — consignment stock held, unsettled sales and settlements (SRM-09). */
export const consignmentRouter: Router = Router();

const stockSchemas = { query: consignmentStockQuerySchema };
consignmentRouter.get(
  "/stock",
  requireAuth(),
  requirePermission("consignment.manage"),
  validate(stockSchemas),
  async (req, res) => {
    const { query } = input(req, stockSchemas);
    res.json({ data: await consignment.stock(authedCtx(req), query) });
  },
);

const pendingSchemas = { query: consignmentPendingQuerySchema };
consignmentRouter.get(
  "/pending",
  requireAuth(),
  requirePermission("consignment.manage"),
  validate(pendingSchemas),
  async (req, res) => {
    const { query } = input(req, pendingSchemas);
    res.json({ data: await consignment.pending(authedCtx(req), query) });
  },
);

const listSchemas = { query: consignmentSettlementListQuerySchema };
consignmentRouter.get(
  "/settlements",
  requireAuth(),
  requirePermission("consignment.manage"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total } = await consignment.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createSchemas = { body: createConsignmentSettlementBodySchema };
consignmentRouter.post(
  "/settlements",
  requireAuth(),
  requirePermission("consignment.settle"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { settlement, created } = await consignment.settle(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: settlement });
  },
);

const idSchemas = { params: idParamSchema };
consignmentRouter.get(
  "/settlements/:id",
  requireAuth(),
  requirePermission("consignment.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await consignment.get(authedCtx(req), params.id) });
  },
);
