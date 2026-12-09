import type { ValidationIssue } from "@supershop/shared";
import type { Request, RequestHandler } from "express";
import type { z, ZodType } from "zod";
import { AppError } from "../lib/errors";
import { withMeta } from "../lib/route-meta";

export interface Schemas {
  readonly params?: ZodType;
  readonly query?: ZodType;
  readonly body?: ZodType;
}

export type Parsed<S extends Schemas> = {
  readonly [K in keyof S]: S[K] extends ZodType ? z.output<S[K]> : never;
};

const PARTS = ["params", "query", "body"] as const;

/**
 * Validates params, query and body with shared Zod schemas (strict objects reject unknown keys)
 * and stores the parsed values for `input()`. All problems are reported at once as
 * `400 VALIDATION_FAILED`; body paths are field paths (`name`), others are prefixed (`query.page`).
 */
export function validate<S extends Schemas>(schemas: S): RequestHandler {
  return withMeta<RequestHandler>(
    (req, _res, next) => {
      const issues: ValidationIssue[] = [];
      const parsed: { params?: unknown; query?: unknown; body?: unknown } = {};
      for (const part of PARTS) {
        const schema = schemas[part];
        if (!schema) continue;
        const raw: unknown = part === "body" ? (req.body ?? {}) : req[part];
        const result = schema.safeParse(raw);
        if (result.success) {
          parsed[part] = result.data;
        } else {
          for (const issue of result.error.issues) {
            const path = issue.path.map(String);
            issues.push({
              path: (part === "body" ? path : [part, ...path]).join("."),
              message: issue.message,
            });
          }
        }
      }
      if (issues.length > 0) {
        next(new AppError("VALIDATION_FAILED", "Check the highlighted fields", issues));
        return;
      }
      req.parsed = parsed;
      next();
    },
    { schemas },
  );
}

/** The values parsed by `validate(schemas)` for this route, typed from the same schemas. */
export function input<S extends Schemas>(req: Request, _schemas: S): Parsed<S> {
  if (!req.parsed) throw new AppError("INTERNAL", "validate() is missing on this route");
  return req.parsed as Parsed<S>;
}
