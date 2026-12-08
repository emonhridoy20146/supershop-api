import {
  closeFunderClaimBodySchema,
  createFunderClaimBodySchema,
  funderClaimListQuerySchema,
  funderClaimReceiptBodySchema,
  funderReconciliationQuerySchema,
  idParamSchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as claims from "./funder-claims.service";

/** /api/v1/funder-claims — claims on promotion funders (PRC-15, PRC-16, PRC-19, D-192). */
export const funderClaimsRouter: Router = Router();
funderClaimsRouter.use(requireAuth());

const idSchemas = { params: idParamSchema };
const listSchemas = { query: funderClaimListQuerySchema };
funderClaimsRouter.get(
  "/",
  requirePermission("promotion.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await claims.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const reconciliationSchemas = { query: funderReconciliationQuerySchema };
funderClaimsRouter.get(
  "/reconciliation",
  requirePermission("funder_claim.manage"),
  validate(reconciliationSchemas),
  async (req, res) => {
    const { query } = input(req, reconciliationSchemas);
    res.json({ data: await claims.reconciliation(authedCtx(req), query) });
  },
);

funderClaimsRouter.get(
  "/:id",
  requirePermission("promotion.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await claims.get(authedCtx(req), params.id) });
  },
);

funderClaimsRouter.get(
  "/:id/file",
  requirePermission("funder_claim.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    const file = await claims.claimFile(authedCtx(req), params.id);
    res.setHeader("Content-Type", file.contentType);
    res.setHeader("Content-Length", String(file.bytes.length));
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Disposition", `attachment; filename="${file.fileName}"`);
    res.end(file.bytes);
  },
);

const createSchemas = { body: createFunderClaimBodySchema };
funderClaimsRouter.post(
  "/",
  requirePermission("funder_claim.manage"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { claim, created } = await claims.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: claim });
  },
);

const receiptSchemas = { params: idParamSchema, body: funderClaimReceiptBodySchema };
funderClaimsRouter.post(
  "/:id/receipts",
  requirePermission("funder_claim.manage"),
  validate(receiptSchemas),
  async (req, res) => {
    const { params, body } = input(req, receiptSchemas);
    res.json({ data: await claims.receive(authedCtx(req), params.id, body) });
  },
);

const closeSchemas = { params: idParamSchema, body: closeFunderClaimBodySchema };
funderClaimsRouter.post(
  "/:id/close",
  requirePermission("funder_claim.write_off"),
  validate(closeSchemas),
  async (req, res) => {
    const { params, body } = input(req, closeSchemas);
    res.json({ data: await claims.close(authedCtx(req), params.id, body) });
  },
);
