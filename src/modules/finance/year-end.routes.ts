import {
  accountingExportQuerySchema,
  bookExportQuerySchema,
  createWithholdingRuleBodySchema,
  depositWithholdingsBodySchema,
  fiscalYearParamSchema,
  fiscalYearStepBodySchema,
  idParamSchema,
  updateWithholdingRuleBodySchema,
  withholdingListQuerySchema,
  withholdingRuleListQuerySchema,
  withholdingReturnQuerySchema,
} from "@supershop/shared";
import { Router, type Response } from "express";
import { z } from "zod";
import { listMeta } from "../../lib/pagination";
import { sendPdf } from "../../lib/pdf";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as exportsService from "./book-export.service";
import * as fiscalYears from "./fiscal-years.service";
import * as taxCompliance from "./tax-compliance.service";
import * as withholding from "./withholding.service";

const idSchemas = { params: idParamSchema };

function sendFile(res: Response, file: { fileName: string; contentType: string; bytes: Buffer }) {
  res.setHeader("Content-Type", file.contentType);
  res.setHeader("Content-Length", String(file.bytes.length));
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Content-Disposition", `attachment; filename="${file.fileName}"`);
  res.end(file.bytes);
}

/** /api/v1/withholding-rules — when VDS/TDS is withheld and at what rate (FIN-08). */
export const withholdingRulesRouter: Router = Router();
withholdingRulesRouter.use(requireAuth());

const ruleListSchemas = { query: withholdingRuleListQuerySchema };
withholdingRulesRouter.get(
  "/",
  requirePermission("withholding.view"),
  validate(ruleListSchemas),
  async (req, res) => {
    const { query } = input(req, ruleListSchemas);
    res.json({ data: await withholding.listRules(authedCtx(req), query) });
  },
);

const ruleCreateSchemas = { body: createWithholdingRuleBodySchema };
withholdingRulesRouter.post(
  "/",
  requirePermission("withholding.manage"),
  validate(ruleCreateSchemas),
  async (req, res) => {
    const { body } = input(req, ruleCreateSchemas);
    const { rule, created } = await withholding.createRule(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: rule });
  },
);

withholdingRulesRouter.get(
  "/:id",
  requirePermission("withholding.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await withholding.getRule(authedCtx(req), params.id) });
  },
);

const ruleUpdateSchemas = { params: idParamSchema, body: updateWithholdingRuleBodySchema };
withholdingRulesRouter.patch(
  "/:id",
  requirePermission("withholding.manage"),
  validate(ruleUpdateSchemas),
  async (req, res) => {
    const { params, body } = input(req, ruleUpdateSchemas);
    res.json({ data: await withholding.updateRule(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/withholdings — amounts withheld, certificates and deposits (FIN-08, FIN-18). */
export const withholdingsRouter: Router = Router();
withholdingsRouter.use(requireAuth());

const listSchemas = { query: withholdingListQuerySchema };
withholdingsRouter.get(
  "/",
  requirePermission("withholding.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total } = await withholding.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const depositSchemas = { body: depositWithholdingsBodySchema };
withholdingsRouter.post(
  "/deposit",
  requirePermission("withholding.manage"),
  validate(depositSchemas),
  async (req, res) => {
    const { body } = input(req, depositSchemas);
    res.json({ data: await withholding.deposit(authedCtx(req), body) });
  },
);

const returnSchemas = { query: withholdingReturnQuerySchema };
/** FIN-18: the quarterly VDS or TDS return, as JSON or a spreadsheet. */
withholdingsRouter.get(
  "/quarterly-return",
  requirePermission("withholding.view"),
  validate(returnSchemas),
  async (req, res) => {
    const { query } = input(req, returnSchemas);
    if (query.format === "json") {
      res.json({ data: await taxCompliance.withholdingReturn(authedCtx(req), query) });
      return;
    }
    sendFile(res, await taxCompliance.exportWithholdingReturn(authedCtx(req), query));
  },
);

withholdingsRouter.get(
  "/:id",
  requirePermission("withholding.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await withholding.get(authedCtx(req), params.id) });
  },
);

withholdingsRouter.get(
  "/:id/certificate",
  requirePermission("withholding.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    const pdf = await withholding.certificatePdf(authedCtx(req), params.id);
    sendPdf(res, pdf.bytes, pdf.fileName);
  },
);

/** /api/v1/fiscal-years — year-end closing (FIN-10). */
export const fiscalYearsRouter: Router = Router();
fiscalYearsRouter.use(requireAuth());

fiscalYearsRouter.get("/", requirePermission("account.view"), async (req, res) => {
  res.json({ data: await fiscalYears.list(authedCtx(req)) });
});

const yearSchemas = { params: z.strictObject({ startYear: fiscalYearParamSchema }) };
fiscalYearsRouter.get(
  "/:startYear",
  requirePermission("account.view"),
  validate(yearSchemas),
  async (req, res) => {
    const { params } = input(req, yearSchemas);
    res.json({ data: await fiscalYears.get(authedCtx(req), params.startYear) });
  },
);

const stepSchemas = { ...yearSchemas, body: fiscalYearStepBodySchema };
fiscalYearsRouter.post(
  "/:startYear/start-closing",
  requirePermission("year_end.close"),
  validate(stepSchemas),
  async (req, res) => {
    const { params, body } = input(req, stepSchemas);
    res.json({
      data: await fiscalYears.startClosing(authedCtx(req), params.startYear, body.reason),
    });
  },
);

fiscalYearsRouter.post(
  "/:startYear/close",
  requirePermission("year_end.close"),
  validate(stepSchemas),
  async (req, res) => {
    const { params, body } = input(req, stepSchemas);
    res.json({ data: await fiscalYears.close(authedCtx(req), params.startYear, body.reason) });
  },
);

/** /api/v1/book-exports — the books for an external auditor (FIN-12) and Tally (INT-08). */
export const bookExportsRouter: Router = Router();
bookExportsRouter.use(requireAuth(), requirePermission("audit_export.run"));

const auditorSchemas = { query: bookExportQuerySchema };
bookExportsRouter.get("/auditor", validate(auditorSchemas), async (req, res) => {
  const { query } = input(req, auditorSchemas);
  sendFile(res, await exportsService.auditorWorkbook(authedCtx(req), query));
});

const accountingSchemas = { query: accountingExportQuerySchema };
bookExportsRouter.get("/accounting", validate(accountingSchemas), async (req, res) => {
  const { query } = input(req, accountingSchemas);
  sendFile(res, await exportsService.accountingExport(authedCtx(req), query));
});
