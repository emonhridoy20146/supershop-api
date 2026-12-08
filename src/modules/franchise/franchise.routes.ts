import {
  createInvestorUserBodySchema,
  investorUserParamsSchema,
  reasonBodySchema,
  resetInvestorUserPasswordBodySchema,
  updateInvestorUserBodySchema,
  approveInvestorSettlementBodySchema,
  cancelInvestorSettlementBodySchema,
  createInvestorSettlementBodySchema,
  investorSettlementListQuerySchema,
  payInvestorSettlementBodySchema,
  createInvestorBodySchema,
  createInvestorChargeBodySchema,
  createInvestorStoreBodySchema,
  endInvestorStoreBodySchema,
  idParamSchema,
  investorChargeListQuerySchema,
  investorLedgerQuerySchema,
  investorListQuerySchema,
  investorStoreListQuerySchema,
  investorStorePnlQuerySchema,
  updateInvestorBodySchema,
  updateInvestorStoreBodySchema,
  voidInvestorChargeBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { sendPdf } from "../../lib/pdf";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as investors from "./investors.service";
import * as settlements from "./settlements.service";
import * as investorUsers from "./investor-users.service";
import * as portal from "./investor-portal.service";

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const idSchemas = { params: idParamSchema };
const created = (isNew: boolean) => (isNew ? HTTP_CREATED : HTTP_OK);

/** /api/v1/investors — store investors and their accounts (FRN-01, D-220). */
export const investorsRouter: Router = Router();
investorsRouter.use(requireAuth());

const investorListSchemas = { query: investorListQuerySchema };
investorsRouter.get(
  "/",
  requirePermission("investor.view"),
  validate(investorListSchemas),
  async (req, res) => {
    const { query } = input(req, investorListSchemas);
    const { rows, total } = await investors.listInvestors(query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createInvestorSchemas = { body: createInvestorBodySchema };
investorsRouter.post(
  "/",
  requirePermission("investor.manage"),
  validate(createInvestorSchemas),
  async (req, res) => {
    const { body } = input(req, createInvestorSchemas);
    const result = await investors.createInvestor(authedCtx(req), body);
    res.status(created(result.created)).json({ data: result.investor });
  },
);

investorsRouter.get(
  "/:id",
  requirePermission("investor.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await investors.getInvestor(params.id) });
  },
);

const updateInvestorSchemas = { params: idParamSchema, body: updateInvestorBodySchema };
investorsRouter.patch(
  "/:id",
  requirePermission("investor.manage"),
  validate(updateInvestorSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateInvestorSchemas);
    res.json({ data: await investors.updateInvestor(authedCtx(req), params.id, body) });
  },
);

const ledgerSchemas = { params: idParamSchema, query: investorLedgerQuerySchema };
investorsRouter.get(
  "/:id/ledger",
  requirePermission("investor.view"),
  validate(ledgerSchemas),
  async (req, res) => {
    const { params, query } = input(req, ledgerSchemas);
    res.json({ data: await investors.ledger(params.id, query) });
  },
);

/** /api/v1/investor-stores — agreements and store P&L to gross margin (FRN-01, 02). */
export const investorStoresRouter: Router = Router();
investorStoresRouter.use(requireAuth());

const storeListSchemas = { query: investorStoreListQuerySchema };
investorStoresRouter.get(
  "/",
  requirePermission("investor.view"),
  validate(storeListSchemas),
  async (req, res) => {
    const { query } = input(req, storeListSchemas);
    const { rows, total } = await investors.listStores(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createStoreSchemas = { body: createInvestorStoreBodySchema };
investorStoresRouter.post(
  "/",
  requirePermission("investor.manage"),
  validate(createStoreSchemas),
  async (req, res) => {
    const { body } = input(req, createStoreSchemas);
    const result = await investors.createStore(authedCtx(req), body);
    res.status(created(result.created)).json({ data: result.store });
  },
);

investorStoresRouter.get(
  "/:id",
  requirePermission("investor.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await investors.getStore(authedCtx(req), params.id) });
  },
);

const updateStoreSchemas = { params: idParamSchema, body: updateInvestorStoreBodySchema };
investorStoresRouter.patch(
  "/:id",
  requirePermission("investor.manage"),
  validate(updateStoreSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateStoreSchemas);
    res.json({ data: await investors.updateStore(authedCtx(req), params.id, body) });
  },
);

const endStoreSchemas = { params: idParamSchema, body: endInvestorStoreBodySchema };
investorStoresRouter.post(
  "/:id/end",
  requirePermission("investor.manage"),
  validate(endStoreSchemas),
  async (req, res) => {
    const { params, body } = input(req, endStoreSchemas);
    res.json({ data: await investors.endStore(authedCtx(req), params.id, body) });
  },
);

const pnlSchemas = { params: idParamSchema, query: investorStorePnlQuerySchema };
investorStoresRouter.get(
  "/:id/pnl",
  requirePermission("investor.view"),
  validate(pnlSchemas),
  async (req, res) => {
    const { params, query } = input(req, pnlSchemas);
    res.json({ data: await investors.storePnl(authedCtx(req), params.id, query) });
  },
);

/** /api/v1/investor-charges — rent, electricity and maintenance charged to investors (FRN-04). */
export const investorChargesRouter: Router = Router();
investorChargesRouter.use(requireAuth());

const chargeListSchemas = { query: investorChargeListQuerySchema };
investorChargesRouter.get(
  "/",
  requirePermission("investor.view"),
  validate(chargeListSchemas),
  async (req, res) => {
    const { query } = input(req, chargeListSchemas);
    const { rows, total } = await investors.listCharges(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createChargeSchemas = { body: createInvestorChargeBodySchema };
investorChargesRouter.post(
  "/",
  requirePermission("investor.charge"),
  validate(createChargeSchemas),
  async (req, res) => {
    const { body } = input(req, createChargeSchemas);
    const result = await investors.createCharge(authedCtx(req), body);
    res.status(created(result.created)).json({ data: result.charge });
  },
);

investorChargesRouter.get(
  "/:id",
  requirePermission("investor.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await investors.getCharge(authedCtx(req), params.id) });
  },
);

const voidChargeSchemas = { params: idParamSchema, body: voidInvestorChargeBodySchema };
investorChargesRouter.post(
  "/:id/void",
  requirePermission("investor.charge"),
  validate(voidChargeSchemas),
  async (req, res) => {
    const { params, body } = input(req, voidChargeSchemas);
    res.json({ data: await investors.voidCharge(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/investor-settlements — profit-share settlements and their payment (FRN-03, D-221). */
export const investorSettlementsRouter: Router = Router();
investorSettlementsRouter.use(requireAuth());

const settlementListSchemas = { query: investorSettlementListQuerySchema };
investorSettlementsRouter.get(
  "/",
  requirePermission("investor.view"),
  validate(settlementListSchemas),
  async (req, res) => {
    const { query } = input(req, settlementListSchemas);
    const { rows, total } = await settlements.listSettlements(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createSettlementSchemas = { body: createInvestorSettlementBodySchema };
investorSettlementsRouter.post(
  "/",
  requirePermission("investor.settle"),
  validate(createSettlementSchemas),
  async (req, res) => {
    const { body } = input(req, createSettlementSchemas);
    const result = await settlements.createSettlement(authedCtx(req), body);
    res.status(created(result.created)).json({ data: result.settlement });
  },
);

investorSettlementsRouter.get(
  "/:id",
  requirePermission("investor.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await settlements.getSettlement(authedCtx(req), params.id) });
  },
);

investorSettlementsRouter.get(
  "/:id/statement.pdf",
  requirePermission("investor.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    const pdf = await settlements.settlementPdf(authedCtx(req), params.id);
    sendPdf(res, pdf.bytes, pdf.fileName);
  },
);

const approveSettlementSchemas = {
  params: idParamSchema,
  body: approveInvestorSettlementBodySchema,
};
investorSettlementsRouter.post(
  "/:id/approve",
  requirePermission("investor.settle"),
  validate(approveSettlementSchemas),
  async (req, res) => {
    const { params, body } = input(req, approveSettlementSchemas);
    res.json({ data: await settlements.approveSettlement(authedCtx(req), params.id, body) });
  },
);

const cancelSettlementSchemas = { params: idParamSchema, body: cancelInvestorSettlementBodySchema };
investorSettlementsRouter.post(
  "/:id/cancel",
  requirePermission("investor.settle"),
  validate(cancelSettlementSchemas),
  async (req, res) => {
    const { params, body } = input(req, cancelSettlementSchemas);
    res.json({ data: await settlements.cancelSettlement(authedCtx(req), params.id, body) });
  },
);

const paySettlementSchemas = { params: idParamSchema, body: payInvestorSettlementBodySchema };
investorSettlementsRouter.post(
  "/:id/payment",
  requirePermission("investor.settle"),
  validate(paySettlementSchemas),
  async (req, res) => {
    const { params, body } = input(req, paySettlementSchemas);
    res.json({ data: await settlements.paySettlement(authedCtx(req), params.id, body) });
  },
);

// Investor-portal sign-ins, kept by staff (FRN-05, D-222) ----------------------------------------

const canManagePortal = requirePermission("investor.portal.manage");
investorsRouter.get("/:id/users", canManagePortal, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await investorUsers.list(params.id) });
});

const createUserSchemas = { params: idParamSchema, body: createInvestorUserBodySchema };
investorsRouter.post(
  "/:id/users",
  canManagePortal,
  validate(createUserSchemas),
  async (req, res) => {
    const { params, body } = input(req, createUserSchemas);
    const { result, created: isNew } = await investorUsers.create(authedCtx(req), params.id, body);
    res.status(created(isNew)).json({ data: result });
  },
);

const updateUserSchemas = { params: investorUserParamsSchema, body: updateInvestorUserBodySchema };
investorsRouter.patch(
  "/:id/users/:userId",
  canManagePortal,
  validate(updateUserSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateUserSchemas);
    res.json({ data: await investorUsers.update(authedCtx(req), params.id, params.userId, body) });
  },
);

const deactivateUserSchemas = { params: investorUserParamsSchema, body: reasonBodySchema };
investorsRouter.post(
  "/:id/users/:userId/deactivate",
  canManagePortal,
  validate(deactivateUserSchemas),
  async (req, res) => {
    const { params, body } = input(req, deactivateUserSchemas);
    res.json({
      data: await investorUsers.setActive(
        authedCtx(req),
        params.id,
        params.userId,
        false,
        body.reason,
      ),
    });
  },
);

const userSchemas = { params: investorUserParamsSchema };
investorsRouter.post(
  "/:id/users/:userId/activate",
  canManagePortal,
  validate(userSchemas),
  async (req, res) => {
    const { params } = input(req, userSchemas);
    res.json({
      data: await investorUsers.setActive(authedCtx(req), params.id, params.userId, true, null),
    });
  },
);

const resetUserSchemas = {
  params: investorUserParamsSchema,
  body: resetInvestorUserPasswordBodySchema,
};
investorsRouter.post(
  "/:id/users/:userId/reset-password",
  canManagePortal,
  validate(resetUserSchemas),
  async (req, res) => {
    const { params, body } = input(req, resetUserSchemas);
    res.json({
      data: await investorUsers.resetPassword(
        authedCtx(req),
        params.id,
        params.userId,
        body.password,
      ),
    });
  },
);

/**
 * /api/v1/investor-portal — an investor's own stores, settlements, charges and account (FRN-05,
 * D-222). Investor accounts only (`investor_portal.access`); read only, under row-level security.
 */
export const investorPortalRouter: Router = Router();
investorPortalRouter.use(requireAuth(), requirePermission("investor_portal.access"));

investorPortalRouter.get("/", async (req, res) => {
  res.json({ data: await portal.overview(authedCtx(req)) });
});

investorPortalRouter.get("/stores/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await portal.store(authedCtx(req), params.id) });
});

const portalPnlSchemas = { params: idParamSchema, query: investorStorePnlQuerySchema };
investorPortalRouter.get("/stores/:id/pnl", validate(portalPnlSchemas), async (req, res) => {
  const { params, query } = input(req, portalPnlSchemas);
  res.json({ data: await portal.storePnl(authedCtx(req), params.id, query) });
});

const portalSettlementSchemas = { query: investorSettlementListQuerySchema };
investorPortalRouter.get("/settlements", validate(portalSettlementSchemas), async (req, res) => {
  const { query } = input(req, portalSettlementSchemas);
  const { rows, total } = await portal.settlements(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

investorPortalRouter.get("/settlements/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await portal.settlement(authedCtx(req), params.id) });
});

investorPortalRouter.get(
  "/settlements/:id/statement.pdf",
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    const pdf = await portal.settlementPdf(authedCtx(req), params.id);
    sendPdf(res, pdf.bytes, pdf.fileName);
  },
);

const portalChargeSchemas = { query: investorChargeListQuerySchema };
investorPortalRouter.get("/charges", validate(portalChargeSchemas), async (req, res) => {
  const { query } = input(req, portalChargeSchemas);
  const { rows, total } = await portal.charges(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const portalLedgerSchemas = { query: investorLedgerQuerySchema };
investorPortalRouter.get("/ledger", validate(portalLedgerSchemas), async (req, res) => {
  const { query } = input(req, portalLedgerSchemas);
  res.json({ data: await portal.ledger(authedCtx(req), query) });
});
