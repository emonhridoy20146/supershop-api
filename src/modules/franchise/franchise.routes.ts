import {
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
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as investors from "./investors.service";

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
