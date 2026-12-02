import {
  acceptClaimBodySchema,
  accrueRebatesBodySchema,
  createDebitNoteBodySchema,
  createSupplierClaimBodySchema,
  createSupplierTermBodySchema,
  debitNoteListQuerySchema,
  idParamSchema,
  reasonBodySchema,
  rebateListQuerySchema,
  settleClaimBodySchema,
  settleRebateBodySchema,
  supplierClaimListQuerySchema,
  supplierTermListQuerySchema,
  updateSupplierTermBodySchema,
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
import { input, validate } from "../../middleware/validate";
import * as trade from "./trade.service";

const idSchemas = { params: idParamSchema };

/** /api/v1/supplier-terms — trade terms per supplier (SRM-03). */
export const supplierTermsRouter: Router = Router();

const termListSchemas = { query: supplierTermListQuerySchema };
supplierTermsRouter.get(
  "/",
  requireAuth(),
  requireAnyPermission("supplier_terms.manage", "rebate.view"),
  validate(termListSchemas),
  async (req, res) => {
    const { query } = input(req, termListSchemas);
    res.json({ data: await trade.listTerms(query) });
  },
);

const createTermSchemas = { body: createSupplierTermBodySchema };
supplierTermsRouter.post(
  "/",
  requireAuth(),
  requirePermission("supplier_terms.manage"),
  validate(createTermSchemas),
  async (req, res) => {
    const { body } = input(req, createTermSchemas);
    const { term, created } = await trade.createTerm(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: term });
  },
);

const updateTermSchemas = { params: idParamSchema, body: updateSupplierTermBodySchema };
supplierTermsRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("supplier_terms.manage"),
  validate(updateTermSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateTermSchemas);
    res.json({ data: await trade.updateTerm(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/rebates — rebate and fee accruals and their settlement (SRM-04). */
export const rebatesRouter: Router = Router();

const rebateListSchemas = { query: rebateListQuerySchema };
rebatesRouter.get(
  "/",
  requireAuth(),
  requirePermission("rebate.view"),
  validate(rebateListSchemas),
  async (req, res) => {
    const { query } = input(req, rebateListSchemas);
    const result = await trade.listAccruals(query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const accrueSchemas = { body: accrueRebatesBodySchema };
rebatesRouter.post(
  "/accrue",
  requireAuth(),
  requirePermission("rebate.settle"),
  validate(accrueSchemas),
  async (req, res) => {
    const { body } = input(req, accrueSchemas);
    res.status(201).json({ data: await trade.accrue(authedCtx(req), body) });
  },
);

const settleRebateSchemas = { params: idParamSchema, body: settleRebateBodySchema };
rebatesRouter.post(
  "/:id/settle",
  requireAuth(),
  requirePermission("rebate.settle"),
  requireBranch(),
  validate(settleRebateSchemas),
  async (req, res) => {
    const { params, body } = input(req, settleRebateSchemas);
    res.json({ data: await trade.settleRebate(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/supplier-claims — claims against suppliers (SRM-05). */
export const supplierClaimsRouter: Router = Router();

const claimListSchemas = { query: supplierClaimListQuerySchema };
supplierClaimsRouter.get(
  "/",
  requireAuth(),
  requirePermission("claim.manage"),
  validate(claimListSchemas),
  async (req, res) => {
    const { query } = input(req, claimListSchemas);
    const result = await trade.listClaims(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const raiseSchemas = { body: createSupplierClaimBodySchema };
supplierClaimsRouter.post(
  "/",
  requireAuth(),
  requirePermission("claim.manage"),
  requireBranch(),
  validate(raiseSchemas),
  async (req, res) => {
    const { body } = input(req, raiseSchemas);
    const { claim, created } = await trade.raiseClaim(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: claim });
  },
);

supplierClaimsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("claim.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await trade.getClaim(authedCtx(req), params.id) });
  },
);

const acceptSchemas = { params: idParamSchema, body: acceptClaimBodySchema };
supplierClaimsRouter.post(
  "/:id/accept",
  requireAuth(),
  requirePermission("claim.manage"),
  validate(acceptSchemas),
  async (req, res) => {
    const { params, body } = input(req, acceptSchemas);
    res.json({ data: await trade.decideClaim(authedCtx(req), params.id, { accept: body }) });
  },
);

const rejectSchemas = { params: idParamSchema, body: reasonBodySchema };
supplierClaimsRouter.post(
  "/:id/reject",
  requireAuth(),
  requirePermission("claim.manage"),
  validate(rejectSchemas),
  async (req, res) => {
    const { params, body } = input(req, rejectSchemas);
    res.json({
      data: await trade.decideClaim(authedCtx(req), params.id, { reject: body.reason }),
    });
  },
);

const settleClaimSchemas = { params: idParamSchema, body: settleClaimBodySchema };
supplierClaimsRouter.post(
  "/:id/settle",
  requireAuth(),
  requirePermission("claim.settle"),
  validate(settleClaimSchemas),
  async (req, res) => {
    const { params, body } = input(req, settleClaimSchemas);
    res.json({ data: await trade.settleClaim(authedCtx(req), params.id, body.debitNoteId) });
  },
);

/** /api/v1/debit-notes — debit notes to suppliers (SRM-04/05). */
export const debitNotesRouter: Router = Router();

const debitListSchemas = { query: debitNoteListQuerySchema };
debitNotesRouter.get(
  "/",
  requireAuth(),
  requireAnyPermission("claim.manage", "rebate.view"),
  validate(debitListSchemas),
  async (req, res) => {
    const { query } = input(req, debitListSchemas);
    const result = await trade.listDebitNotes(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createDebitSchemas = { body: createDebitNoteBodySchema };
debitNotesRouter.post(
  "/",
  requireAuth(),
  requirePermission("claim.settle"),
  requireBranch(),
  validate(createDebitSchemas),
  async (req, res) => {
    const { body } = input(req, createDebitSchemas);
    const { debitNote, created } = await trade.createDebitNote(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: debitNote });
  },
);

debitNotesRouter.get(
  "/:id",
  requireAuth(),
  requireAnyPermission("claim.manage", "rebate.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await trade.getDebitNote(authedCtx(req), params.id) });
  },
);
