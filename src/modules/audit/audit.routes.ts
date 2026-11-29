import { auditListQuerySchema, idParamSchema } from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as auditService from "./audit.service";

/** /api/v1/audit — the audit log viewer and chain verification (ADM-01, docs/06 §9). */
export const auditRouter: Router = Router();

const listSchemas = { query: auditListQuerySchema };
auditRouter.get(
  "/",
  requireAuth(),
  requirePermission("audit.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await auditService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

auditRouter.post("/verify", requireAuth(), requirePermission("audit.verify"), async (req, res) => {
  res.json({ data: await auditService.verifyAndRecord(authedCtx(req)) });
});

const getSchemas = { params: idParamSchema };
auditRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("audit.view"),
  validate(getSchemas),
  async (req, res) => {
    const { params } = input(req, getSchemas);
    res.json({ data: await auditService.get(authedCtx(req), params.id) });
  },
);
