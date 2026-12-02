import {
  createDepreciationRunBodySchema,
  createFixedAssetBodySchema,
  createLoanBodySchema,
  depreciationRunListQuerySchema,
  disposeFixedAssetBodySchema,
  fixedAssetListQuerySchema,
  idParamSchema,
  loanListQuerySchema,
  repayLoanBodySchema,
  updateFixedAssetBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as assets from "./assets.service";
import * as loans from "./loans.service";

const idSchemas = { params: idParamSchema };

/** /api/v1/fixed-assets — the fixed asset register (FIN-02, FIN-14). */
export const fixedAssetsRouter: Router = Router();
fixedAssetsRouter.use(requireAuth());

const assetListSchemas = { query: fixedAssetListQuerySchema };
fixedAssetsRouter.get(
  "/",
  requirePermission("asset.view"),
  validate(assetListSchemas),
  async (req, res) => {
    const { query } = input(req, assetListSchemas);
    const { rows, total } = await assets.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createAssetSchemas = { body: createFixedAssetBodySchema };
fixedAssetsRouter.post(
  "/",
  requirePermission("asset.manage"),
  validate(createAssetSchemas),
  async (req, res) => {
    const { body } = input(req, createAssetSchemas);
    const { asset, created } = await assets.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: asset });
  },
);

fixedAssetsRouter.get(
  "/:id",
  requirePermission("asset.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await assets.get(authedCtx(req), params.id) });
  },
);

const updateAssetSchemas = { params: idParamSchema, body: updateFixedAssetBodySchema };
fixedAssetsRouter.patch(
  "/:id",
  requirePermission("asset.manage"),
  validate(updateAssetSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateAssetSchemas);
    res.json({ data: await assets.update(authedCtx(req), params.id, body) });
  },
);

const disposeSchemas = { params: idParamSchema, body: disposeFixedAssetBodySchema };
fixedAssetsRouter.post(
  "/:id/dispose",
  requirePermission("asset.manage"),
  validate(disposeSchemas),
  async (req, res) => {
    const { params, body } = input(req, disposeSchemas);
    res.json({ data: await assets.dispose(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/depreciation-runs — monthly depreciation per book (FIN-02, FIN-14). */
export const depreciationRunsRouter: Router = Router();
depreciationRunsRouter.use(requireAuth());

const runListSchemas = { query: depreciationRunListQuerySchema };
depreciationRunsRouter.get(
  "/",
  requirePermission("asset.view"),
  validate(runListSchemas),
  async (req, res) => {
    const { query } = input(req, runListSchemas);
    const { rows, total } = await assets.listRuns(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const runSchemas = { body: createDepreciationRunBodySchema };
depreciationRunsRouter.post(
  "/",
  requirePermission("asset.manage"),
  validate(runSchemas),
  async (req, res) => {
    const { body } = input(req, runSchemas);
    const { run, created } = await assets.run(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: run });
  },
);

depreciationRunsRouter.get(
  "/:id",
  requirePermission("asset.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await assets.getDepreciationRun(authedCtx(req), params.id) });
  },
);

/** /api/v1/loans — loans, leases and owner financing with their schedules (FIN-09). */
export const loansRouter: Router = Router();
loansRouter.use(requireAuth());

const loanListSchemas = { query: loanListQuerySchema };
loansRouter.get(
  "/",
  requirePermission("loan.view"),
  validate(loanListSchemas),
  async (req, res) => {
    const { query } = input(req, loanListSchemas);
    const { rows, total } = await loans.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createLoanSchemas = { body: createLoanBodySchema };
loansRouter.post(
  "/",
  requirePermission("loan.manage"),
  validate(createLoanSchemas),
  async (req, res) => {
    const { body } = input(req, createLoanSchemas);
    const { loan, created } = await loans.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: loan });
  },
);

loansRouter.get("/:id", requirePermission("loan.view"), validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await loans.get(authedCtx(req), params.id) });
});

const repaySchemas = { params: idParamSchema, body: repayLoanBodySchema };
loansRouter.post(
  "/:id/repayments",
  requirePermission("loan.manage"),
  validate(repaySchemas),
  async (req, res) => {
    const { params, body } = input(req, repaySchemas);
    res.json({ data: await loans.repay(authedCtx(req), params.id, body) });
  },
);
