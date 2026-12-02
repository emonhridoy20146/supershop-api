import {
  approveRequisitionBodySchema,
  awardRfqBodySchema,
  consolidateRequisitionsBodySchema,
  createRequisitionBodySchema,
  createRfqBodySchema,
  createSupplierPriceListBodySchema,
  currentSupplierCostsQuerySchema,
  idParamSchema,
  nullableTextSchema,
  quotationBodySchema,
  reasonBodySchema,
  requisitionListQuerySchema,
  rfqListQuerySchema,
  supplierPriceListListQuerySchema,
  updateRequisitionBodySchema,
  updateRfqBodySchema,
  updateSupplierPriceListBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { z } from "zod";
import { forbidden } from "../../lib/errors";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requireBranch, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as priceLists from "./price-lists.service";
import * as requisitions from "./requisitions.service";
import * as rfqs from "./rfqs.service";

const idSchemas = { params: idParamSchema };
const reasonSchemas = { params: idParamSchema, body: reasonBodySchema };
const noteSchemas = {
  params: idParamSchema,
  body: z.strictObject({ note: nullableTextSchema(500).default(null) }),
};

/** /api/v1/requisitions — branch purchase requisitions (SRM-01). */
export const requisitionsRouter: Router = Router();

const requisitionListSchemas = { query: requisitionListQuerySchema };
requisitionsRouter.get(
  "/",
  requireAuth(),
  requirePermission("requisition.create"),
  validate(requisitionListSchemas),
  async (req, res) => {
    const { query } = input(req, requisitionListSchemas);
    const result = await requisitions.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createRequisitionSchemas = { body: createRequisitionBodySchema };
requisitionsRouter.post(
  "/",
  requireAuth(),
  requirePermission("requisition.create"),
  requireBranch(),
  validate(createRequisitionSchemas),
  async (req, res) => {
    const { body } = input(req, createRequisitionSchemas);
    const { requisition, created } = await requisitions.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: requisition });
  },
);

const consolidateSchemas = { body: consolidateRequisitionsBodySchema };
requisitionsRouter.post(
  "/consolidate",
  requireAuth(),
  requirePermission("requisition.approve", "po.create"),
  validate(consolidateSchemas),
  async (req, res) => {
    const { body } = input(req, consolidateSchemas);
    res.status(201).json({ data: await requisitions.consolidate(authedCtx(req), body) });
  },
);

requisitionsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("requisition.create"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await requisitions.get(authedCtx(req), params.id) });
  },
);

const updateRequisitionSchemas = { params: idParamSchema, body: updateRequisitionBodySchema };
requisitionsRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("requisition.create"),
  validate(updateRequisitionSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateRequisitionSchemas);
    res.json({ data: await requisitions.update(authedCtx(req), params.id, body) });
  },
);

requisitionsRouter.post(
  "/:id/submit",
  requireAuth(),
  requirePermission("requisition.create"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await requisitions.submit(authedCtx(req), params.id) });
  },
);

const approveRequisitionSchemas = { params: idParamSchema, body: approveRequisitionBodySchema };
requisitionsRouter.post(
  "/:id/approve",
  requireAuth(),
  requirePermission("requisition.approve"),
  validate(approveRequisitionSchemas),
  async (req, res) => {
    const { params, body } = input(req, approveRequisitionSchemas);
    res.json({ data: await requisitions.approve(authedCtx(req), params.id, body) });
  },
);

requisitionsRouter.post(
  "/:id/reject",
  requireAuth(),
  requirePermission("requisition.approve"),
  validate(reasonSchemas),
  async (req, res) => {
    const { params, body } = input(req, reasonSchemas);
    res.json({ data: await requisitions.reject(authedCtx(req), params.id, body.reason) });
  },
);

requisitionsRouter.post(
  "/:id/cancel",
  requireAuth(),
  requirePermission("requisition.create"),
  validate(reasonSchemas),
  async (req, res) => {
    const { params, body } = input(req, reasonSchemas);
    res.json({ data: await requisitions.cancel(authedCtx(req), params.id, body.reason) });
  },
);

/** /api/v1/rfqs — requests for quotation, comparison and award (SRM-02). */
export const rfqsRouter: Router = Router();

const rfqListSchemas = { query: rfqListQuerySchema };
rfqsRouter.get(
  "/",
  requireAuth(),
  requirePermission("rfq.manage"),
  validate(rfqListSchemas),
  async (req, res) => {
    const { query } = input(req, rfqListSchemas);
    const result = await rfqs.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createRfqSchemas = { body: createRfqBodySchema };
rfqsRouter.post(
  "/",
  requireAuth(),
  requirePermission("rfq.manage"),
  requireBranch(),
  validate(createRfqSchemas),
  async (req, res) => {
    const { body } = input(req, createRfqSchemas);
    const { rfq, created } = await rfqs.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: rfq });
  },
);

rfqsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("rfq.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await rfqs.get(authedCtx(req), params.id) });
  },
);

const updateRfqSchemas = { params: idParamSchema, body: updateRfqBodySchema };
rfqsRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("rfq.manage"),
  validate(updateRfqSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateRfqSchemas);
    res.json({ data: await rfqs.update(authedCtx(req), params.id, body) });
  },
);

for (const [path, action] of [
  ["send", rfqs.send],
  ["close", rfqs.close],
] as const) {
  rfqsRouter.post(
    `/:id/${path}`,
    requireAuth(),
    requirePermission("rfq.manage"),
    validate(idSchemas),
    async (req, res) => {
      const { params } = input(req, idSchemas);
      res.json({ data: await action(authedCtx(req), params.id) });
    },
  );
}

rfqsRouter.post(
  "/:id/cancel",
  requireAuth(),
  requirePermission("rfq.manage"),
  validate(reasonSchemas),
  async (req, res) => {
    const { params, body } = input(req, reasonSchemas);
    res.json({ data: await rfqs.cancel(authedCtx(req), params.id, body.reason) });
  },
);

const quotationSchemas = { params: idParamSchema, body: quotationBodySchema };
rfqsRouter.post(
  "/:id/quotations",
  requireAuth(),
  requirePermission("rfq.manage", "cost.view"),
  validate(quotationSchemas),
  async (req, res) => {
    const { params, body } = input(req, quotationSchemas);
    res.json({ data: await rfqs.recordQuotation(authedCtx(req), params.id, body) });
  },
);

rfqsRouter.get(
  "/:id/comparison",
  requireAuth(),
  requirePermission("rfq.manage", "cost.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await rfqs.comparison(authedCtx(req), params.id) });
  },
);

const awardSchemas = { params: idParamSchema, body: awardRfqBodySchema };
rfqsRouter.post(
  "/:id/award",
  requireAuth(),
  requirePermission("rfq.award"),
  validate(awardSchemas),
  async (req, res) => {
    const { params, body } = input(req, awardSchemas);
    const context = authedCtx(req);
    if (body.createOrders && !context.actor.permissions.has("po.create")) {
      throw forbidden("Drafting the purchase orders needs the purchase-order permission", {
        missing: ["po.create"],
      });
    }
    res.json({ data: await rfqs.award(context, params.id, body) });
  },
);

/** /api/v1/supplier-price-lists — supplier costs from a date, with approval (SRM-11). */
export const supplierPriceListsRouter: Router = Router();

const priceListSchemas = { query: supplierPriceListListQuerySchema };
supplierPriceListsRouter.get(
  "/",
  requireAuth(),
  requirePermission("price_list.manage"),
  validate(priceListSchemas),
  async (req, res) => {
    const { query } = input(req, priceListSchemas);
    const result = await priceLists.list(query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const currentSchemas = { query: currentSupplierCostsQuerySchema };
supplierPriceListsRouter.get(
  "/current",
  requireAuth(),
  requirePermission("supplier.view", "cost.view"),
  validate(currentSchemas),
  async (req, res) => {
    const { query } = input(req, currentSchemas);
    res.json({ data: await priceLists.currentCosts(query.supplierId, query.on) });
  },
);

const createPriceListSchemas = { body: createSupplierPriceListBodySchema };
supplierPriceListsRouter.post(
  "/",
  requireAuth(),
  requirePermission("price_list.manage"),
  validate(createPriceListSchemas),
  async (req, res) => {
    const { body } = input(req, createPriceListSchemas);
    const { priceList, created } = await priceLists.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: priceList });
  },
);

supplierPriceListsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("price_list.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await priceLists.get(params.id) });
  },
);

const updatePriceListSchemas = { params: idParamSchema, body: updateSupplierPriceListBodySchema };
supplierPriceListsRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("price_list.manage"),
  validate(updatePriceListSchemas),
  async (req, res) => {
    const { params, body } = input(req, updatePriceListSchemas);
    res.json({ data: await priceLists.update(authedCtx(req), params.id, body) });
  },
);

supplierPriceListsRouter.post(
  "/:id/submit",
  requireAuth(),
  requirePermission("price_list.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await priceLists.submit(authedCtx(req), params.id) });
  },
);

supplierPriceListsRouter.post(
  "/:id/approve",
  requireAuth(),
  requirePermission("price_list.approve"),
  validate(noteSchemas),
  async (req, res) => {
    const { params, body } = input(req, noteSchemas);
    res.json({ data: await priceLists.approve(authedCtx(req), params.id, body.note) });
  },
);

supplierPriceListsRouter.post(
  "/:id/reject",
  requireAuth(),
  requirePermission("price_list.approve"),
  validate(reasonSchemas),
  async (req, res) => {
    const { params, body } = input(req, reasonSchemas);
    res.json({ data: await priceLists.reject(authedCtx(req), params.id, body.reason) });
  },
);
