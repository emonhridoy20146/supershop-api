import {
  addCommitteeMemberBodySchema,
  addHrCaseEventBodySchema,
  businessDateSchema,
  createHrCaseBodySchema,
  endCommitteeMemberBodySchema,
  grantConsentBodySchema,
  hrCaseListQuerySchema,
  idParamSchema,
  idSchema,
  revokeConsentBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { z } from "zod";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAnyPermission, requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as compliance from "./compliance.service";

const idSchemas = { params: idParamSchema };

/** Consents, mounted under /api/v1/employees (HRM-14, HRM-18). */
export const employeeConsentsRouter: Router = Router({ mergeParams: true });
employeeConsentsRouter.use(requireAuth());

employeeConsentsRouter.get(
  "/:id/consents",
  requirePermission("employee.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await compliance.consents(authedCtx(req), params.id) });
  },
);

const grantSchemas = { params: idParamSchema, body: grantConsentBodySchema };
employeeConsentsRouter.post(
  "/:id/consents",
  requirePermission("employee.manage"),
  validate(grantSchemas),
  async (req, res) => {
    const { params, body } = input(req, grantSchemas);
    const { consent, created } = await compliance.grantConsent(authedCtx(req), params.id, body);
    res.status(created ? 201 : 200).json({ data: consent });
  },
);

const revokeSchemas = {
  params: z.strictObject({ id: idSchema, consentId: idSchema }),
  body: revokeConsentBodySchema,
};
employeeConsentsRouter.post(
  "/:id/consents/:consentId/revoke",
  requirePermission("employee.manage"),
  validate(revokeSchemas),
  async (req, res) => {
    const { params, body } = input(req, revokeSchemas);
    res.json({
      data: await compliance.revokeConsent(
        authedCtx(req),
        params.id,
        params.consentId,
        body.revokedOn,
      ),
    });
  },
);

/** /api/v1/hr-committee — the harassment complaint committee (HRM-19). Everyone may see it. */
export const hrCommitteeRouter: Router = Router();
hrCommitteeRouter.use(requireAuth());

const committeeSchemas = { query: z.strictObject({ date: businessDateSchema.optional() }) };
hrCommitteeRouter.get(
  "/",
  requireAnyPermission("hr.self", "employee.view", "hr.case.manage"),
  validate(committeeSchemas),
  async (req, res) => {
    const { query } = input(req, committeeSchemas);
    res.json({ data: await compliance.committee(query.date) });
  },
);

const memberSchemas = { body: addCommitteeMemberBodySchema };
hrCommitteeRouter.post(
  "/members",
  requirePermission("hr.case.manage"),
  validate(memberSchemas),
  async (req, res) => {
    const { body } = input(req, memberSchemas);
    res.status(201).json({ data: await compliance.addMember(authedCtx(req), body) });
  },
);

const endSchemas = { params: idParamSchema, body: endCommitteeMemberBodySchema };
hrCommitteeRouter.post(
  "/members/:id/end",
  requirePermission("hr.case.manage"),
  validate(endSchemas),
  async (req, res) => {
    const { params, body } = input(req, endSchemas);
    res.json({ data: await compliance.endMember(authedCtx(req), params.id, body.toDate) });
  },
);

/** /api/v1/hr-cases — the confidential complaint register (HRM-19). */
export const hrCasesRouter: Router = Router();
hrCasesRouter.use(requireAuth(), requirePermission("hr.case.manage"));

const caseListSchemas = { query: hrCaseListQuerySchema };
hrCasesRouter.get("/", validate(caseListSchemas), async (req, res) => {
  const { query } = input(req, caseListSchemas);
  const { rows, total } = await compliance.listCases(query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const openSchemas = { body: createHrCaseBodySchema };
hrCasesRouter.post("/", validate(openSchemas), async (req, res) => {
  const { body } = input(req, openSchemas);
  const { hrCase, created } = await compliance.openCase(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: hrCase });
});

hrCasesRouter.get("/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await compliance.getCase(params.id) });
});

const eventSchemas = { params: idParamSchema, body: addHrCaseEventBodySchema };
hrCasesRouter.post("/:id/events", validate(eventSchemas), async (req, res) => {
  const { params, body } = input(req, eventSchemas);
  res.json({ data: await compliance.addEvent(authedCtx(req), params.id, body) });
});
