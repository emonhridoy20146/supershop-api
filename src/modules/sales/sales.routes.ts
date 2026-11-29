import {
  createSaleBodySchema,
  createSaleReturnBodySchema,
  idParamSchema,
  saleListQuerySchema,
  voidSaleBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import {
  requireAnyPermission,
  requireAuth,
  requireBranch,
  requirePermission,
} from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import * as returnsService from "./returns.service";
import * as salesService from "./sales.service";

/** /api/v1/sales — POS sales, priced again on the server (task 3.9). */
export const salesRouter: Router = Router();

const createSchemas = { body: createSaleBodySchema };
salesRouter.post(
  "/",
  requireAuth(),
  requirePermission("pos.access"),
  requireBranch(),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { sale, created } = await salesService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: sale });
  },
);

const listSchemas = { query: saleListQuerySchema };
salesRouter.get(
  "/",
  requireAuth(),
  requirePermission("sale.view"),
  optionalBranch(),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await salesService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const idSchemas = { params: idParamSchema };
salesRouter.get(
  "/:id",
  requireAuth(),
  requireAnyPermission("sale.view", "pos.access"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await salesService.get(authedCtx(req), params.id) });
  },
);

const returnSchemas = { params: idParamSchema, body: createSaleReturnBodySchema };
salesRouter.post(
  "/:id/returns",
  requireAuth(),
  requirePermission("sale.return"),
  requireBranch(),
  validate(returnSchemas),
  async (req, res) => {
    const { params, body } = input(req, returnSchemas);
    const { saleReturn, created } = await returnsService.createReturn(
      authedCtx(req),
      params.id,
      body,
    );
    res.status(created ? 201 : 200).json({ data: saleReturn });
  },
);

const voidSchemas = { params: idParamSchema, body: voidSaleBodySchema };
salesRouter.post(
  "/:id/void",
  requireAuth(),
  requirePermission("sale.void"),
  requireBranch(),
  validate(voidSchemas),
  async (req, res) => {
    const { params, body } = input(req, voidSchemas);
    res.json({ data: await returnsService.voidSale(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/sale-returns — returns by id (POS-09). */
export const saleReturnsRouter: Router = Router();

saleReturnsRouter.get(
  "/:id",
  requireAuth(),
  requireAnyPermission("sale.view", "sale.return"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await returnsService.getReturn(authedCtx(req), params.id) });
  },
);
