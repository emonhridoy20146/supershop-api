import {
  BUSINESS_RULES,
  MAX_IMPORT_FILE_BYTES,
  createPaymentBatchBodySchema,
  exportPaymentBatchQuerySchema,
  idParamSchema,
  paymentBatchListQuerySchema,
  paymentReturnsBodySchema,
} from "@supershop/shared";
import { Router, type RequestHandler } from "express";
import multer from "multer";
import { AppError, ruleError } from "../../lib/errors";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requireBranch, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as batches from "./payment-batches.service";

const idSchemas = { params: idParamSchema };

const parser = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMPORT_FILE_BYTES + 1, files: 1, fields: 0, parts: 1 },
}).single("file");

const receiveFile: RequestHandler = (req, res, next) => {
  parser(req, res, (error: unknown) => {
    if (!error) {
      if (!req.file) {
        return next(
          new AppError("VALIDATION_FAILED", "Check the upload", [
            { path: "file", message: "Choose the bank's return file (CSV or XLSX)" },
          ]),
        );
      }
      if (req.file.size > MAX_IMPORT_FILE_BYTES) {
        return next(ruleError(BUSINESS_RULES.FILE_REJECTED, "The file is too large"));
      }
      return next();
    }
    if (error instanceof multer.MulterError) {
      return next(
        new AppError("VALIDATION_FAILED", "Check the upload", [
          { path: error.field ?? "file", message: error.message },
        ]),
      );
    }
    next(error);
  });
};

/** /api/v1/payment-batches — supplier payment batches and bank files (PAY-08, PAY-09). */
export const paymentBatchesRouter: Router = Router();
paymentBatchesRouter.use(requireAuth());

const listSchemas = { query: paymentBatchListQuerySchema };
paymentBatchesRouter.get(
  "/",
  requirePermission("supplier_payment.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total } = await batches.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

/** PAY-08: the rail limits in force, for the rail preview without `settings.view`. */
paymentBatchesRouter.get(
  "/rail-limits",
  requirePermission("supplier_payment.view"),
  async (_req, res) => {
    res.json({ data: await batches.railLimits() });
  },
);

const createSchemas = { body: createPaymentBatchBodySchema };
paymentBatchesRouter.post(
  "/",
  requirePermission("payment_batch.manage"),
  requireBranch(),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { batch, created } = await batches.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: batch });
  },
);

paymentBatchesRouter.get(
  "/:id",
  requirePermission("supplier_payment.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await batches.get(authedCtx(req), params.id) });
  },
);

paymentBatchesRouter.post(
  "/:id/approve",
  requirePermission("payment_batch.approve"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await batches.approve(authedCtx(req), params.id) });
  },
);

paymentBatchesRouter.post(
  "/:id/cancel",
  requirePermission("payment_batch.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await batches.cancel(authedCtx(req), params.id) });
  },
);

const fileSchemas = { params: idParamSchema, query: exportPaymentBatchQuerySchema };
paymentBatchesRouter.get(
  "/:id/file",
  requirePermission("payment_batch.approve"),
  validate(fileSchemas),
  async (req, res) => {
    const { params, query } = input(req, fileSchemas);
    const file = await batches.exportFile(authedCtx(req), params.id, query.format);
    res.setHeader("Content-Type", file.contentType);
    res.setHeader("Content-Length", String(file.bytes.length));
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Disposition", `attachment; filename="${file.fileName}"`);
    res.end(file.bytes);
  },
);

const returnsSchemas = { params: idParamSchema, body: paymentReturnsBodySchema };
paymentBatchesRouter.post(
  "/:id/returns",
  requirePermission("payment_batch.manage"),
  validate(returnsSchemas),
  async (req, res) => {
    const { params, body } = input(req, returnsSchemas);
    const result = await batches.applyReturns(authedCtx(req), params.id, body);
    res.json({ data: result.batch, meta: { unknownReferences: result.unknownReferences } });
  },
);

paymentBatchesRouter.post(
  "/:id/returns/file",
  requirePermission("payment_batch.manage"),
  validate(idSchemas),
  receiveFile,
  async (req, res) => {
    const { params } = input(req, idSchemas);
    const bytes = req.file?.buffer ?? Buffer.alloc(0);
    const result = await batches.applyReturnFile(authedCtx(req), params.id, bytes);
    res.json({ data: result.batch, meta: { unknownReferences: result.unknownReferences } });
  },
);
