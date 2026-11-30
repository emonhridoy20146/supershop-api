import {
  cashAccountListQuerySchema,
  cashPositionQuerySchema,
  cashTransferListQuerySchema,
  createCashAccountBodySchema,
  createCashTransferBodySchema,
  idParamSchema,
  mfsPaymentListQuerySchema,
  updateCashAccountBodySchema,
  verifyMfsPaymentsBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requireBranch, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import * as cashService from "./cash-accounts.service";
import * as mfsService from "./mfs.service";

const idSchemas = { params: idParamSchema };

/** /api/v1/cash-accounts — tills, safes, bank accounts and wallets (PAY-03). */
export const cashAccountsRouter: Router = Router();

const listSchemas = { query: cashAccountListQuerySchema };
cashAccountsRouter.get(
  "/",
  requireAuth(),
  requirePermission("cash_account.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    res.json({ data: await cashService.list(authedCtx(req), query) });
  },
);

cashAccountsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("cash_account.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await cashService.get(authedCtx(req), params.id) });
  },
);

const createSchemas = { body: createCashAccountBodySchema };
cashAccountsRouter.post(
  "/",
  requireAuth(),
  requirePermission("cash_account.manage"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { account, created } = await cashService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: account });
  },
);

const updateSchemas = { params: idParamSchema, body: updateCashAccountBodySchema };
cashAccountsRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("cash_account.manage"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await cashService.update(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/cash-transfers — money between cash accounts; bank deposits (PAY-03, PAY-04). */
export const cashTransfersRouter: Router = Router();

const transferListSchemas = { query: cashTransferListQuerySchema };
cashTransfersRouter.get(
  "/",
  requireAuth(),
  requirePermission("cash_account.view"),
  optionalBranch(),
  validate(transferListSchemas),
  async (req, res) => {
    const { query } = input(req, transferListSchemas);
    const { rows, total } = await cashService.listTransfers(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

cashTransfersRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("cash_account.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await cashService.getTransfer(authedCtx(req), params.id) });
  },
);

const transferSchemas = { body: createCashTransferBodySchema };
cashTransfersRouter.post(
  "/",
  requireAuth(),
  requirePermission("cash_transfer.create"),
  requireBranch(),
  validate(transferSchemas),
  async (req, res) => {
    const { body } = input(req, transferSchemas);
    const { transfer, created } = await cashService.createTransfer(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: transfer });
  },
);

/** /api/v1/cash-position — a branch's cash for one business date (PAY-04). */
export const cashPositionRouter: Router = Router();

const positionSchemas = { query: cashPositionQuerySchema };
cashPositionRouter.get(
  "/",
  requireAuth(),
  requirePermission("cash_account.view"),
  optionalBranch(),
  validate(positionSchemas),
  async (req, res) => {
    const { query } = input(req, positionSchemas);
    res.json({ data: await cashService.position(authedCtx(req), query) });
  },
);

/** /api/v1/mfs-payments — wallet and QR takings to match to statements (PAY-05). */
export const mfsPaymentsRouter: Router = Router();

const mfsListSchemas = { query: mfsPaymentListQuerySchema };
mfsPaymentsRouter.get(
  "/",
  requireAuth(),
  requirePermission("cash_account.view"),
  optionalBranch(),
  validate(mfsListSchemas),
  async (req, res) => {
    const { query } = input(req, mfsListSchemas);
    const { rows, total, totalPaisa } = await mfsService.list(authedCtx(req), query);
    res.json({ data: rows, meta: { ...listMeta(query, total), totalPaisa } });
  },
);

const verifySchemas = { body: verifyMfsPaymentsBodySchema };
mfsPaymentsRouter.post(
  "/verify",
  requireAuth(),
  requirePermission("mfs.verify"),
  validate(verifySchemas),
  async (req, res) => {
    const { body } = input(req, verifySchemas);
    res.json({ data: await mfsService.verify(authedCtx(req), body) });
  },
);
