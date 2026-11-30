import {
  smsBudgetQuerySchema,
  smsMessageListQuerySchema,
  smsTemplateKeyParamSchema,
  updateSmsTemplateBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as smsService from "./sms.service";

/** /api/v1/sms — the SMS log, the month's budget and the templates (NTF-02, NTF-04). */
export const smsRouter: Router = Router();

const listSchemas = { query: smsMessageListQuerySchema };
smsRouter.get(
  "/messages",
  requireAuth(),
  requirePermission("sms.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total } = await smsService.listMessages(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const budgetSchemas = { query: smsBudgetQuerySchema };
smsRouter.get(
  "/budget",
  requireAuth(),
  requirePermission("sms.view"),
  validate(budgetSchemas),
  async (req, res) => {
    const { query } = input(req, budgetSchemas);
    res.json({ data: await smsService.budget(authedCtx(req), query) });
  },
);

smsRouter.get("/templates", requireAuth(), requirePermission("sms.view"), async (req, res) => {
  res.json({ data: await smsService.templates(authedCtx(req)) });
});

const templateSchemas = { params: smsTemplateKeyParamSchema, body: updateSmsTemplateBodySchema };
smsRouter.put(
  "/templates/:key",
  requireAuth(),
  requirePermission("sms.template.manage"),
  validate(templateSchemas),
  async (req, res) => {
    const { params, body } = input(req, templateSchemas);
    res.json({ data: await smsService.updateTemplate(authedCtx(req), params.key, body.body) });
  },
);
