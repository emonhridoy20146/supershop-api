/**
 * PAY-11 (D-203), under /api/v1/online-payments: the Bangla QR outlet set-up, the acquirer's
 * settlement file import, and payment disputes (chargebacks). Used by `onlinePaymentsRouter`,
 * which has already authenticated the caller.
 */
import {
  BUSINESS_RULES,
  idParamSchema,
  importGatewaySettlementBodySchema,
  MAX_IMPORT_FILE_BYTES,
  openPaymentDisputeBodySchema,
  paymentDisputeListQuerySchema,
  resolvePaymentDisputeBodySchema,
  respondPaymentDisputeBodySchema,
} from "@supershop/shared";
import { Router, type RequestHandler } from "express";
import multer from "multer";
import { AppError, ruleError } from "../../lib/errors";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as disputes from "./disputes.service";
import * as settlementFiles from "./settlement-files.service";

/** The settlement file form: the file and at most seven short fields. */
const FORM_FIELDS = 7;
const FIELD_BYTES = 600;
const CREATED = 201;
const OK = 200;

const parser = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_IMPORT_FILE_BYTES + 1,
    files: 1,
    fields: FORM_FIELDS,
    fieldSize: FIELD_BYTES,
    parts: FORM_FIELDS + 1,
  },
}).single("file");

/** multipart/form-data: one `file` part plus the form fields. The file is never stored. */
const receiveFile: RequestHandler = (req, res, next) => {
  parser(req, res, (error: unknown) => {
    if (!error) {
      if (!req.file) {
        return next(
          new AppError("VALIDATION_FAILED", "Check the upload", [
            { path: "file", message: "Choose the acquirer's CSV or XLSX settlement file" },
          ]),
        );
      }
      if (req.file.size > MAX_IMPORT_FILE_BYTES) {
        return next(ruleError(BUSINESS_RULES.FILE_REJECTED, "The file is too large"));
      }
      return next();
    }
    if (error instanceof multer.MulterError) {
      if (error.code === "LIMIT_FILE_SIZE") {
        return next(ruleError(BUSINESS_RULES.FILE_REJECTED, "The file is too large"));
      }
      return next(
        new AppError("VALIDATION_FAILED", "Check the upload", [
          { path: error.field ?? "file", message: error.message },
        ]),
      );
    }
    next(error);
  });
};

const viewPayments = requirePermission("payment_gateway.view");
const reconcile = requirePermission("payment_gateway.reconcile");
const manageDisputes = requirePermission("payment_gateway.dispute");
const idSchemas = { params: idParamSchema };

export const acquirerRouter: Router = Router();

acquirerRouter.get("/bangla-qr/setup", viewPayments, async (req, res) => {
  res.json({ data: await settlementFiles.setup(authedCtx(req)) });
});

const importSchemas = { body: importGatewaySettlementBodySchema };
acquirerRouter.post(
  "/settlements/import",
  reconcile,
  receiveFile,
  validate(importSchemas),
  async (req, res) => {
    const { body } = input(req, importSchemas);
    const file = req.file;
    if (!file) throw new AppError("INTERNAL", "receiveFile() is missing on this route");
    const { settlement, created } = await settlementFiles.importFile(
      authedCtx(req),
      body,
      file.buffer,
    );
    res.status(created ? CREATED : OK).json({ data: settlement });
  },
);

const listSchemas = { query: paymentDisputeListQuerySchema };
acquirerRouter.get("/disputes", viewPayments, validate(listSchemas), async (req, res) => {
  const { query } = input(req, listSchemas);
  const { rows, total } = await disputes.list(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const openSchemas = { body: openPaymentDisputeBodySchema };
acquirerRouter.post("/disputes", manageDisputes, validate(openSchemas), async (req, res) => {
  const { body } = input(req, openSchemas);
  const { dispute, created } = await disputes.open(authedCtx(req), body);
  res.status(created ? CREATED : OK).json({ data: dispute });
});

acquirerRouter.get("/disputes/:id", viewPayments, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await disputes.get(authedCtx(req), params.id) });
});

const respondSchemas = { params: idParamSchema, body: respondPaymentDisputeBodySchema };
acquirerRouter.post(
  "/disputes/:id/respond",
  manageDisputes,
  validate(respondSchemas),
  async (req, res) => {
    const { params, body } = input(req, respondSchemas);
    res.json({ data: await disputes.respond(authedCtx(req), params.id, body) });
  },
);

const resolveSchemas = { params: idParamSchema, body: resolvePaymentDisputeBodySchema };
acquirerRouter.post(
  "/disputes/:id/resolve",
  manageDisputes,
  validate(resolveSchemas),
  async (req, res) => {
    const { params, body } = input(req, resolveSchemas);
    res.json({ data: await disputes.resolve(authedCtx(req), params.id, body) });
  },
);
