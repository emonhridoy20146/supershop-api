import { BUSINESS_RULES, idSchema } from "@supershop/shared";
import type { RequestHandler } from "express";
import { AppError, forbidden, ruleError } from "../lib/errors";
import { checkBranchAccess } from "../modules/users/access.service";

/**
 * For routes that work with or without an acting branch (catalog reads: branch price, stock and
 * cost appear only when a branch is named). When `X-Branch-Id` is sent it is checked exactly as
 * `requireBranch()` checks it; when it is absent the request continues without a branch.
 */
export function optionalBranch(): RequestHandler {
  return async (req, _res, next) => {
    const actor = req.auth?.actor;
    if (!actor) throw new AppError("INTERNAL", "requireAuth() must run before this middleware");
    const header = req.get("x-branch-id");
    if (!header) {
      next();
      return;
    }
    if (!idSchema.safeParse(header).success) {
      throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
        { path: "header.x-branch-id", message: "Must be a UUIDv7 id" },
      ]);
    }
    const access = await checkBranchAccess(actor, header);
    if (access === "forbidden") throw forbidden("You do not have access to this branch");
    if (access === "inactive") {
      throw ruleError(BUSINESS_RULES.BRANCH_INACTIVE, "This branch is deactivated");
    }
    req.branchId = header;
    next();
  };
}
