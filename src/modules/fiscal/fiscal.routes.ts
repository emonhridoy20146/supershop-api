import {
  fiscalDeviceListQuerySchema,
  fiscalQueueQuerySchema,
  fiscalReceiptListQuerySchema,
  fiscalResultBodySchema,
  idParamSchema,
  idSchema,
  registerFiscalDeviceBodySchema,
  retryFiscalReceiptBodySchema,
  rotateFiscalKeyBodySchema,
  updateFiscalDeviceBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { z } from "zod";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import * as fiscal from "./fiscal.service";

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const idSchemas = { params: idParamSchema };

/** /api/v1/fiscal — fiscal devices and receipts (INT-09, VAT-18, VAT-19; D-187). */
export const fiscalRouter: Router = Router();
fiscalRouter.use(requireAuth(), optionalBranch());

const deviceListSchemas = { query: fiscalDeviceListQuerySchema };
fiscalRouter.get(
  "/devices",
  requirePermission("fiscal_device.manage"),
  validate(deviceListSchemas),
  async (req, res) => {
    const { query } = input(req, deviceListSchemas);
    const { rows, total } = await fiscal.listDevices(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const registerSchemas = { body: registerFiscalDeviceBodySchema };
fiscalRouter.post(
  "/devices",
  requirePermission("fiscal_device.manage"),
  validate(registerSchemas),
  async (req, res) => {
    const { body } = input(req, registerSchemas);
    const result = await fiscal.register(authedCtx(req), body);
    res.status(result.created ? HTTP_CREATED : HTTP_OK).json({ data: result.device });
  },
);

fiscalRouter.get(
  "/devices/:id",
  requirePermission("fiscal_device.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await fiscal.getDevice(authedCtx(req), params.id) });
  },
);

const updateSchemas = { params: idParamSchema, body: updateFiscalDeviceBodySchema };
fiscalRouter.patch(
  "/devices/:id",
  requirePermission("fiscal_device.manage"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await fiscal.update(authedCtx(req), params.id, body) });
  },
);

const rotateSchemas = { params: idParamSchema, body: rotateFiscalKeyBodySchema };
fiscalRouter.post(
  "/devices/:id/rotate-key",
  requirePermission("fiscal_device.manage"),
  validate(rotateSchemas),
  async (req, res) => {
    const { params, body } = input(req, rotateSchemas);
    res.json({ data: await fiscal.rotateKey(authedCtx(req), params.id, body) });
  },
);

const summarySchemas = { query: z.strictObject({ branchId: idSchema.optional() }) };
fiscalRouter.get(
  "/summary",
  requirePermission("vat.view"),
  validate(summarySchemas),
  async (req, res) => {
    const { query } = input(req, summarySchemas);
    res.json({ data: await fiscal.summary(authedCtx(req), query.branchId) });
  },
);

const receiptListSchemas = { query: fiscalReceiptListQuerySchema };
fiscalRouter.get(
  "/receipts",
  requirePermission("vat.view"),
  validate(receiptListSchemas),
  async (req, res) => {
    const { query } = input(req, receiptListSchemas);
    const { rows, total } = await fiscal.listReceipts(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

fiscalRouter.get(
  "/receipts/:id",
  requirePermission("vat.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await fiscal.getReceipt(authedCtx(req), params.id) });
  },
);

const retrySchemas = { params: idParamSchema, body: retryFiscalReceiptBodySchema };
fiscalRouter.post(
  "/receipts/:id/retry",
  requirePermission("fiscal_device.manage"),
  validate(retrySchemas),
  async (req, res) => {
    const { params, body } = input(req, retrySchemas);
    res.json({ data: await fiscal.retry(authedCtx(req), params.id, body.reason) });
  },
);

const queueSchemas = { query: fiscalQueueQuerySchema };
fiscalRouter.get(
  "/queue",
  requirePermission("fiscal_device.report"),
  validate(queueSchemas),
  async (req, res) => {
    const { query } = input(req, queueSchemas);
    res.json({ data: await fiscal.queue(authedCtx(req), query) });
  },
);

const resultSchemas = { params: idParamSchema, body: fiscalResultBodySchema };
fiscalRouter.post(
  "/receipts/:id/result",
  requirePermission("fiscal_device.report"),
  validate(resultSchemas),
  async (req, res) => {
    const { params, body } = input(req, resultSchemas);
    res.json({ data: await fiscal.report(authedCtx(req), params.id, body) });
  },
);
