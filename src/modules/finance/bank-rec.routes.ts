import {
  BUSINESS_RULES,
  MAX_IMPORT_FILE_BYTES,
  autoMatchBankStatementBodySchema,
  bankCandidatesQuerySchema,
  bankLineParamsSchema,
  bankStatementListQuerySchema,
  idParamSchema,
  ignoreBankLineBodySchema,
  importBankStatementBodySchema,
  matchBankLineBodySchema,
  postBankLineBodySchema,
} from "@supershop/shared";
import { Router, type RequestHandler } from "express";
import multer from "multer";
import { AppError, ruleError } from "../../lib/errors";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as bankRec from "./bank-rec.service";

const parser = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMPORT_FILE_BYTES + 1, files: 1, fields: 3, fieldSize: 64, parts: 4 },
}).single("file");

/** multipart/form-data: one `file` part plus the form fields. The file is never stored. */
const receiveStatement: RequestHandler = (req, res, next) => {
  parser(req, res, (error: unknown) => {
    if (!error) {
      if (!req.file) {
        return next(
          new AppError("VALIDATION_FAILED", "Check the upload", [
            { path: "file", message: "Choose a CSV or XLSX statement" },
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

/** /api/v1/bank-statements — statement import and reconciliation (FIN-03). */
export const bankStatementsRouter: Router = Router();
bankStatementsRouter.use(requireAuth(), requirePermission("bank_rec.manage"));

const listSchemas = { query: bankStatementListQuerySchema };
bankStatementsRouter.get("/", validate(listSchemas), async (req, res) => {
  const { query } = input(req, listSchemas);
  const { rows, total } = await bankRec.list(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const importSchemas = { body: importBankStatementBodySchema };
bankStatementsRouter.post("/", receiveStatement, validate(importSchemas), async (req, res) => {
  const { body } = input(req, importSchemas);
  const file = req.file;
  if (!file) throw new AppError("INTERNAL", "receiveStatement() is missing on this route");
  const statement = await bankRec.importStatement(authedCtx(req), { ...body, bytes: file.buffer });
  res.status(201).json({ data: statement });
});

const idSchemas = { params: idParamSchema };
bankStatementsRouter.get("/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await bankRec.get(authedCtx(req), params.id) });
});

bankStatementsRouter.get("/:id/reconciliation", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await bankRec.reconciliation(authedCtx(req), params.id) });
});

const autoSchemas = { params: idParamSchema, body: autoMatchBankStatementBodySchema };
bankStatementsRouter.post("/:id/auto-match", validate(autoSchemas), async (req, res) => {
  const { params, body } = input(req, autoSchemas);
  res.json({ data: await bankRec.autoMatch(authedCtx(req), params.id, body.windowDays) });
});

bankStatementsRouter.post("/:id/reconcile", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await bankRec.reconcile(authedCtx(req), params.id) });
});

const candidateSchemas = { params: bankLineParamsSchema, query: bankCandidatesQuerySchema };
bankStatementsRouter.get(
  "/:id/lines/:lineId/candidates",
  validate(candidateSchemas),
  async (req, res) => {
    const { params, query } = input(req, candidateSchemas);
    res.json({ data: await bankRec.candidates(authedCtx(req), params.id, params.lineId, query) });
  },
);

const matchSchemas = { params: bankLineParamsSchema, body: matchBankLineBodySchema };
bankStatementsRouter.post("/:id/lines/:lineId/match", validate(matchSchemas), async (req, res) => {
  const { params, body } = input(req, matchSchemas);
  res.json({
    data: await bankRec.match(authedCtx(req), params.id, params.lineId, body.journalLineId),
  });
});

const lineSchemas = { params: bankLineParamsSchema };
bankStatementsRouter.post("/:id/lines/:lineId/unmatch", validate(lineSchemas), async (req, res) => {
  const { params } = input(req, lineSchemas);
  res.json({ data: await bankRec.unmatch(authedCtx(req), params.id, params.lineId) });
});

const ignoreSchemas = { params: bankLineParamsSchema, body: ignoreBankLineBodySchema };
bankStatementsRouter.post(
  "/:id/lines/:lineId/ignore",
  validate(ignoreSchemas),
  async (req, res) => {
    const { params, body } = input(req, ignoreSchemas);
    res.json({ data: await bankRec.ignore(authedCtx(req), params.id, params.lineId, body.reason) });
  },
);

const postSchemas = { params: bankLineParamsSchema, body: postBankLineBodySchema };
bankStatementsRouter.post("/:id/lines/:lineId/post", validate(postSchemas), async (req, res) => {
  const { params, body } = input(req, postSchemas);
  res.json({ data: await bankRec.postLine(authedCtx(req), params.id, params.lineId, body) });
});
