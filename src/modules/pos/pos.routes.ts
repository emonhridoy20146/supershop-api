import {
  createReceiptCaptureBodySchema,
  idParamSchema,
  idSchema,
  roundingLedgerQuerySchema,
  posEventListQuerySchema,
  recordPosEventsBodySchema,
  recordDisplayPlaysBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { z } from "zod";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requireBranch, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import { listMeta } from "../../lib/pagination";
import * as eventsService from "./pos-events.service";
import * as posService from "./pos.service";
import * as rounding from "./rounding.service";
import * as eReceipts from "../sales/e-receipts.service";
import * as displayAds from "../display/display-ads.service";

/** /api/v1/pos — what the web POS loads and looks up while ringing up bills (task 3.8). */
export const posRouter: Router = Router();

posRouter.get(
  "/catalog",
  requireAuth(),
  requirePermission("pos.access"),
  requireBranch(),
  async (req, res) => {
    const context = authedCtx(req);
    const version = await posService.catalogVersion(context);
    const etag = `"${version}"`;
    res.setHeader("ETag", etag);
    res.setHeader("Cache-Control", "private, no-cache");
    if (req.get("if-none-match") === etag) {
      res.status(304).end();
      return;
    }
    res.json({ data: await posService.catalog(context) });
  },
);

posRouter.get(
  "/terminals",
  requireAuth(),
  requirePermission("pos.access"),
  requireBranch(),
  async (req, res) => {
    res.json({ data: await posService.terminals(authedCtx(req)) });
  },
);

const couponSchemas = {
  params: z.strictObject({ code: z.string().trim().min(1).max(40) }),
  query: z.strictObject({ customerId: idSchema.optional() }),
};
posRouter.get(
  "/coupons/:code",
  requireAuth(),
  requirePermission("pos.access"),
  validate(couponSchemas),
  async (req, res) => {
    const { params, query } = input(req, couponSchemas);
    res.json({
      data: await posService.coupon(authedCtx(req), params.code, query.customerId ?? null),
    });
  },
);

const customerSchemas = { params: idParamSchema };
posRouter.get(
  "/customers/:id",
  requireAuth(),
  requirePermission("pos.access"),
  requireBranch(),
  validate(customerSchemas),
  async (req, res) => {
    const { params } = input(req, customerSchemas);
    res.json({ data: await posService.customer(authedCtx(req), params.id) });
  },
);

const recordSchemas = { body: recordPosEventsBodySchema };
/** POS-02/POS-21: bills cancelled before payment and removed lines, reported by the counter. */
posRouter.post(
  "/events",
  requireAuth(),
  requirePermission("pos.access"),
  requireBranch(),
  validate(recordSchemas),
  async (req, res) => {
    const { body } = input(req, recordSchemas);
    res.status(201).json({ data: await eventsService.record(authedCtx(req), body) });
  },
);

const eventListSchemas = { query: posEventListQuerySchema };
posRouter.get(
  "/events",
  requireAuth(),
  requirePermission("sale.activity.view"),
  validate(eventListSchemas),
  async (req, res) => {
    const { query } = input(req, eventListSchemas);
    const result = await eventsService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const captureSchemas = { body: createReceiptCaptureBodySchema };
/** POS-33 (D-195): the customer display's QR code for the e-receipt. */
posRouter.post(
  "/receipt-captures",
  requireAuth(),
  requirePermission("pos.access"),
  requireBranch(),
  validate(captureSchemas),
  async (req, res) => {
    const { body } = input(req, captureSchemas);
    const { capture, created } = await eReceipts.createCapture(authedCtx(req), body.id);
    res.status(created ? 201 : 200).json({ data: capture });
  },
);

const captureIdSchemas = { params: idParamSchema };
posRouter.get(
  "/receipt-captures/:id",
  requireAuth(),
  requirePermission("pos.access"),
  validate(captureIdSchemas),
  async (req, res) => {
    const { params } = input(req, captureIdSchemas);
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ data: await eReceipts.getCapture(authedCtx(req), params.id) });
  },
);

const roundingSchemas = { query: roundingLedgerQuerySchema };
/** POS-27 (D-195): cash rounding and change kept for customers. */
posRouter.get(
  "/rounding-ledger",
  requireAuth(),
  requirePermission("report.cashier"),
  validate(roundingSchemas),
  async (req, res) => {
    const { query } = input(req, roundingSchemas);
    const result = await rounding.list(authedCtx(req), query);
    res.json({
      data: result.rows,
      meta: { ...listMeta(query, result.total), summary: result.summary },
    });
  },
);

/** CFD-09 (D-196): the customer display's ad playlists for this branch, and the one live now. */
posRouter.get(
  "/display-schedule",
  requireAuth(),
  requirePermission("pos.access"),
  requireBranch(),
  async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ data: await displayAds.scheduleFor(authedCtx(req)) });
  },
);

const displayPlaysSchemas = { body: recordDisplayPlaysBodySchema };
/** CFD-09 (D-196): proof of play, sent by the counter in batches; a resent play counts once. */
posRouter.post(
  "/display-plays",
  requireAuth(),
  requirePermission("pos.access"),
  requireBranch(),
  validate(displayPlaysSchemas),
  async (req, res) => {
    const { body } = input(req, displayPlaysSchemas);
    res.json({ data: await displayAds.recordPlays(authedCtx(req), body) });
  },
);
