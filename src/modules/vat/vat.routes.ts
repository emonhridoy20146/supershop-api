import {
  createVatNoteBodySchema,
  idParamSchema,
  inputCreditQuerySchema,
  lateInputClaimBodySchema,
  mushak610ExportQuerySchema,
  mushak610QuerySchema,
  register621ExportQuerySchema,
  register621QuerySchema,
  purchaseRegisterQuerySchema,
  salesRegisterQuerySchema,
  vatNoteCandidatesQuerySchema,
  vatAdjustmentListQuerySchema,
  vatNoteListQuerySchema,
  vatReturnExportQuerySchema,
  vatReturnQuerySchema,
  vatRegisterExportQuerySchema,
  vatSummaryQuerySchema,
} from "@supershop/shared";
import { Router, type Response } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as inputCreditService from "./input-credit.service";
import * as register621Service from "./register-621.service";
import * as returnsService from "./vat-returns.service";
import * as vatService from "./vat.service";

function sendFile(res: Response, file: { bytes: Buffer; contentType: string; fileName: string }) {
  res.setHeader("Content-Type", file.contentType);
  res.setHeader("Content-Length", String(file.bytes.length));
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Content-Disposition", `attachment; filename="${file.fileName}"`);
  res.end(file.bytes);
}

/** /api/v1/vat — registers, the monthly summary, credit and debit notes (VAT-03, 04, 05). */
export const vatRouter: Router = Router();

const salesSchemas = { query: salesRegisterQuerySchema };
vatRouter.get(
  "/sales-register",
  requireAuth(),
  requirePermission("vat.view"),
  validate(salesSchemas),
  async (req, res) => {
    const { query } = input(req, salesSchemas);
    const { rows, total, totals } = await vatService.salesRegister(authedCtx(req), query);
    res.json({ data: rows, meta: { ...listMeta(query, total), totals } });
  },
);

const purchaseSchemas = { query: purchaseRegisterQuerySchema };
vatRouter.get(
  "/purchase-register",
  requireAuth(),
  requirePermission("vat.view"),
  validate(purchaseSchemas),
  async (req, res) => {
    const { query } = input(req, purchaseSchemas);
    const { rows, total, totals } = await vatService.purchaseRegister(authedCtx(req), query);
    res.json({ data: rows, meta: { ...listMeta(query, total), totals } });
  },
);

const exportSchemas = { query: vatRegisterExportQuerySchema };
vatRouter.get(
  "/sales-register/export",
  requireAuth(),
  requirePermission("vat.export"),
  validate(exportSchemas),
  async (req, res) => {
    const { query } = input(req, exportSchemas);
    sendFile(res, await vatService.exportRegister(authedCtx(req), "sales", query));
  },
);

vatRouter.get(
  "/purchase-register/export",
  requireAuth(),
  requirePermission("vat.export"),
  validate(exportSchemas),
  async (req, res) => {
    const { query } = input(req, exportSchemas);
    sendFile(res, await vatService.exportRegister(authedCtx(req), "purchase", query));
  },
);

const summarySchemas = { query: vatSummaryQuerySchema };
vatRouter.get(
  "/summary",
  requireAuth(),
  requirePermission("vat.view"),
  validate(summarySchemas),
  async (req, res) => {
    const { query } = input(req, summarySchemas);
    res.json({ data: await vatService.summary(authedCtx(req), query) });
  },
);

const noteListSchemas = { query: vatNoteListQuerySchema };
vatRouter.get(
  "/notes",
  requireAuth(),
  requirePermission("vat.view"),
  validate(noteListSchemas),
  async (req, res) => {
    const { query } = input(req, noteListSchemas);
    const { rows, total } = await vatService.listNotes(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const candidateSchemas = { query: vatNoteCandidatesQuerySchema };
vatRouter.get(
  "/notes/candidates",
  requireAuth(),
  requirePermission("vat.view"),
  validate(candidateSchemas),
  async (req, res) => {
    const { query } = input(req, candidateSchemas);
    res.json({ data: await vatService.candidates(authedCtx(req), query) });
  },
);

const noteIdSchemas = { params: idParamSchema };
vatRouter.get(
  "/notes/:id",
  requireAuth(),
  requirePermission("vat.view"),
  validate(noteIdSchemas),
  async (req, res) => {
    const { params } = input(req, noteIdSchemas);
    res.json({ data: await vatService.getNote(authedCtx(req), params.id) });
  },
);

const noteCreateSchemas = { body: createVatNoteBodySchema };
vatRouter.post(
  "/notes",
  requireAuth(),
  requirePermission("vat.note.create"),
  validate(noteCreateSchemas),
  async (req, res) => {
    const { body } = input(req, noteCreateSchemas);
    const { note, created } = await vatService.createNote(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: note });
  },
);

// VAT-15/16: the input-credit tracker, late claims and VAT adjustments.

const inputCreditSchemas = { query: inputCreditQuerySchema };
vatRouter.get(
  "/input-credit",
  requireAuth(),
  requirePermission("vat.view"),
  validate(inputCreditSchemas),
  async (req, res) => {
    const { query } = input(req, inputCreditSchemas);
    const { rows, total, totals } = await inputCreditService.tracker(authedCtx(req), query);
    res.json({ data: rows, meta: { ...listMeta(query, total), totals } });
  },
);

const lateClaimSchemas = { params: idParamSchema, body: lateInputClaimBodySchema };
vatRouter.post(
  "/input-credit/:id/claim",
  requireAuth(),
  requirePermission("vat.adjust"),
  validate(lateClaimSchemas),
  async (req, res) => {
    const { params, body } = input(req, lateClaimSchemas);
    const { adjustment, created } = await inputCreditService.claimLate(
      authedCtx(req),
      params.id,
      body,
    );
    res.status(created ? 201 : 200).json({ data: adjustment });
  },
);

const adjustmentListSchemas = { query: vatAdjustmentListQuerySchema };
vatRouter.get(
  "/adjustments",
  requireAuth(),
  requirePermission("vat.view"),
  validate(adjustmentListSchemas),
  async (req, res) => {
    const { query } = input(req, adjustmentListSchemas);
    const { rows, total } = await inputCreditService.listAdjustments(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const adjustmentSchemas = { params: idParamSchema };
vatRouter.get(
  "/adjustments/:id",
  requireAuth(),
  requirePermission("vat.view"),
  validate(adjustmentSchemas),
  async (req, res) => {
    const { params } = input(req, adjustmentSchemas);
    res.json({ data: await inputCreditService.getAdjustment(authedCtx(req), params.id) });
  },
);

// VAT-09: Mushak-6.2.1, the combined purchase–sales register by product.

const register621Schemas = { query: register621QuerySchema };
vatRouter.get(
  "/register-6-2-1",
  requireAuth(),
  requirePermission("vat.view"),
  validate(register621Schemas),
  async (req, res) => {
    const { query } = input(req, register621Schemas);
    const { products, total } = await register621Service.register621(authedCtx(req), query);
    res.json({ data: products, meta: listMeta(query, total) });
  },
);

const register621ExportSchemas = { query: register621ExportQuerySchema };
vatRouter.get(
  "/register-6-2-1/export",
  requireAuth(),
  requirePermission("vat.export"),
  validate(register621ExportSchemas),
  async (req, res) => {
    const { query } = input(req, register621ExportSchemas);
    sendFile(res, await register621Service.exportRegister621(authedCtx(req), query));
  },
);

// VAT-11: Mushak-6.10.

const mushak610Schemas = { query: mushak610QuerySchema };
vatRouter.get(
  "/mushak-6-10",
  requireAuth(),
  requirePermission("vat.view"),
  validate(mushak610Schemas),
  async (req, res) => {
    const { query } = input(req, mushak610Schemas);
    res.json({ data: await returnsService.mushak610(authedCtx(req), query) });
  },
);

const mushak610ExportSchemas = { query: mushak610ExportQuerySchema };
vatRouter.get(
  "/mushak-6-10/export",
  requireAuth(),
  requirePermission("vat.export"),
  validate(mushak610ExportSchemas),
  async (req, res) => {
    const { query } = input(req, mushak610ExportSchemas);
    sendFile(res, await returnsService.exportMushak610(authedCtx(req), query));
  },
);

// VAT-12: the Mushak-9.1 return.

const returnSchemas = { query: vatReturnQuerySchema };
vatRouter.get(
  "/return-9-1",
  requireAuth(),
  requirePermission("vat.view"),
  validate(returnSchemas),
  async (req, res) => {
    const { query } = input(req, returnSchemas);
    res.json({ data: await returnsService.vatReturn(authedCtx(req), query) });
  },
);

const returnExportSchemas = { query: vatReturnExportQuerySchema };
vatRouter.get(
  "/return-9-1/export",
  requireAuth(),
  requirePermission("vat.export"),
  validate(returnExportSchemas),
  async (req, res) => {
    const { query } = input(req, returnExportSchemas);
    sendFile(res, await returnsService.exportVatReturn(authedCtx(req), query));
  },
);
