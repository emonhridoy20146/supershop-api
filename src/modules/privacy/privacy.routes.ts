import {
  assessBreachBodySchema,
  breachListQuerySchema,
  breachNoteBodySchema,
  closeBreachBodySchema,
  createDataRequestBodySchema,
  dataRequestListQuerySchema,
  eraseCustomerBodySchema,
  fulfilDataRequestBodySchema,
  rejectDataRequestBodySchema,
  verifyDataRequestBodySchema,
  createProcessingActivityBodySchema,
  idParamSchema,
  notifyAuthorityBodySchema,
  notifySubjectsBodySchema,
  type PersonalDataFieldDto,
  processingActivityListQuerySchema,
  reportBreachBodySchema,
  retireProcessingActivityBodySchema,
  reviseProcessingActivityBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import { PERSONAL_DATA_FIELDS, protectionOf } from "./data-map";
import { blockersOf, eraseCustomer } from "./erasure.service";
import * as governance from "./governance.service";
import * as requests from "./requests.service";
import { db } from "../../db/client";
import { sendDownload } from "../../lib/send-file";

const view = requirePermission("privacy.view");
const manage = requirePermission("privacy.manage");
const report = requirePermission("breach.report");

/** /api/v1/privacy — the processing register and breaches (CUS-14, D-243). */
export const privacyRouter: Router = Router();
privacyRouter.use(requireAuth());

privacyRouter.get("/data-map", view, (_req, res) => {
  const data: PersonalDataFieldDto[] = PERSONAL_DATA_FIELDS.map((field) => ({
    table: field.table,
    column: field.column,
    label: field.label,
    dataClass: field.dataClass,
    subject: field.subject,
    onErase: field.onErase,
    keepReason: field.keepReason ?? null,
    readPermission: field.readPermission ?? null,
    protection: protectionOf(field),
  }));
  res.json({ data });
});

const activityList = { query: processingActivityListQuerySchema };
privacyRouter.get("/activities", view, validate(activityList), async (req, res) => {
  const { query } = input(req, activityList);
  const { rows, total } = await governance.listActivities(query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const activityCreate = { body: createProcessingActivityBodySchema };
privacyRouter.post("/activities", manage, validate(activityCreate), async (req, res) => {
  const { body } = input(req, activityCreate);
  const { activity, created } = await governance.recordActivity(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: activity });
});

const idOnly = { params: idParamSchema };
privacyRouter.get("/activities/:id", view, validate(idOnly), async (req, res) => {
  const { params } = input(req, idOnly);
  res.json({ data: await governance.getActivity(params.id) });
});

const activityRevise = { params: idParamSchema, body: reviseProcessingActivityBodySchema };
privacyRouter.post(
  "/activities/:id/revisions",
  manage,
  validate(activityRevise),
  async (req, res) => {
    const { params, body } = input(req, activityRevise);
    res.json({ data: await governance.reviseActivity(authedCtx(req), params.id, body) });
  },
);

const activityRetire = { params: idParamSchema, body: retireProcessingActivityBodySchema };
privacyRouter.post("/activities/:id/retire", manage, validate(activityRetire), async (req, res) => {
  const { params, body } = input(req, activityRetire);
  res.json({ data: await governance.retireActivity(authedCtx(req), params.id, body) });
});

const breachList = { query: breachListQuerySchema };
privacyRouter.get("/breaches", view, validate(breachList), async (req, res) => {
  const { query } = input(req, breachList);
  const { rows, total } = await governance.listBreaches(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const breachReport = { body: reportBreachBodySchema };
privacyRouter.post(
  "/breaches",
  report,
  optionalBranch(),
  validate(breachReport),
  async (req, res) => {
    const { body } = input(req, breachReport);
    const { breach, created } = await governance.reportBreach(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: breach });
  },
);

privacyRouter.get("/breaches/:id", view, validate(idOnly), async (req, res) => {
  const { params } = input(req, idOnly);
  res.json({ data: await governance.getBreach(authedCtx(req), params.id) });
});

const assess = { params: idParamSchema, body: assessBreachBodySchema };
privacyRouter.post("/breaches/:id/assess", manage, validate(assess), async (req, res) => {
  const { params, body } = input(req, assess);
  res.json({ data: await governance.assessBreach(authedCtx(req), params.id, body) });
});

const authority = { params: idParamSchema, body: notifyAuthorityBodySchema };
privacyRouter.post(
  "/breaches/:id/authority-notice",
  manage,
  validate(authority),
  async (req, res) => {
    const { params, body } = input(req, authority);
    res.json({ data: await governance.notifyAuthority(authedCtx(req), params.id, body) });
  },
);

const subjects = { params: idParamSchema, body: notifySubjectsBodySchema };
privacyRouter.post("/breaches/:id/subject-notice", manage, validate(subjects), async (req, res) => {
  const { params, body } = input(req, subjects);
  res.json({ data: await governance.notifySubjects(authedCtx(req), params.id, body) });
});

const noteSchemas = { params: idParamSchema, body: breachNoteBodySchema };
privacyRouter.post("/breaches/:id/contain", manage, validate(noteSchemas), async (req, res) => {
  const { params, body } = input(req, noteSchemas);
  res.json({ data: await governance.containBreach(authedCtx(req), params.id, body.note) });
});

privacyRouter.post("/breaches/:id/notes", manage, validate(noteSchemas), async (req, res) => {
  const { params, body } = input(req, noteSchemas);
  res.json({ data: await governance.noteBreach(authedCtx(req), params.id, body.note) });
});

const close = { params: idParamSchema, body: closeBreachBodySchema };
privacyRouter.post("/breaches/:id/close", manage, validate(close), async (req, res) => {
  const { params, body } = input(req, close);
  res.json({ data: await governance.closeBreach(authedCtx(req), params.id, body) });
});

/* CUS-09 data requests and CUS-10 erasure. */

const requestList = { query: dataRequestListQuerySchema };
privacyRouter.get("/requests", view, validate(requestList), async (req, res) => {
  const { query } = input(req, requestList);
  const { rows, total } = await requests.listRequests(query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const requestCreate = { body: createDataRequestBodySchema };
privacyRouter.post(
  "/requests",
  manage,
  optionalBranch(),
  validate(requestCreate),
  async (req, res) => {
    const { body } = input(req, requestCreate);
    const { request, created } = await requests.createRequest(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: request });
  },
);

privacyRouter.get("/requests/:id", view, validate(idOnly), async (req, res) => {
  const { params } = input(req, idOnly);
  res.json({ data: await requests.getRequest(params.id) });
});

const verify = { params: idParamSchema, body: verifyDataRequestBodySchema };
privacyRouter.post("/requests/:id/verify", manage, validate(verify), async (req, res) => {
  const { params, body } = input(req, verify);
  res.json({ data: await requests.verifyRequest(authedCtx(req), params.id, body) });
});

const fulfil = { params: idParamSchema, body: fulfilDataRequestBodySchema };
privacyRouter.post("/requests/:id/fulfil", manage, validate(fulfil), async (req, res) => {
  const { params, body } = input(req, fulfil);
  res.json({ data: await requests.fulfilRequest(authedCtx(req), params.id, body.response) });
});

const reject = { params: idParamSchema, body: rejectDataRequestBodySchema };
privacyRouter.post("/requests/:id/reject", manage, validate(reject), async (req, res) => {
  const { params, body } = input(req, reject);
  res.json({ data: await requests.rejectRequest(authedCtx(req), params.id, body.reason) });
});

privacyRouter.get("/requests/:id/export", manage, validate(idOnly), async (req, res) => {
  const { params } = input(req, idOnly);
  sendDownload(res, await requests.exportRequest(authedCtx(req), params.id));
});

privacyRouter.get("/customers/:id/erasure-check", view, validate(idOnly), async (req, res) => {
  const { params } = input(req, idOnly);
  res.json({ data: { blockers: await blockersOf(db, params.id) } });
});

const erase = { params: idParamSchema, body: eraseCustomerBodySchema };
privacyRouter.post("/customers/:id/erase", manage, validate(erase), async (req, res) => {
  const { params, body } = input(req, erase);
  res.json({ data: await eraseCustomer(authedCtx(req), params.id, body.reason) });
});
