import {
  adjustAdvanceTaxBodySchema,
  advanceTaxListQuerySchema,
  createLeaseBodySchema,
  idParamSchema,
  leaseListQuerySchema,
  leaseRunBodySchema,
  leaseTaxQuerySchema,
  recordAdvanceTaxBodySchema,
  renewLeaseBodySchema,
  terminateLeaseBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as leases from "./leases.service";
import * as taxCompliance from "./tax-compliance.service";

const idSchemas = { params: idParamSchema };

/** /api/v1/leases — IFRS 16 leases with their schedule and monthly booking (FIN-13, FIN-19). */
export const leasesRouter: Router = Router();
leasesRouter.use(requireAuth());

const listSchemas = { query: leaseListQuerySchema };
leasesRouter.get("/", requirePermission("asset.view"), validate(listSchemas), async (req, res) => {
  const { query } = input(req, listSchemas);
  const { rows, total } = await leases.list(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const createSchemas = { body: createLeaseBodySchema };
leasesRouter.post(
  "/",
  requirePermission("asset.manage"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { lease, created } = await leases.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: lease });
  },
);

const runSchemas = { body: leaseRunBodySchema };
leasesRouter.post(
  "/run",
  requirePermission("asset.manage"),
  validate(runSchemas),
  async (req, res) => {
    const { body } = input(req, runSchemas);
    res.json({ data: await leases.bookMonth(authedCtx(req), body.month) });
  },
);

const taxSchemas = { query: leaseTaxQuerySchema };
leasesRouter.get(
  "/tax",
  requirePermission("asset.view"),
  validate(taxSchemas),
  async (req, res) => {
    const { query } = input(req, taxSchemas);
    res.json({ data: await leases.taxReport(authedCtx(req), query.fiscalYearStart) });
  },
);

// D-159 (Q-FIN13): renewal and early termination.
const renewSchemas = { params: idParamSchema, body: renewLeaseBodySchema };
leasesRouter.post(
  "/:id/renew",
  requirePermission("asset.manage"),
  validate(renewSchemas),
  async (req, res) => {
    const { params, body } = input(req, renewSchemas);
    res.json({ data: await leases.renew(authedCtx(req), params.id, body) });
  },
);

const terminateSchemas = { params: idParamSchema, body: terminateLeaseBodySchema };
leasesRouter.post(
  "/:id/terminate",
  requirePermission("asset.manage"),
  validate(terminateSchemas),
  async (req, res) => {
    const { params, body } = input(req, terminateSchemas);
    res.json({ data: await leases.terminate(authedCtx(req), params.id, body) });
  },
);

leasesRouter.get("/:id", requirePermission("asset.view"), validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await leases.get(authedCtx(req), params.id) });
});

/** /api/v1/advance-tax — advance tax collected by suppliers and its adjustment (FIN-20). */
export const advanceTaxRouter: Router = Router();
advanceTaxRouter.use(requireAuth());

const advanceListSchemas = { query: advanceTaxListQuerySchema };
advanceTaxRouter.get(
  "/",
  requirePermission("withholding.view"),
  validate(advanceListSchemas),
  async (req, res) => {
    const { query } = input(req, advanceListSchemas);
    const { rows, total } = await taxCompliance.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

advanceTaxRouter.get("/summary", requirePermission("withholding.view"), async (req, res) => {
  res.json({ data: await taxCompliance.summary(authedCtx(req)) });
});

const recordSchemas = { body: recordAdvanceTaxBodySchema };
advanceTaxRouter.post(
  "/",
  requirePermission("withholding.manage"),
  validate(recordSchemas),
  async (req, res) => {
    const { body } = input(req, recordSchemas);
    const { entry, created } = await taxCompliance.record(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: entry });
  },
);

const adjustSchemas = { body: adjustAdvanceTaxBodySchema };
advanceTaxRouter.post(
  "/adjustments",
  requirePermission("withholding.manage"),
  validate(adjustSchemas),
  async (req, res) => {
    const { body } = input(req, adjustSchemas);
    const { entry, created } = await taxCompliance.adjust(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: entry });
  },
);
