import { CONFLICT_REASONS } from "@supershop/shared";
import type { ErrorRequestHandler, RequestHandler, Response } from "express";
import { ZodError } from "zod";
import { PG_ERROR, pgError } from "../db/errors";
import { AppError } from "../lib/errors";
import { logger } from "../lib/logger";
import { reportError } from "../lib/error-tracking";
import { routeLabel } from "../lib/metrics";

export const notFound: RequestHandler = (req, _res, next) => {
  next(new AppError("NOT_FOUND", `No route for ${req.method} ${req.path}`));
};

function send(res: Response, error: AppError, requestId: string): void {
  if (error.headers) {
    for (const [name, value] of Object.entries(error.headers)) res.setHeader(name, value);
  }
  res.status(error.status).json({
    error: { code: error.code, message: error.message, details: error.details, requestId },
  });
}

function isBodyParserError(err: unknown): err is { type: string } {
  return typeof err === "object" && err !== null && "type" in err && typeof err.type === "string";
}

function clientErrorStatus(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const status = "status" in err ? err.status : "statusCode" in err ? err.statusCode : undefined;
  return typeof status === "number" && status >= 400 && status < 500 ? status : undefined;
}

/** Maps anything thrown to an AppError the client may see; unknown errors become INTERNAL. */
function toAppError(err: unknown): AppError | undefined {
  if (err instanceof AppError) return err;
  if (err instanceof ZodError) {
    return new AppError(
      "VALIDATION_FAILED",
      "Check the highlighted fields",
      err.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
    );
  }
  if (isBodyParserError(err)) {
    if (err.type === "entity.parse.failed") {
      return new AppError("VALIDATION_FAILED", "The request body is not valid JSON");
    }
    if (err.type === "entity.too.large") {
      return new AppError("VALIDATION_FAILED", "The request body is too large");
    }
  }
  // Other client mistakes reported by Express and body-parser (unsupported charset or encoding,
  // a malformed URL escape …) carry a 4xx status.
  if (clientErrorStatus(err) !== undefined) {
    return new AppError("VALIDATION_FAILED", "The request could not be read");
  }
  // Safety nets: services map the constraints they expect to precise errors themselves.
  const database = pgError(err);
  if (database?.code === PG_ERROR.UNIQUE_VIOLATION) {
    return new AppError("CONFLICT", "This value is already in use", {
      reason: CONFLICT_REASONS.DUPLICATE,
    });
  }
  if (
    database?.code === PG_ERROR.INVALID_TEXT ||
    database?.code === PG_ERROR.UNTRANSLATABLE_CHARACTER
  ) {
    return new AppError("VALIDATION_FAILED", "The text contains characters that cannot be stored");
  }
  if (
    database?.code === PG_ERROR.SERIALIZATION_FAILURE ||
    database?.code === PG_ERROR.DEADLOCK_DETECTED
  ) {
    return new AppError("CONFLICT", "Another change happened at the same time. Try again.", {
      reason: CONFLICT_REASONS.INVALID_STATE,
    });
  }
  return undefined;
}

/** Converts every thrown error into the standard error envelope. Never leaks internals. */
export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  const requestId = req.requestId;
  const known = toAppError(err);
  if (known && (known.status < 500 || known.code === "UNAVAILABLE")) {
    send(res, known, requestId);
    return;
  }
  logger.error({ err, requestId }, "request failed");
  reportError(err, { method: req.method, route: routeLabel(req) });
  send(res, new AppError("INTERNAL", "Something went wrong"), requestId);
};
