import {
  BUSINESS_RULES,
  commitImportBodySchema,
  idParamSchema,
  importListQuerySchema,
  importTemplateParamsSchema,
  importTemplateQuerySchema,
  importUploadBodySchema,
  MAX_IMPORT_FILE_BYTES,
  productExportQuerySchema,
} from "@supershop/shared";
import { Router, type RequestHandler, type Response } from "express";
import multer from "multer";
import { AppError, ruleError } from "../../lib/errors";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAnyPermission, requireAuth, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import * as importsService from "./imports.service";

const IMPORT_PERMISSIONS = ["product.import", "stock.import"] as const;

const parser = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMPORT_FILE_BYTES + 1, files: 1, fields: 2, fieldSize: 64, parts: 3 },
}).single("file");

/** multipart/form-data: one `file` part and the `type` field. The file is never stored. */
const receiveUpload: RequestHandler = (req, res, next) => {
  parser(req, res, (error: unknown) => {
    if (!error) {
      if (!req.file) {
        return next(
          new AppError("VALIDATION_FAILED", "Check the upload", [
            { path: "file", message: "Choose a CSV or XLSX file" },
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

function sendFile(
  res: Response,
  file: { fileName: string; contentType: string; bytes: Buffer },
): void {
  res.setHeader("Content-Type", file.contentType);
  res.setHeader("Content-Length", String(file.bytes.length));
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${file.fileName.replace(/[^A-Za-z0-9._-]/g, "_")}"`,
  );
  res.end(file.bytes);
}

/** /api/v1/imports — product and opening-stock imports with a preview (CAT-11, INV-10). */
export const importsRouter: Router = Router();

const templateSchemas = { params: importTemplateParamsSchema, query: importTemplateQuerySchema };
importsRouter.get(
  "/templates/:type",
  requireAuth(),
  requireAnyPermission(...IMPORT_PERMISSIONS),
  validate(templateSchemas),
  async (req, res) => {
    const { params, query } = input(req, templateSchemas);
    sendFile(res, await importsService.template(authedCtx(req), params.type, query.format));
  },
);

const uploadSchemas = { body: importUploadBodySchema };
importsRouter.post(
  "/",
  requireAuth(),
  requireAnyPermission(...IMPORT_PERMISSIONS),
  optionalBranch(),
  receiveUpload,
  validate(uploadSchemas),
  async (req, res) => {
    const { body } = input(req, uploadSchemas);
    const file = req.file;
    if (!file) throw new AppError("INTERNAL", "receiveUpload() is missing on this route");
    const job = await importsService.preview(authedCtx(req), {
      type: body.type,
      fileName: file.originalname || null,
      bytes: file.buffer,
    });
    res.status(201).json({ data: job });
  },
);

const listSchemas = { query: importListQuerySchema };
importsRouter.get(
  "/",
  requireAuth(),
  requireAnyPermission(...IMPORT_PERMISSIONS),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total } = await importsService.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const idSchemas = { params: idParamSchema };
importsRouter.get(
  "/:id",
  requireAuth(),
  requireAnyPermission(...IMPORT_PERMISSIONS),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await importsService.get(authedCtx(req), params.id) });
  },
);

const commitSchemas = { params: idParamSchema, body: commitImportBodySchema };
importsRouter.post(
  "/:id/commit",
  requireAuth(),
  requireAnyPermission(...IMPORT_PERMISSIONS),
  validate(commitSchemas),
  async (req, res) => {
    const { params, body } = input(req, commitSchemas);
    res.json({ data: await importsService.commit(authedCtx(req), params.id, body) });
  },
);

importsRouter.post(
  "/:id/discard",
  requireAuth(),
  requireAnyPermission(...IMPORT_PERMISSIONS),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await importsService.discard(authedCtx(req), params.id) });
  },
);

/** /api/v1/exports — data files in the import layout (CAT-11). */
export const exportsRouter: Router = Router();

const exportSchemas = { query: productExportQuerySchema };
exportsRouter.get(
  "/products",
  requireAuth(),
  requirePermission("product.export"),
  validate(exportSchemas),
  async (req, res) => {
    const { query } = input(req, exportSchemas);
    sendFile(res, await importsService.exportProducts(authedCtx(req), query));
  },
);
