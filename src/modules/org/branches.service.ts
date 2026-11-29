import { BUSINESS_RULES } from "@supershop/shared";
import { db, type DbOrTx } from "../../db/client";
import { AppError, ruleError } from "../../lib/errors";
import * as branchesRepository from "./branches.repository";

export interface BranchRef {
  readonly id: string;
  readonly code: string;
  readonly name: string;
}

/** The given branches, all existing and active; used when assigning branches to people. */
export async function requireActiveBranches(
  ids: readonly string[],
  database: DbOrTx = db,
): Promise<BranchRef[]> {
  if (ids.length === 0) return [];
  const rows = await branchesRepository.findBranches(database, ids);
  if (rows.length !== new Set(ids).size) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "branchIds", message: "One of the branches does not exist" },
    ]);
  }
  const inactive = rows.find((row) => !row.isActive);
  if (inactive) {
    throw ruleError(BUSINESS_RULES.BRANCH_INACTIVE, `Branch ${inactive.code} is deactivated`, {
      field: "branchIds",
    });
  }
  return rows.map(({ id, code, name }) => ({ id, code, name }));
}
