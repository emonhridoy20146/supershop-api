import {
  BUSINESS_RULES,
  FILE_PURPOSE_LIMITS,
  filePurposeSchema,
  idParamSchema,
  type Permission,
} from "@supershop/shared";
import { Router, type RequestHandler, type Response } from "express";
import multer from "multer";
import { z } from "zod";
import { AppError, notFound, ruleError } from "../../lib/errors";
import { authedCtx } from "../../lib/request-context";
import { requireAnyPermission, requireAuth } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as filesService from "./files.service";
import type { FileRow } from "./files.repository";
import { FILE_PURPOSE_RULES } from "./purposes";

const MAX_UPLOAD_BYTES = Math.max(
  ...Object.values(FILE_PURPOSE_LIMITS).map((limits) => limits.maxBytes),
);
const UPLOAD_PERMISSIONS = [
  ...new Set(Object.values(FILE_PURPOSE_RULES).flatMap((rule) => rule.uploadAnyOf)),
] as [Permission, ...Permission[]];

const parser = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES + 1, files: 1, fields: 2, fieldSize: 256, parts: 3 },
}).single("file");

/** multipart/form-data with one `file` part (kept in memory, then checked and re-encoded). */
function receiveUpload(): RequestHandler {
  return (req, res, next) => {
    parser(req, res, (error: unknown) => {
      if (!error) return next();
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
}

/** `Content-Disposition` with an ASCII fallback and the UTF-8 name (RFC 6266). */
function disposition(file: FileRow): string {
  const type = file.mime === "application/pdf" ? "attachment" : "inline";
  const name =
    file.originalName ?? `file-${file.id}${file.mime === "application/pdf" ? ".pdf" : ".webp"}`;
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/[\\"]/g, "_");
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function sendFile(res: Response, file: FileRow, bytes: Buffer, cache: string): void {
  res.setHeader("Content-Type", file.mime);
  res.setHeader("Content-Length", String(bytes.length));
  res.setHeader("Cache-Control", cache);
  res.setHeader("ETag", `"${file.sha256}"`);
  // Served bytes are never executed as a page, whatever they contain.
  res.setHeader("Content-Security-Policy", "default-src 'none'; img-src 'self'; sandbox");
  res.setHeader("Content-Disposition", disposition(file));
  res.end(bytes);
}

/** /api/v1/files — uploads and permission-checked downloads (docs/04 §8, docs/06 §7). */
export const filesRouter: Router = Router();

const uploadSchemas = { body: z.strictObject({ purpose: filePurposeSchema }) };
filesRouter.post(
  "/",
  requireAuth(),
  requireAnyPermission(...UPLOAD_PERMISSIONS),
  receiveUpload(),
  validate(uploadSchemas),
  async (req, res) => {
    const { body } = input(req, uploadSchemas);
    if (!req.file) {
      throw new AppError("VALIDATION_FAILED", "Choose a file to upload", [
        { path: "file", message: "Required" },
      ]);
    }
    res
      .status(201)
      .json({ data: await filesService.upload(authedCtx(req), body.purpose, req.file) });
  },
);

const idSchemas = { params: idParamSchema };
filesRouter.get("/:id", requireAuth(), validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await filesService.getMeta(authedCtx(req), params.id) });
});

filesRouter.get("/:id/content", requireAuth(), validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  const { file, bytes } = await filesService.readContent(authedCtx(req), params.id);
  sendFile(res, file, bytes, "private, no-store");
});

/** /api/v1/media — public files only (logos, later product images), no session (D-037). */
export const mediaRouter: Router = Router();

mediaRouter.get("/:key", async (req, res) => {
  const found = await filesService.readPublic(req.params.key);
  if (!found) throw notFound("File");
  sendFile(res, found.file, found.bytes, "public, max-age=31536000, immutable");
});
