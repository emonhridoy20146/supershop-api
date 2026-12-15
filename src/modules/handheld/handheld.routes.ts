import { HANDHELD_SUMMARY_PERMISSIONS, handheldSummaryQuerySchema } from "@supershop/shared";
import { Router } from "express";
import { authedCtx } from "../../lib/request-context";
import { requireAnyPermission, requireAuth, requireBranch } from "../../middleware/auth";
import { validate } from "../../middleware/validate";
import * as handheld from "./handheld.service";

/**
 * /api/v1/handheld — the staff app's home (design pass S2, D-277): waiting work per task, for a
 * branch the caller works in. Open to anyone with one of the counted tasks; each count is
 * included only for the tasks the caller may do and whose list they may read.
 */
export const handheldRouter: Router = Router();

const summarySchemas = { query: handheldSummaryQuerySchema };
handheldRouter.get(
  "/summary",
  requireAuth(),
  requireAnyPermission(...HANDHELD_SUMMARY_PERMISSIONS),
  requireBranch(),
  validate(summarySchemas),
  async (req, res) => {
    const context = authedCtx(req);
    res.json({ data: await handheld.summary(context, req.branchId ?? "") });
  },
);
