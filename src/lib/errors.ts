import {
  CONFLICT_REASONS,
  ERROR_HTTP_STATUS,
  type BusinessRule,
  type ConflictReason,
  type ErrorCode,
} from "@supershop/shared";

export { ERROR_CODES, type ErrorCode } from "@supershop/shared";

/** The only error type services and routes should throw. See docs/04-api-conventions.md §4. */
export class AppError extends Error {
  readonly status: number;

  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
    /** Extra response headers, e.g. `Retry-After` for 429. */
    readonly headers?: Readonly<Record<string, string>>,
  ) {
    super(message);
    this.name = "AppError";
    this.status = ERROR_HTTP_STATUS[code];
  }
}

/** `422 BUSINESS_RULE` with `details.rule` (docs/04 §4). */
export function ruleError(
  rule: BusinessRule,
  message: string,
  details: Record<string, unknown> = {},
): AppError {
  return new AppError("BUSINESS_RULE", message, { rule, ...details });
}

/** `409 CONFLICT` with `details.reason` (and `details.field` for duplicates). */
export function conflictError(
  reason: ConflictReason,
  message: string,
  details: Record<string, unknown> = {},
): AppError {
  return new AppError("CONFLICT", message, { reason, ...details });
}

export function duplicateError(field: string, message: string): AppError {
  return conflictError(CONFLICT_REASONS.DUPLICATE, message, { field });
}

export function notFound(what: string): AppError {
  return new AppError("NOT_FOUND", `${what} not found`);
}

export function forbidden(message = "You do not have permission to do this", details?: unknown) {
  return new AppError("FORBIDDEN", message, details);
}
