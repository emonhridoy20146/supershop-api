import {
  createOrderProposalBodySchema,
  decideOrderProposalLineBodySchema,
  idParamSchema,
  orderProposalLineParamsSchema,
  orderProposalLinesQuerySchema,
  orderProposalListQuerySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as proposals from "./order-proposals.service";

/** /api/v1/order-proposals — the buyer workbench (PUR-14, D-193). */
export const orderProposalsRouter: Router = Router();
orderProposalsRouter.use(requireAuth());

const listSchemas = { query: orderProposalListQuerySchema };
orderProposalsRouter.get(
  "/",
  requirePermission("po.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await proposals.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const getSchemas = { params: idParamSchema, query: orderProposalLinesQuerySchema };
orderProposalsRouter.get(
  "/:id",
  requirePermission("po.view"),
  validate(getSchemas),
  async (req, res) => {
    const { params, query } = input(req, getSchemas);
    res.json({
      data: await proposals.get(authedCtx(req), params.id, {
        exceptionsOnly: query.exceptions === "true",
      }),
    });
  },
);

const createSchemas = { body: createOrderProposalBodySchema };
orderProposalsRouter.post(
  "/",
  requirePermission("po.create"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { proposal, created } = await proposals.generate(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: proposal });
  },
);

const decideSchemas = {
  params: orderProposalLineParamsSchema,
  body: decideOrderProposalLineBodySchema,
};
orderProposalsRouter.post(
  "/:id/lines/:lineNo/decision",
  requirePermission("po.create"),
  validate(decideSchemas),
  async (req, res) => {
    const { params, body } = input(req, decideSchemas);
    res.json({ data: await proposals.decideLine(authedCtx(req), params.id, params.lineNo, body) });
  },
);

const idSchemas = { params: idParamSchema };
orderProposalsRouter.post(
  "/:id/convert",
  requirePermission("po.create"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await proposals.convert(authedCtx(req), params.id) });
  },
);

orderProposalsRouter.post(
  "/:id/cancel",
  requirePermission("po.create"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await proposals.cancel(authedCtx(req), params.id) });
  },
);
