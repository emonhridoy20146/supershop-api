import {
  allocateSupplierPaymentBodySchema,
  chequeListQuerySchema,
  createChequeBodySchema,
  createSupplierPaymentBodySchema,
  idParamSchema,
  openBillsQuerySchema,
  payableAgeingQuerySchema,
  paymentCalendarQuerySchema,
  supplierPaymentListQuerySchema,
  updateChequeStatusBodySchema,
  voidSupplierPaymentBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requireBranch, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import * as chequesService from "./cheques.service";
import * as payablesService from "./payables.service";
import * as paymentsService from "./supplier-payments.service";

/** /api/v1/supplier-payments — paying suppliers, advances and allocations (PAY-01). */
export const supplierPaymentsRouter: Router = Router();

const listSchemas = { query: supplierPaymentListQuerySchema };
supplierPaymentsRouter.get(
  "/",
  requireAuth(),
  requirePermission("supplier_payment.view"),
  optionalBranch(),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total } = await paymentsService.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const idSchemas = { params: idParamSchema };
supplierPaymentsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("supplier_payment.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await paymentsService.get(authedCtx(req), params.id) });
  },
);

const createSchemas = { body: createSupplierPaymentBodySchema };
supplierPaymentsRouter.post(
  "/",
  requireAuth(),
  requirePermission("supplier_payment.create"),
  requireBranch(),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { payment, created } = await paymentsService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: payment });
  },
);

const allocateSchemas = { params: idParamSchema, body: allocateSupplierPaymentBodySchema };
supplierPaymentsRouter.post(
  "/:id/allocate",
  requireAuth(),
  requirePermission("supplier_payment.create"),
  validate(allocateSchemas),
  async (req, res) => {
    const { params, body } = input(req, allocateSchemas);
    res.json({ data: await paymentsService.allocate(authedCtx(req), params.id, body) });
  },
);

const voidSchemas = { params: idParamSchema, body: voidSupplierPaymentBodySchema };
supplierPaymentsRouter.post(
  "/:id/void",
  requireAuth(),
  requirePermission("supplier_payment.void"),
  validate(voidSchemas),
  async (req, res) => {
    const { params, body } = input(req, voidSchemas);
    res.json({ data: await paymentsService.voidPayment(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/payables — open bills, ageing and the payment calendar (PAY-02). */
export const payablesRouter: Router = Router();

const openSchemas = { query: openBillsQuerySchema };
payablesRouter.get(
  "/open-bills",
  requireAuth(),
  requirePermission("supplier_payment.view"),
  validate(openSchemas),
  async (req, res) => {
    const { query } = input(req, openSchemas);
    res.json({ data: await payablesService.openBills(authedCtx(req), query) });
  },
);

const ageingSchemas = { query: payableAgeingQuerySchema };
payablesRouter.get(
  "/ageing",
  requireAuth(),
  requirePermission("supplier_payment.view"),
  validate(ageingSchemas),
  async (req, res) => {
    const { query } = input(req, ageingSchemas);
    res.json({ data: await payablesService.ageing(authedCtx(req), query) });
  },
);

const calendarSchemas = { query: paymentCalendarQuerySchema };
payablesRouter.get(
  "/calendar",
  requireAuth(),
  requirePermission("supplier_payment.view"),
  validate(calendarSchemas),
  async (req, res) => {
    const { query } = input(req, calendarSchemas);
    res.json({ data: await payablesService.calendar(authedCtx(req), query) });
  },
);

/** /api/v1/cheques — the cheque register (PAY-06). */
export const chequesRouter: Router = Router();

const chequeListSchemas = { query: chequeListQuerySchema };
chequesRouter.get(
  "/",
  requireAuth(),
  requirePermission("cash_account.view"),
  optionalBranch(),
  validate(chequeListSchemas),
  async (req, res) => {
    const { query } = input(req, chequeListSchemas);
    const { rows, total } = await chequesService.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

chequesRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("cash_account.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await chequesService.get(authedCtx(req), params.id) });
  },
);

const chequeCreateSchemas = { body: createChequeBodySchema };
chequesRouter.post(
  "/",
  requireAuth(),
  requirePermission("cheque.manage"),
  requireBranch(),
  validate(chequeCreateSchemas),
  async (req, res) => {
    const { body } = input(req, chequeCreateSchemas);
    const { cheque, created } = await chequesService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: cheque });
  },
);

const statusSchemas = { params: idParamSchema, body: updateChequeStatusBodySchema };
chequesRouter.post(
  "/:id/status",
  requireAuth(),
  requirePermission("cheque.manage"),
  validate(statusSchemas),
  async (req, res) => {
    const { params, body } = input(req, statusSchemas);
    res.json({ data: await chequesService.updateStatus(authedCtx(req), params.id, body) });
  },
);
