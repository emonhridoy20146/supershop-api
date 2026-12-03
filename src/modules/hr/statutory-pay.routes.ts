import {
  createMaternityLeaveBodySchema,
  depositSalaryTaxBodySchema,
  idParamSchema,
  maternityListQuerySchema,
  reasonBodySchema,
  recordDeliveryBodySchema,
  salaryTaxProfileBodySchema,
  salaryTaxQuerySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { sendPdf } from "../../lib/pdf";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as statutory from "./statutory-pay.service";

const idSchemas = { params: idParamSchema };

/** /api/v1/maternity-leaves — maternity leave and benefit (HRM-15). */
export const maternityLeavesRouter: Router = Router();
maternityLeavesRouter.use(requireAuth());

const listSchemas = { query: maternityListQuerySchema };
maternityLeavesRouter.get(
  "/",
  requirePermission("leave.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total } = await statutory.listMaternity(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createSchemas = { body: createMaternityLeaveBodySchema };
maternityLeavesRouter.post(
  "/",
  requirePermission("leave.approve"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { leave, created } = await statutory.recordMaternity(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: leave });
  },
);

maternityLeavesRouter.get(
  "/:id",
  requirePermission("leave.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await statutory.getMaternity(authedCtx(req), params.id) });
  },
);

const deliverySchemas = { params: idParamSchema, body: recordDeliveryBodySchema };
maternityLeavesRouter.post(
  "/:id/delivery",
  requirePermission("leave.approve"),
  validate(deliverySchemas),
  async (req, res) => {
    const { params, body } = input(req, deliverySchemas);
    res.json({
      data: await statutory.updateMaternity(authedCtx(req), params.id, {
        deliveredOn: body.deliveredOn,
      }),
    });
  },
);

const cancelSchemas = { params: idParamSchema, body: reasonBodySchema };
maternityLeavesRouter.post(
  "/:id/cancel",
  requirePermission("leave.approve"),
  validate(cancelSchemas),
  async (req, res) => {
    const { params, body } = input(req, cancelSchemas);
    res.json({
      data: await statutory.updateMaternity(authedCtx(req), params.id, { cancel: body.reason }),
    });
  },
);

/** Tax profile and certificate, mounted under /api/v1/employees (HRM-17). */
export const employeeTaxRouter: Router = Router();
employeeTaxRouter.use(requireAuth());

employeeTaxRouter.get(
  "/:id/tax-profile",
  requirePermission("salary.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await statutory.taxProfile(authedCtx(req), params.id) });
  },
);

const profileSchemas = { params: idParamSchema, body: salaryTaxProfileBodySchema };
employeeTaxRouter.put(
  "/:id/tax-profile",
  requirePermission("salary.manage"),
  validate(profileSchemas),
  async (req, res) => {
    const { params, body } = input(req, profileSchemas);
    res.json({ data: await statutory.setTaxProfile(authedCtx(req), params.id, body) });
  },
);

const certificateSchemas = { params: idParamSchema, query: salaryTaxQuerySchema };
employeeTaxRouter.get(
  "/:id/salary-tax-certificate",
  requirePermission("payroll.view"),
  validate(certificateSchemas),
  async (req, res) => {
    const { params, query } = input(req, certificateSchemas);
    res.json({
      data: await statutory.certificate(authedCtx(req), params.id, query.fiscalYearStart),
    });
  },
);

employeeTaxRouter.get(
  "/:id/salary-tax-certificate/pdf",
  requirePermission("payroll.view"),
  validate(certificateSchemas),
  async (req, res) => {
    const { params, query } = input(req, certificateSchemas);
    const pdf = await statutory.certificatePdf(authedCtx(req), params.id, query.fiscalYearStart);
    sendPdf(res, pdf.bytes, pdf.fileName);
  },
);

/** /api/v1/salary-tax — income tax withheld from salaries and its deposits (HRM-17). */
export const salaryTaxRouter: Router = Router();
salaryTaxRouter.use(requireAuth());

const monthsSchemas = { query: salaryTaxQuerySchema };
salaryTaxRouter.get(
  "/",
  requirePermission("payroll.view"),
  validate(monthsSchemas),
  async (req, res) => {
    const { query } = input(req, monthsSchemas);
    res.json({ data: await statutory.taxMonths(authedCtx(req), query.fiscalYearStart) });
  },
);

const depositSchemas = { body: depositSalaryTaxBodySchema };
salaryTaxRouter.post(
  "/deposits",
  requirePermission("payroll.approve"),
  validate(depositSchemas),
  async (req, res) => {
    const { body } = input(req, depositSchemas);
    res.json({ data: await statutory.deposit(authedCtx(req), body) });
  },
);
