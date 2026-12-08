import {
  adjustPointsBodySchema,
  createCustomerBodySchema,
  createCustomerGroupBodySchema,
  customerAddressBodySchema,
  customerAddressParamsSchema,
  customerGroupListQuerySchema,
  customerListQuerySchema,
  customerLookupQuerySchema,
  customerSalesQuerySchema,
  idParamSchema,
  loyaltyEnrolmentBodySchema,
  pointsLedgerQuerySchema,
  updateCustomerAddressBodySchema,
  updateCustomerBodySchema,
  updateCustomerGroupBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { customerSearchLimiter } from "../../middleware/rate-limit";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import { customerInsights } from "../analytics/insights.service";
import * as customersService from "./customers.service";

const idSchemas = { params: idParamSchema };

/** /api/v1/customer-groups — groups with a member discount and promotion eligibility (CUS-04). */
export const customerGroupsRouter: Router = Router();

const groupListSchemas = { query: customerGroupListQuerySchema };
customerGroupsRouter.get(
  "/",
  requireAuth(),
  requirePermission("customer.view"),
  validate(groupListSchemas),
  async (req, res) => {
    const { query } = input(req, groupListSchemas);
    const result = await customersService.listGroups(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const groupCreateSchemas = { body: createCustomerGroupBodySchema };
customerGroupsRouter.post(
  "/",
  requireAuth(),
  requirePermission("customer_group.manage"),
  validate(groupCreateSchemas),
  async (req, res) => {
    const { body } = input(req, groupCreateSchemas);
    const { group, created } = await customersService.createGroup(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: group });
  },
);

customerGroupsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("customer.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await customersService.getGroup(authedCtx(req), params.id) });
  },
);

const groupUpdateSchemas = { params: idParamSchema, body: updateCustomerGroupBodySchema };
customerGroupsRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("customer_group.manage"),
  validate(groupUpdateSchemas),
  async (req, res) => {
    const { params, body } = input(req, groupUpdateSchemas);
    res.json({ data: await customersService.updateGroup(authedCtx(req), params.id, body) });
  },
);

for (const [path, isActive] of [
  ["deactivate", false],
  ["activate", true],
] as const) {
  customerGroupsRouter.post(
    `/:id/${path}`,
    requireAuth(),
    requirePermission("customer_group.manage"),
    validate(idSchemas),
    async (req, res) => {
      const { params } = input(req, idSchemas);
      res.json({
        data: await customersService.setGroupActive(authedCtx(req), params.id, isActive),
      });
    },
  );
}

/** /api/v1/customers — the customer master, addresses, points and purchase history (CUS-01…03). */
export const customersRouter: Router = Router();

const listSchemas = { query: customerListQuerySchema };
// Browsing and searching the list shows who the customers are (AUTH-14/15): details only.
customersRouter.get(
  "/",
  requireAuth(),
  customerSearchLimiter,
  requirePermission("customer.view_details"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await customersService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const lookupSchemas = { query: customerLookupQuerySchema };
customersRouter.get(
  "/lookup",
  requireAuth(),
  customerSearchLimiter,
  requirePermission("customer.view"),
  validate(lookupSchemas),
  async (req, res) => {
    const { query } = input(req, lookupSchemas);
    res.json({ data: await customersService.lookup(authedCtx(req), query) });
  },
);

const createSchemas = { body: createCustomerBodySchema };
customersRouter.post(
  "/",
  requireAuth(),
  requirePermission("customer.create"),
  optionalBranch(),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { customer, created } = await customersService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: customer });
  },
);

customersRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("customer.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await customersService.get(authedCtx(req), params.id) });
  },
);

const updateSchemas = { params: idParamSchema, body: updateCustomerBodySchema };
customersRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("customer.update"),
  optionalBranch(),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await customersService.update(authedCtx(req), params.id, body) });
  },
);

for (const [path, isActive] of [
  ["deactivate", false],
  ["activate", true],
] as const) {
  customersRouter.post(
    `/:id/${path}`,
    requireAuth(),
    requirePermission("customer.update"),
    optionalBranch(),
    validate(idSchemas),
    async (req, res) => {
      const { params } = input(req, idSchemas);
      res.json({ data: await customersService.setActive(authedCtx(req), params.id, isActive) });
    },
  );
}

// CUS-07 / CUS-13 (D-201): loyalty enrolment at the counter, with the customer's consent.
const enrolSchemas = { params: idParamSchema, body: loyaltyEnrolmentBodySchema };
customersRouter.post(
  "/:id/loyalty-enrolment",
  requireAuth(),
  requirePermission("customer.loyalty_enrol"),
  optionalBranch(),
  validate(enrolSchemas),
  async (req, res) => {
    const { params, body } = input(req, enrolSchemas);
    const { customer, created } = await customersService.enrolLoyalty(
      authedCtx(req),
      params.id,
      body,
    );
    res.status(created ? 201 : 200).json({ data: customer });
  },
);

const addressCreateSchemas = { params: idParamSchema, body: customerAddressBodySchema };
customersRouter.post(
  "/:id/addresses",
  requireAuth(),
  requirePermission("customer.update"),
  optionalBranch(),
  validate(addressCreateSchemas),
  async (req, res) => {
    const { params, body } = input(req, addressCreateSchemas);
    res
      .status(201)
      .json({ data: await customersService.addAddress(authedCtx(req), params.id, body) });
  },
);

const addressUpdateSchemas = {
  params: customerAddressParamsSchema,
  body: updateCustomerAddressBodySchema,
};
customersRouter.patch(
  "/:id/addresses/:addressId",
  requireAuth(),
  requirePermission("customer.update"),
  optionalBranch(),
  validate(addressUpdateSchemas),
  async (req, res) => {
    const { params, body } = input(req, addressUpdateSchemas);
    res.json({
      data: await customersService.updateAddress(authedCtx(req), params.id, params.addressId, body),
    });
  },
);

const addressSchemas = { params: customerAddressParamsSchema };
customersRouter.delete(
  "/:id/addresses/:addressId",
  requireAuth(),
  requirePermission("customer.update"),
  optionalBranch(),
  validate(addressSchemas),
  async (req, res) => {
    const { params } = input(req, addressSchemas);
    res.json({
      data: await customersService.removeAddress(authedCtx(req), params.id, params.addressId),
    });
  },
);

customersRouter.get(
  "/:id/points",
  requireAuth(),
  requirePermission("customer.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await customersService.pointsSummary(authedCtx(req), params.id) });
  },
);

const insightSchemas = { params: idParamSchema };
/** MKT-11: buying pattern for the customer 360 view (D-176). */
customersRouter.get(
  "/:id/insights",
  requireAuth(),
  requirePermission("customer.view_details"),
  validate(insightSchemas),
  async (req, res) => {
    const { params } = input(req, insightSchemas);
    res.json({ data: await customerInsights(authedCtx(req), params.id) });
  },
);

const ledgerSchemas = { params: idParamSchema, query: pointsLedgerQuerySchema };
customersRouter.get(
  "/:id/points/ledger",
  requireAuth(),
  requirePermission("customer.view_details"),
  validate(ledgerSchemas),
  async (req, res) => {
    const { params, query } = input(req, ledgerSchemas);
    const result = await customersService.pointsLedger(authedCtx(req), params.id, query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const adjustSchemas = { params: idParamSchema, body: adjustPointsBodySchema };
customersRouter.post(
  "/:id/points/adjust",
  requireAuth(),
  requirePermission("points.adjust"),
  optionalBranch(),
  validate(adjustSchemas),
  async (req, res) => {
    const { params, body } = input(req, adjustSchemas);
    const { summary, created } = await customersService.adjustPoints(
      authedCtx(req),
      params.id,
      body,
    );
    res.status(created ? 201 : 200).json({ data: summary });
  },
);

const salesSchemas = { params: idParamSchema, query: customerSalesQuerySchema };
customersRouter.get(
  "/:id/sales",
  requireAuth(),
  requirePermission("customer.view_details"),
  validate(salesSchemas),
  async (req, res) => {
    const { params, query } = input(req, salesSchemas);
    const result = await customersService.purchaseHistory(authedCtx(req), params.id, query);
    res.json({
      data: result.rows,
      meta: { ...listMeta(query, result.total), summary: result.summary },
    });
  },
);
