import {
  createCustomerPaymentBodySchema,
  customerPaymentListQuerySchema,
  idParamSchema,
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
import * as collectionsService from "./collections.service";

/** /api/v1/customer-payments — credit collections at any branch (CRD-06). */
export const customerPaymentsRouter: Router = Router();

const createSchemas = { body: createCustomerPaymentBodySchema };
customerPaymentsRouter.post(
  "/",
  requireAuth(),
  requirePermission("credit.collect"),
  requireBranch(),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { payment, created } = await collectionsService.receive(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: payment });
  },
);

const listSchemas = { query: customerPaymentListQuerySchema };
customerPaymentsRouter.get(
  "/",
  requireAuth(),
  requirePermission("credit.view"),
  optionalBranch(),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await collectionsService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const idSchemas = { params: idParamSchema };
customerPaymentsRouter.get(
  "/:id",
  requireAuth(),
  requireAnyPermission("credit.view", "credit.collect"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await collectionsService.get(authedCtx(req), params.id) });
  },
);
