import {
  addSupplierAccountBodySchema,
  createSupplierBodySchema,
  idParamSchema,
  reasonBodySchema,
  supplierAccountParamsSchema,
  supplierLedgerQuerySchema,
  supplierListQuerySchema,
  supplierProductBodySchema,
  supplierProductListQuerySchema,
  supplierProductParamsSchema,
  updateSupplierAccountBodySchema,
  updateSupplierBodySchema,
  variantSuppliersQuerySchema,
  createSupplierUserBodySchema,
  resetSupplierUserPasswordBodySchema,
  supplierUserParamsSchema,
  updateSupplierUserBodySchema,
  complianceRequestListQuerySchema,
  decideComplianceRequestBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as compliance from "./compliance.service";
import * as supplierLedgerService from "./supplier-ledger.service";
import * as supplierProductsService from "./supplier-products.service";
import * as supplierUsersService from "./supplier-users.service";
import * as suppliersService from "./suppliers.service";

/** /api/v1/suppliers — supplier master, payout accounts, product list and ledger (PUR-01, PUR-02). */
export const suppliersRouter: Router = Router();

const listSchemas = { query: supplierListQuerySchema };
suppliersRouter.get(
  "/",
  requireAuth(),
  requirePermission("supplier.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await suppliersService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createSchemas = { body: createSupplierBodySchema };
suppliersRouter.post(
  "/",
  requireAuth(),
  requirePermission("supplier.manage"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { supplier, created } = await suppliersService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: supplier });
  },
);

const idSchemas = { params: idParamSchema };
suppliersRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("supplier.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await suppliersService.get(authedCtx(req), params.id) });
  },
);

const updateSchemas = { params: idParamSchema, body: updateSupplierBodySchema };
suppliersRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("supplier.manage"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await suppliersService.update(authedCtx(req), params.id, body) });
  },
);

const deactivateSchemas = { params: idParamSchema, body: reasonBodySchema };
suppliersRouter.post(
  "/:id/deactivate",
  requireAuth(),
  requirePermission("supplier.manage"),
  validate(deactivateSchemas),
  async (req, res) => {
    const { params, body } = input(req, deactivateSchemas);
    res.json({
      data: await suppliersService.setActive(authedCtx(req), params.id, false, body.reason),
    });
  },
);

suppliersRouter.post(
  "/:id/activate",
  requireAuth(),
  requirePermission("supplier.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await suppliersService.setActive(authedCtx(req), params.id, true, null) });
  },
);

// Supplier-portal users (AUTH-05)

const canManagePortal = requirePermission("supplier.portal.manage");
const supplierIdSchemas = { params: idParamSchema };
suppliersRouter.get(
  "/:id/users",
  requireAuth(),
  canManagePortal,
  validate(supplierIdSchemas),
  async (req, res) => {
    const { params } = input(req, supplierIdSchemas);
    res.json({ data: await supplierUsersService.list(params.id) });
  },
);

const createUserSchemas = { params: idParamSchema, body: createSupplierUserBodySchema };
suppliersRouter.post(
  "/:id/users",
  requireAuth(),
  canManagePortal,
  validate(createUserSchemas),
  async (req, res) => {
    const { params, body } = input(req, createUserSchemas);
    const { result, created } = await supplierUsersService.create(authedCtx(req), params.id, body);
    res.status(created ? 201 : 200).json({ data: result });
  },
);

const updateUserSchemas = { params: supplierUserParamsSchema, body: updateSupplierUserBodySchema };
suppliersRouter.patch(
  "/:id/users/:userId",
  requireAuth(),
  canManagePortal,
  validate(updateUserSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateUserSchemas);
    res.json({
      data: await supplierUsersService.update(authedCtx(req), params.id, params.userId, body),
    });
  },
);

const deactivateUserSchemas = { params: supplierUserParamsSchema, body: reasonBodySchema };
suppliersRouter.post(
  "/:id/users/:userId/deactivate",
  requireAuth(),
  canManagePortal,
  validate(deactivateUserSchemas),
  async (req, res) => {
    const { params, body } = input(req, deactivateUserSchemas);
    res.json({
      data: await supplierUsersService.setActive(
        authedCtx(req),
        params.id,
        params.userId,
        false,
        body.reason,
      ),
    });
  },
);

const userSchemas = { params: supplierUserParamsSchema };
suppliersRouter.post(
  "/:id/users/:userId/activate",
  requireAuth(),
  canManagePortal,
  validate(userSchemas),
  async (req, res) => {
    const { params } = input(req, userSchemas);
    res.json({
      data: await supplierUsersService.setActive(
        authedCtx(req),
        params.id,
        params.userId,
        true,
        null,
      ),
    });
  },
);

const resetUserSchemas = {
  params: supplierUserParamsSchema,
  body: resetSupplierUserPasswordBodySchema,
};
suppliersRouter.post(
  "/:id/users/:userId/reset-password",
  requireAuth(),
  canManagePortal,
  validate(resetUserSchemas),
  async (req, res) => {
    const { params, body } = input(req, resetUserSchemas);
    res.json({
      data: await supplierUsersService.resetPassword(
        authedCtx(req),
        params.id,
        params.userId,
        body.password,
      ),
    });
  },
);

// Payout accounts (PAY-10). Each answer is the supplier, because a new default changes its siblings.

const addAccountSchemas = { params: idParamSchema, body: addSupplierAccountBodySchema };
suppliersRouter.post(
  "/:id/accounts",
  requireAuth(),
  requirePermission("supplier.manage"),
  validate(addAccountSchemas),
  async (req, res) => {
    const { params, body } = input(req, addAccountSchemas);
    const { supplier, created } = await suppliersService.addAccount(
      authedCtx(req),
      params.id,
      body,
    );
    res.status(created ? 201 : 200).json({ data: supplier });
  },
);

const updateAccountSchemas = {
  params: supplierAccountParamsSchema,
  body: updateSupplierAccountBodySchema,
};
suppliersRouter.patch(
  "/:id/accounts/:accountId",
  requireAuth(),
  requirePermission("supplier.manage"),
  validate(updateAccountSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateAccountSchemas);
    res.json({
      data: await suppliersService.updateAccount(authedCtx(req), params.id, params.accountId, body),
    });
  },
);

const accountSchemas = { params: supplierAccountParamsSchema };
suppliersRouter.post(
  "/:id/accounts/:accountId/deactivate",
  requireAuth(),
  requirePermission("supplier.manage"),
  validate(accountSchemas),
  async (req, res) => {
    const { params } = input(req, accountSchemas);
    res.json({
      data: await suppliersService.deactivateAccount(authedCtx(req), params.id, params.accountId),
    });
  },
);

// Supplier–product list (PUR-02, PUR-10)

const productListSchemas = { params: idParamSchema, query: supplierProductListQuerySchema };
suppliersRouter.get(
  "/:id/products",
  requireAuth(),
  requirePermission("supplier.view"),
  validate(productListSchemas),
  async (req, res) => {
    const { params, query } = input(req, productListSchemas);
    const result = await supplierProductsService.list(authedCtx(req), params.id, query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const productUpsertSchemas = {
  params: supplierProductParamsSchema,
  body: supplierProductBodySchema,
};
suppliersRouter.put(
  "/:id/products/:variantId",
  requireAuth(),
  requirePermission("supplier.manage"),
  validate(productUpsertSchemas),
  async (req, res) => {
    const { params, body } = input(req, productUpsertSchemas);
    const { product, created } = await supplierProductsService.upsert(
      authedCtx(req),
      params.id,
      params.variantId,
      body,
    );
    res.status(created ? 201 : 200).json({ data: product });
  },
);

const productSchemas = { params: supplierProductParamsSchema };
suppliersRouter.delete(
  "/:id/products/:variantId",
  requireAuth(),
  requirePermission("supplier.manage"),
  validate(productSchemas),
  async (req, res) => {
    const { params } = input(req, productSchemas);
    await supplierProductsService.remove(authedCtx(req), params.id, params.variantId);
    res.status(204).end();
  },
);

// Supplier ledger (statement of what is owed)

const ledgerSchemas = { params: idParamSchema, query: supplierLedgerQuerySchema };
suppliersRouter.get(
  "/:id/ledger",
  requireAuth(),
  requirePermission("supplier_payment.view"),
  validate(ledgerSchemas),
  async (req, res) => {
    const { params, query } = input(req, ledgerSchemas);
    const result = await supplierLedgerService.statement(authedCtx(req), params.id, query);
    res.json({ data: result.ledger, meta: listMeta(query, result.total) });
  },
);

/** /api/v1/supplier-products — the suppliers of one SKU, for the product page and order proposals. */
export const supplierProductsRouter: Router = Router();

const variantSuppliersSchemas = { query: variantSuppliersQuerySchema };
supplierProductsRouter.get(
  "/",
  requireAuth(),
  requirePermission("supplier.view"),
  validate(variantSuppliersSchemas),
  async (req, res) => {
    const { query } = input(req, variantSuppliersSchemas);
    res.json({ data: await supplierProductsService.listForVariant(authedCtx(req), query) });
  },
);

/** SUP-14: a supplier's compliance profile (staff view). */
suppliersRouter.get(
  "/:id/compliance",
  requireAuth(),
  requirePermission("supplier.view"),
  validate({ params: idParamSchema }),
  async (req, res) => {
    const { params } = input(req, { params: idParamSchema });
    res.json({ data: await compliance.profile(params.id) });
  },
);

/** /api/v1/supplier-compliance-requests — suppliers' compliance updates to verify (SUP-14). */
export const supplierComplianceRequestsRouter: Router = Router();
supplierComplianceRequestsRouter.use(requireAuth());

const complianceListSchemas = { query: complianceRequestListQuerySchema };
supplierComplianceRequestsRouter.get(
  "/",
  requirePermission("supplier.view"),
  validate(complianceListSchemas),
  async (req, res) => {
    const { query } = input(req, complianceListSchemas);
    const { rows, total } = await compliance.listRequests(query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

supplierComplianceRequestsRouter.get(
  "/:id",
  requirePermission("supplier.view"),
  validate({ params: idParamSchema }),
  async (req, res) => {
    const { params } = input(req, { params: idParamSchema });
    res.json({ data: await compliance.getRequest(params.id) });
  },
);

const complianceDecideSchemas = {
  params: idParamSchema,
  body: decideComplianceRequestBodySchema,
};
supplierComplianceRequestsRouter.post(
  "/:id/decide",
  requirePermission("supplier.manage"),
  validate(complianceDecideSchemas),
  async (req, res) => {
    const { params, body } = input(req, complianceDecideSchemas);
    res.json({ data: await compliance.decideRequest(authedCtx(req), params.id, body) });
  },
);
