import {
  addDoNotCallBodySchema,
  doNotCallListQuerySchema,
  idParamSchema,
  importDoNotCallBodySchema,
  removeDoNotCallBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as doNotCall from "./do-not-call.service";

/**
 * /api/v1/do-not-call — NTF-06 (D-212): numbers that get no promotional SMS or WhatsApp message.
 * Reading needs `sms.view` (numbers masked); changes need `sms.dnc.manage`.
 */
export const doNotCallRouter: Router = Router();
doNotCallRouter.use(requireAuth());

const manage = requirePermission("sms.dnc.manage");

const listSchemas = { query: doNotCallListQuerySchema };
doNotCallRouter.get("/", requirePermission("sms.view"), validate(listSchemas), async (req, res) => {
  const { query } = input(req, listSchemas);
  const { rows, total } = await doNotCall.list(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const addSchemas = { body: addDoNotCallBodySchema };
doNotCallRouter.post("/", manage, validate(addSchemas), async (req, res) => {
  const { body } = input(req, addSchemas);
  const { entry, created } = await doNotCall.add(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: entry });
});

const importSchemas = { body: importDoNotCallBodySchema };
doNotCallRouter.post("/import", manage, validate(importSchemas), async (req, res) => {
  const { body } = input(req, importSchemas);
  res.json({ data: await doNotCall.importList(authedCtx(req), body) });
});

const removeSchemas = { params: idParamSchema, body: removeDoNotCallBodySchema };
doNotCallRouter.post("/:id/remove", manage, validate(removeSchemas), async (req, res) => {
  const { params, body } = input(req, removeSchemas);
  res.json({ data: await doNotCall.remove(authedCtx(req), params.id, body.reason) });
});
