import {
  closeFollowUpBodySchema,
  complianceTaskListQuerySchema,
  createInspectionBodySchema,
  createLicenceBodySchema,
  createScaleBodySchema,
  filingCalendarQuerySchema,
  idParamSchema,
  inspectionListQuerySchema,
  licenceListQuerySchema,
  payFineBodySchema,
  reasonBodySchema,
  recordFilingBodySchema,
  scaleListQuerySchema,
  updateComplianceTaskBodySchema,
  verifyScaleBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as compliance from "./compliance.service";

const idSchemas = { params: idParamSchema };
const reasonSchemas = { params: idParamSchema, body: reasonBodySchema };
const view = requirePermission("compliance.view");
const manage = requirePermission("compliance.manage");

/** /api/v1/compliance — licences, scales, inspections, renewal tasks and filings (CMP-01…05). */
export const complianceRouter: Router = Router();
complianceRouter.use(requireAuth());

complianceRouter.get("/dashboard", view, async (req, res) => {
  res.json({ data: await compliance.dashboard(authedCtx(req)) });
});

// Licences
const licenceListSchemas = { query: licenceListQuerySchema };
complianceRouter.get("/licences", view, validate(licenceListSchemas), async (req, res) => {
  const { query } = input(req, licenceListSchemas);
  const { rows, total } = await compliance.listLicences(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const licenceSchemas = { body: createLicenceBodySchema };
complianceRouter.post("/licences", manage, validate(licenceSchemas), async (req, res) => {
  const { body } = input(req, licenceSchemas);
  const { licence, created } = await compliance.recordLicence(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: licence });
});

complianceRouter.get("/licences/:id", view, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await compliance.getLicence(authedCtx(req), params.id) });
});

complianceRouter.post(
  "/licences/:id/deactivate",
  manage,
  validate(reasonSchemas),
  async (req, res) => {
    const { params, body } = input(req, reasonSchemas);
    res.json({ data: await compliance.deactivateLicence(authedCtx(req), params.id, body.reason) });
  },
);

// Scales
const scaleListSchemas = { query: scaleListQuerySchema };
complianceRouter.get("/scales", view, validate(scaleListSchemas), async (req, res) => {
  const { query } = input(req, scaleListSchemas);
  const { rows, total } = await compliance.listScales(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const scaleSchemas = { body: createScaleBodySchema };
complianceRouter.post("/scales", manage, validate(scaleSchemas), async (req, res) => {
  const { body } = input(req, scaleSchemas);
  const { scale, created } = await compliance.registerScale(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: scale });
});

complianceRouter.get("/scales/:id", view, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await compliance.getScale(authedCtx(req), params.id) });
});

const verifySchemas = { params: idParamSchema, body: verifyScaleBodySchema };
complianceRouter.post("/scales/:id/verify", manage, validate(verifySchemas), async (req, res) => {
  const { params, body } = input(req, verifySchemas);
  res.json({ data: await compliance.verifyScale(authedCtx(req), params.id, body) });
});

complianceRouter.post(
  "/scales/:id/deactivate",
  manage,
  validate(reasonSchemas),
  async (req, res) => {
    const { params, body } = input(req, reasonSchemas);
    res.json({ data: await compliance.deactivateScale(authedCtx(req), params.id, body.reason) });
  },
);

// Renewal tasks
const taskListSchemas = { query: complianceTaskListQuerySchema };
complianceRouter.get("/tasks", view, validate(taskListSchemas), async (req, res) => {
  const { query } = input(req, taskListSchemas);
  const { rows, total } = await compliance.listTasks(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const taskSchemas = { params: idParamSchema, body: updateComplianceTaskBodySchema };
complianceRouter.patch("/tasks/:id", manage, validate(taskSchemas), async (req, res) => {
  const { params, body } = input(req, taskSchemas);
  res.json({ data: await compliance.updateTask(authedCtx(req), params.id, body) });
});

// Inspections and fines
const inspectionListSchemas = { query: inspectionListQuerySchema };
complianceRouter.get("/inspections", view, validate(inspectionListSchemas), async (req, res) => {
  const { query } = input(req, inspectionListSchemas);
  const { rows, total } = await compliance.listInspections(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const inspectionSchemas = { body: createInspectionBodySchema };
complianceRouter.post("/inspections", manage, validate(inspectionSchemas), async (req, res) => {
  const { body } = input(req, inspectionSchemas);
  const { inspection, created } = await compliance.recordInspection(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: inspection });
});

complianceRouter.get("/inspections/:id", view, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await compliance.getInspection(authedCtx(req), params.id) });
});

const fineSchemas = { params: idParamSchema, body: payFineBodySchema };
complianceRouter.post(
  "/inspections/:id/fine-payment",
  manage,
  requirePermission("expense.create"),
  validate(fineSchemas),
  async (req, res) => {
    const { params, body } = input(req, fineSchemas);
    res.json({ data: await compliance.payFine(authedCtx(req), params.id, body) });
  },
);

const followUpSchemas = { params: idParamSchema, body: closeFollowUpBodySchema };
complianceRouter.post(
  "/inspections/:id/follow-up/close",
  manage,
  validate(followUpSchemas),
  async (req, res) => {
    const { params, body } = input(req, followUpSchemas);
    res.json({ data: await compliance.closeFollowUp(authedCtx(req), params.id, body.note) });
  },
);

// Filing calendar
const calendarSchemas = { query: filingCalendarQuerySchema };
complianceRouter.get("/calendar", view, validate(calendarSchemas), async (req, res) => {
  const { query } = input(req, calendarSchemas);
  res.json({ data: await compliance.calendar(authedCtx(req), query) });
});

const filingSchemas = { body: recordFilingBodySchema };
complianceRouter.post("/filings", manage, validate(filingSchemas), async (req, res) => {
  const { body } = input(req, filingSchemas);
  const { created } = await compliance.recordFiling(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: { id: body.id } });
});
