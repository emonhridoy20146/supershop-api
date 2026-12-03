import {
  createTransferBodySchema,
  dispatchTransferBodySchema,
  idParamSchema,
  reasonBodySchema,
  receiveTransferBodySchema,
  settleIntercompanyBodySchema,
  transferListQuerySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAnyPermission, requireAuth, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import { sendPdf } from "../../lib/pdf";
import { settle } from "./intercompany.service";
import {
  challan,
  challanFileName,
  intercompanyInvoicePdf,
  renderChallanPdf,
} from "./transfer-challan";
import * as transfersService from "./transfers.service";

/**
 * /api/v1/transfers — branch-to-branch transfers (INV-04). A transfer belongs to two branches, so
 * these routes take no acting branch: the service checks the actor against the sending or the
 * receiving branch of the document, whichever the action belongs to.
 */
export const transfersRouter: Router = Router();

const listSchemas = { query: transferListQuerySchema };
transfersRouter.get(
  "/",
  requireAuth(),
  requirePermission("transfer.view"),
  optionalBranch(),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await transfersService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createSchemas = { body: createTransferBodySchema };
transfersRouter.post(
  "/",
  requireAuth(),
  requirePermission("transfer.create"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { transfer, created } = await transfersService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: transfer });
  },
);

const idSchemas = { params: idParamSchema };
transfersRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("transfer.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await transfersService.get(authedCtx(req), params.id) });
  },
);

// VAT-10: the Mushak-6.5 challan, for whoever sends, receives or keeps the VAT books.
const CHALLAN_PERMISSIONS = ["transfer.dispatch", "transfer.receive", "vat.view"] as const;
transfersRouter.get(
  "/:id/challan",
  requireAuth(),
  requireAnyPermission(...CHALLAN_PERMISSIONS),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await challan(authedCtx(req), params.id) });
  },
);

transfersRouter.get(
  "/:id/challan.pdf",
  requireAuth(),
  requireAnyPermission(...CHALLAN_PERMISSIONS),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    const document = await challan(authedCtx(req), params.id);
    sendPdf(res, await renderChallanPdf(document), challanFileName(document));
  },
);

// D-159 (Q-ORG13): the seller's Mushak-6.3 of a sale to another legal entity.
transfersRouter.get(
  "/:id/invoice.pdf",
  requireAuth(),
  requireAnyPermission(...CHALLAN_PERMISSIONS),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    const invoice = await intercompanyInvoicePdf(authedCtx(req), params.id);
    sendPdf(res, invoice.pdf, invoice.fileName);
  },
);

// D-159 (Q-ORG13): the buying entity pays the selling entity.
const settleSchemas = { params: idParamSchema, body: settleIntercompanyBodySchema };
transfersRouter.post(
  "/:id/settlements",
  requireAuth(),
  requirePermission("cash_transfer.create"),
  validate(settleSchemas),
  async (req, res) => {
    const { params, body } = input(req, settleSchemas);
    await settle(authedCtx(req), params.id, body);
    res.json({ data: await transfersService.get(authedCtx(req), params.id) });
  },
);

const dispatchSchemas = { params: idParamSchema, body: dispatchTransferBodySchema };
transfersRouter.post(
  "/:id/dispatch",
  requireAuth(),
  requirePermission("transfer.dispatch"),
  validate(dispatchSchemas),
  async (req, res) => {
    const { params, body } = input(req, dispatchSchemas);
    res.json({ data: await transfersService.dispatch(authedCtx(req), params.id, body) });
  },
);

const receiveSchemas = { params: idParamSchema, body: receiveTransferBodySchema };
transfersRouter.post(
  "/:id/receive",
  requireAuth(),
  requirePermission("transfer.receive"),
  validate(receiveSchemas),
  async (req, res) => {
    const { params, body } = input(req, receiveSchemas);
    res.json({ data: await transfersService.receive(authedCtx(req), params.id, body) });
  },
);

const cancelSchemas = { params: idParamSchema, body: reasonBodySchema };
transfersRouter.post(
  "/:id/cancel",
  requireAuth(),
  requireAnyPermission("transfer.create", "transfer.dispatch"),
  validate(cancelSchemas),
  async (req, res) => {
    const { params, body } = input(req, cancelSchemas);
    res.json({ data: await transfersService.cancel(authedCtx(req), params.id, body.reason) });
  },
);
