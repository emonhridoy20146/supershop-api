import {
  advanceListQuerySchema,
  createAdvanceBodySchema,
  createPayrollRunBodySchema,
  createSettlementBodySchema,
  idParamSchema,
  idSchema,
  payrollFileQuerySchema,
  payrollPaymentBodySchema,
  payrollRunListQuerySchema,
  payslipAdjustmentBodySchema,
  payslipListQuerySchema,
  settlementListQuerySchema,
  settlementPaymentBodySchema,
} from "@supershop/shared";
import { Router, type Response } from "express";
import { z } from "zod";
import { listMeta } from "../../lib/pagination";
import { sendPdf } from "../../lib/pdf";
import { authedCtx } from "../../lib/request-context";
import { requireAnyPermission, requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as payroll from "./payroll.service";
import * as settlements from "./settlement.service";

const idSchemas = { params: idParamSchema };

function sendFile(res: Response, file: { fileName: string; contentType: string; bytes: Buffer }) {
  res.setHeader("Content-Type", file.contentType);
  res.setHeader("Content-Length", String(file.bytes.length));
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Content-Disposition", `attachment; filename="${file.fileName}"`);
  res.end(file.bytes);
}

/** /api/v1/payroll-runs — monthly payroll (HRM-06, HRM-07, HRM-08, HRM-16). */
export const payrollRunsRouter: Router = Router();
payrollRunsRouter.use(requireAuth());

const runListSchemas = { query: payrollRunListQuerySchema };
payrollRunsRouter.get(
  "/",
  requirePermission("payroll.view"),
  validate(runListSchemas),
  async (req, res) => {
    const { query } = input(req, runListSchemas);
    const { rows, total } = await payroll.listRuns(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createRunSchemas = { body: createPayrollRunBodySchema };
payrollRunsRouter.post(
  "/",
  requirePermission("payroll.run"),
  validate(createRunSchemas),
  async (req, res) => {
    const { body } = input(req, createRunSchemas);
    const { run, created } = await payroll.createRun(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: run });
  },
);

payrollRunsRouter.get(
  "/:id",
  requirePermission("payroll.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await payroll.getRun(authedCtx(req), params.id) });
  },
);

payrollRunsRouter.post(
  "/:id/recalculate",
  requirePermission("payroll.run"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await payroll.recalculate(authedCtx(req), params.id) });
  },
);

const adjustmentSchemas = {
  params: z.strictObject({ id: idSchema, payslipId: idSchema }),
  body: payslipAdjustmentBodySchema,
};
payrollRunsRouter.post(
  "/:id/payslips/:payslipId/adjustments",
  requirePermission("payroll.run"),
  validate(adjustmentSchemas),
  async (req, res) => {
    const { params, body } = input(req, adjustmentSchemas);
    res.json({
      data: await payroll.addAdjustment(authedCtx(req), params.id, params.payslipId, body),
    });
  },
);

const removeAdjustmentSchemas = {
  params: z.strictObject({ id: idSchema, payslipId: idSchema, lineId: idSchema }),
};
payrollRunsRouter.delete(
  "/:id/payslips/:payslipId/adjustments/:lineId",
  requirePermission("payroll.run"),
  validate(removeAdjustmentSchemas),
  async (req, res) => {
    const { params } = input(req, removeAdjustmentSchemas);
    res.json({
      data: await payroll.removeAdjustment(
        authedCtx(req),
        params.id,
        params.payslipId,
        params.lineId,
      ),
    });
  },
);

payrollRunsRouter.post(
  "/:id/cancel",
  requirePermission("payroll.run"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await payroll.cancelRun(authedCtx(req), params.id) });
  },
);

payrollRunsRouter.post(
  "/:id/approve",
  requirePermission("payroll.approve"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await payroll.approveRun(authedCtx(req), params.id) });
  },
);

const fileSchemas = { params: idParamSchema, query: payrollFileQuerySchema };
payrollRunsRouter.get(
  "/:id/payment-file",
  requirePermission("payroll.approve"),
  validate(fileSchemas),
  async (req, res) => {
    const { params, query } = input(req, fileSchemas);
    sendFile(res, await payroll.paymentFile(authedCtx(req), params.id, query.method));
  },
);

const paySchemas = { params: idParamSchema, body: payrollPaymentBodySchema };
payrollRunsRouter.post(
  "/:id/payments",
  requirePermission("payroll.approve"),
  validate(paySchemas),
  async (req, res) => {
    const { params, body } = input(req, paySchemas);
    res.json({ data: await payroll.pay(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/payslips — payslips; an employee sees their own (HRM-11) once approved. */
export const payslipsRouter: Router = Router();
payslipsRouter.use(requireAuth());

const payslipListSchemas = { query: payslipListQuerySchema };
payslipsRouter.get(
  "/",
  requireAnyPermission("hr.self", "payroll.view"),
  validate(payslipListSchemas),
  async (req, res) => {
    const { query } = input(req, payslipListSchemas);
    const { rows, total } = await payroll.listPayslips(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

payslipsRouter.get(
  "/:id",
  requireAnyPermission("hr.self", "payroll.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await payroll.getPayslip(authedCtx(req), params.id) });
  },
);

payslipsRouter.get(
  "/:id/pdf",
  requireAnyPermission("hr.self", "payroll.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    const pdf = await payroll.payslipPdf(authedCtx(req), params.id);
    sendPdf(res, pdf.bytes, pdf.fileName);
  },
);

/** /api/v1/employee-advances — salary advances and staff loans (HRM-07). */
export const advancesRouter: Router = Router();
advancesRouter.use(requireAuth());

const advanceListSchemas = { query: advanceListQuerySchema };
advancesRouter.get(
  "/",
  requirePermission("payroll.view"),
  validate(advanceListSchemas),
  async (req, res) => {
    const { query } = input(req, advanceListSchemas);
    const { rows, total } = await payroll.listAdvances(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const advanceSchemas = { body: createAdvanceBodySchema };
advancesRouter.post(
  "/",
  requirePermission("payroll.run"),
  validate(advanceSchemas),
  async (req, res) => {
    const { body } = input(req, advanceSchemas);
    const { advance, created } = await payroll.giveAdvance(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: advance });
  },
);

/** /api/v1/final-settlements — dues on separation (HRM-10, HRM-16). */
export const settlementsRouter: Router = Router();
settlementsRouter.use(requireAuth());

const settlementListSchemas = { query: settlementListQuerySchema };
settlementsRouter.get(
  "/",
  requirePermission("payroll.view"),
  validate(settlementListSchemas),
  async (req, res) => {
    const { query } = input(req, settlementListSchemas);
    const { rows, total } = await settlements.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createSettlementSchemas = { body: createSettlementBodySchema };
settlementsRouter.post(
  "/",
  requirePermission("payroll.run"),
  validate(createSettlementSchemas),
  async (req, res) => {
    const { body } = input(req, createSettlementSchemas);
    const { settlement, created } = await settlements.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: settlement });
  },
);

settlementsRouter.get(
  "/:id",
  requirePermission("payroll.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await settlements.get(authedCtx(req), params.id) });
  },
);

settlementsRouter.post(
  "/:id/cancel",
  requirePermission("payroll.run"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await settlements.cancel(authedCtx(req), params.id) });
  },
);

settlementsRouter.post(
  "/:id/approve",
  requirePermission("payroll.approve"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await settlements.approve(authedCtx(req), params.id) });
  },
);

const settlementPaySchemas = { params: idParamSchema, body: settlementPaymentBodySchema };
settlementsRouter.post(
  "/:id/pay",
  requirePermission("payroll.approve"),
  validate(settlementPaySchemas),
  async (req, res) => {
    const { params, body } = input(req, settlementPaySchemas);
    res.json({ data: await settlements.pay(authedCtx(req), params.id, body) });
  },
);
