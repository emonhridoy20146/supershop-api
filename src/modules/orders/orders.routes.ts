import {
  assignOrderBodySchema,
  cancelOrderBodySchema,
  codDueQuerySchema,
  codDepositListQuerySchema,
  returnRequestBodySchema,
  orderRidersQuerySchema,
  codSettlementBodySchema,
  createStaffOrderBodySchema,
  deliverOrderBodySchema,
  idParamSchema,
  orderListQuerySchema,
  orderNoteBodySchema,
  pickOrderBodySchema,
  proposeSubstitutionBodySchema,
  returnOrderBodySchema,
  riderLocationBodySchema,
  riderRouteBodySchema,
  riderRouteQuerySchema,
  sendOrderPayLinkBodySchema,
  confirmQrIntentBodySchema,
  createDoorQrBodySchema,
  idSchema,
  startMaskedCallBodySchema,
  voiceWebhookBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { z } from "zod";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAnyPermission, requireAuth, requirePermission } from "../../middleware/auth";
import {
  deliveryCodeLimiter,
  riderLocationLimiter,
  shareLinkLimiter,
  payLinkOrderLimiter,
  payLinkUserLimiter,
  webhookLimiter,
} from "../../middleware/rate-limit";
import { input, validate } from "../../middleware/validate";
import { createHmac, timingSafeEqual } from "node:crypto";
import express from "express";
import { env } from "../../config/env";
import { AppError } from "../../lib/errors";
import * as maskedCalls from "./masked-calls.service";
import * as substitutions from "./substitutions.service";
import * as ordersService from "./orders.service";
import * as payLinks from "./pay-links.service";
import * as riderService from "./rider.service";
import * as tracking from "./tracking.service";

/**
 * /api/v1/orders — the staff side of online orders (ONL-05…10): the board, each move of the
 * workflow, delivery and the cash on delivery. Branch-scoped like every document.
 */
export const ordersRouter: Router = Router();

const listSchemas = { query: orderListQuerySchema };
ordersRouter.get(
  "/",
  requireAuth(),
  requirePermission("order.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total } = await ordersService.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createSchemas = { body: createStaffOrderBodySchema };
ordersRouter.post(
  "/",
  requireAuth(),
  requirePermission("order.create"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { order, created } = await ordersService.createStaffOrder(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: order });
  },
);

const ridersSchemas = { query: orderRidersQuerySchema };
ordersRouter.get(
  "/riders",
  requireAuth(),
  requirePermission("order.assign"),
  validate(ridersSchemas),
  async (req, res) => {
    const { query } = input(req, ridersSchemas);
    res.json({ data: await ordersService.riders(authedCtx(req), query.branchId) });
  },
);

/** ONL-15 (D-172): the rider's open stops in route order, with directions. */
const myRouteSchemas = { query: riderRouteQuerySchema };
ordersRouter.get(
  "/my-route",
  requireAuth(),
  requirePermission("order.deliver"),
  validate(myRouteSchemas),
  async (req, res) => {
    const { query } = input(req, myRouteSchemas);
    res.json({ data: await riderService.myRoute(authedCtx(req), query.branchId) });
  },
);

const setRouteSchemas = { body: riderRouteBodySchema };
ordersRouter.put(
  "/my-route",
  requireAuth(),
  requirePermission("order.deliver"),
  validate(setRouteSchemas),
  async (req, res) => {
    const { body } = input(req, setRouteSchemas);
    res.json({ data: await riderService.setRoute(authedCtx(req), body.orderIds) });
  },
);

/** ONL-15: the rider's position, kept only while they have orders out. */
const locationSchemas = { body: riderLocationBodySchema };
ordersRouter.post(
  "/rider-locations",
  requireAuth(),
  requirePermission("order.deliver"),
  riderLocationLimiter,
  validate(locationSchemas),
  async (req, res) => {
    const { body } = input(req, locationSchemas);
    const result = await riderService.recordLocation(authedCtx(req), body);
    res.status(result.stored ? 201 : 200).json({ data: result });
  },
);

const codDueSchemas = { query: codDueQuerySchema };
ordersRouter.get(
  "/cod-held",
  requireAuth(),
  requireAnyPermission("order.deliver", "order.manage", "pos.access"),
  validate(codDueSchemas),
  async (req, res) => {
    const { query } = input(req, codDueSchemas);
    res.json({ data: await ordersService.codHeld(authedCtx(req), query) });
  },
);

const depositSchemas = { query: codDepositListQuerySchema };
ordersRouter.get(
  "/cod-deposits",
  requireAuth(),
  requireAnyPermission("order.manage", "report.cashier"),
  validate(depositSchemas),
  async (req, res) => {
    const { query } = input(req, depositSchemas);
    const { report, total } = await ordersService.codDeposits(authedCtx(req), query);
    res.json({ data: report, meta: listMeta(query, total) });
  },
);

const settleSchemas = { body: codSettlementBodySchema };
ordersRouter.post(
  "/cod-settlements",
  requireAuth(),
  requirePermission("pos.access"),
  validate(settleSchemas),
  async (req, res) => {
    const { body } = input(req, settleSchemas);
    res.status(201).json({ data: await ordersService.settleCod(authedCtx(req), body) });
  },
);

const idSchemas = { params: idParamSchema };
ordersRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("order.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await ordersService.get(authedCtx(req), params.id) });
  },
);

const noteSchemas = { params: idParamSchema, body: orderNoteBodySchema };
ordersRouter.post(
  "/:id/confirm",
  requireAuth(),
  requirePermission("order.manage"),
  validate(noteSchemas),
  async (req, res) => {
    const { params, body } = input(req, noteSchemas);
    res.json({ data: await ordersService.confirm(authedCtx(req), params.id, body.note) });
  },
);

ordersRouter.post(
  "/:id/start-picking",
  requireAuth(),
  requirePermission("order.pick"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await ordersService.startPicking(authedCtx(req), params.id) });
  },
);

const pickSchemas = { params: idParamSchema, body: pickOrderBodySchema };
ordersRouter.post(
  "/:id/pick",
  requireAuth(),
  requirePermission("order.pick"),
  validate(pickSchemas),
  async (req, res) => {
    const { params, body } = input(req, pickSchemas);
    res.json({ data: await ordersService.pick(authedCtx(req), params.id, body) });
  },
);

// APP-11 (D-265): substitutes proposed to the customer's app while picking.
const proposeSchemas = { params: idParamSchema, body: proposeSubstitutionBodySchema };
ordersRouter.post(
  "/:id/substitutions",
  requireAuth(),
  requirePermission("order.pick"),
  validate(proposeSchemas),
  async (req, res) => {
    const { params, body } = input(req, proposeSchemas);
    const { proposals, created } = await substitutions.propose(authedCtx(req), params.id, body);
    res.status(created ? 201 : 200).json({ data: proposals });
  },
);

const proposalsSchemas = { params: idParamSchema };
ordersRouter.get(
  "/:id/substitutions",
  requireAuth(),
  requirePermission("order.view"),
  validate(proposalsSchemas),
  async (req, res) => {
    const { params } = input(req, proposalsSchemas);
    res.json({ data: await substitutions.forStaff(authedCtx(req), params.id) });
  },
);

ordersRouter.post(
  "/:id/pack",
  requireAuth(),
  requirePermission("order.pick"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await ordersService.pack(authedCtx(req), params.id) });
  },
);

const assignSchemas = { params: idParamSchema, body: assignOrderBodySchema };
ordersRouter.post(
  "/:id/assign",
  requireAuth(),
  requirePermission("order.assign"),
  validate(assignSchemas),
  async (req, res) => {
    const { params, body } = input(req, assignSchemas);
    res.json({ data: await ordersService.assign(authedCtx(req), params.id, body.userId) });
  },
);

ordersRouter.post(
  "/:id/dispatch",
  requireAuth(),
  requireAnyPermission("order.assign", "order.deliver"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await ordersService.dispatch(authedCtx(req), params.id) });
  },
);

/** ONL-16 (D-172): sends the customer a fresh door code (the old one stops working). */
ordersRouter.post(
  "/:id/delivery-code",
  requireAuth(),
  requirePermission("order.deliver"),
  deliveryCodeLimiter,
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await ordersService.resendDeliveryCode(authedCtx(req), params.id) });
  },
);

const deliverSchemas = { params: idParamSchema, body: deliverOrderBodySchema };
ordersRouter.post(
  "/:id/deliver",
  requireAuth(),
  requirePermission("order.deliver"),
  validate(deliverSchemas),
  async (req, res) => {
    const { params, body } = input(req, deliverSchemas);
    res.json({ data: await ordersService.deliver(authedCtx(req), params.id, body) });
  },
);

const returnRequestSchemas = { params: idParamSchema, body: returnRequestBodySchema };
ordersRouter.post(
  "/:id/return-request",
  requireAuth(),
  requirePermission("order.deliver"),
  validate(returnRequestSchemas),
  async (req, res) => {
    const { params, body } = input(req, returnRequestSchemas);
    res.json({ data: await ordersService.requestReturn(authedCtx(req), params.id, body) });
  },
);

const payLinkSchemas = { params: idParamSchema, body: sendOrderPayLinkBodySchema };
ordersRouter.post(
  "/:id/payment-link",
  requireAuth(),
  requirePermission("order.manage"),
  payLinkUserLimiter,
  payLinkOrderLimiter,
  validate(payLinkSchemas),
  async (req, res) => {
    const { params, body } = input(req, payLinkSchemas);
    res.json({ data: await payLinks.send(authedCtx(req), params.id, body) });
  },
);

const cancelSchemas = { params: idParamSchema, body: cancelOrderBodySchema };
ordersRouter.post(
  "/:id/cancel",
  requireAuth(),
  requirePermission("order.manage"),
  validate(cancelSchemas),
  async (req, res) => {
    const { params, body } = input(req, cancelSchemas);
    res.json({ data: await ordersService.cancel(authedCtx(req), params.id, body.reason) });
  },
);

const returnSchemas = { params: idParamSchema, body: returnOrderBodySchema };
ordersRouter.post(
  "/:id/return",
  requireAuth(),
  requirePermission("order.manage"),
  validate(returnSchemas),
  async (req, res) => {
    const { params, body } = input(req, returnSchemas);
    res.json({ data: await ordersService.takeBack(authedCtx(req), params.id, body) });
  },
);

// ONL-29 (D-210): calls to the customer through the shop's virtual number.
const callSchemas = { params: idParamSchema, body: startMaskedCallBodySchema };
ordersRouter.post(
  "/:id/calls",
  requireAuth(),
  requireAnyPermission("order.deliver", "order.pick", "order.manage"),
  validate(callSchemas),
  async (req, res) => {
    const { params, body } = input(req, callSchemas);
    res.status(201).json({ data: await maskedCalls.start(authedCtx(req), params.id, body.id) });
  },
);

const orderIdSchemas = { params: idParamSchema };
ordersRouter.get(
  "/:id/calls",
  requireAuth(),
  requirePermission("order.view"),
  validate(orderIdSchemas),
  async (req, res) => {
    const { params } = input(req, orderIdSchemas);
    res.json({ data: await maskedCalls.list(authedCtx(req), params.id) });
  },
);

// ONL-30 (D-210): Bangla QR for the cash on delivery, shown by the rider at the door.
const doorQrSchemas = { params: idParamSchema, body: createDoorQrBodySchema };
ordersRouter.post(
  "/:id/door-qr",
  requireAuth(),
  requireAnyPermission("order.deliver", "order.manage"),
  validate(doorQrSchemas),
  async (req, res) => {
    const { params, body } = input(req, doorQrSchemas);
    const { intent, created } = await ordersService.createDoorQr(authedCtx(req), params.id, body);
    res.status(created ? 201 : 200).json({ data: intent });
  },
);

const doorQrParams = z.strictObject({ id: idSchema, intentId: idSchema });
const doorQrViewSchemas = { params: doorQrParams };
ordersRouter.get(
  "/:id/door-qr/:intentId",
  requireAuth(),
  requireAnyPermission("order.deliver", "order.manage"),
  validate(doorQrViewSchemas),
  async (req, res) => {
    const { params } = input(req, doorQrViewSchemas);
    res.json({ data: await ordersService.doorQr(authedCtx(req), params.id, params.intentId) });
  },
);

const doorQrConfirmSchemas = { params: doorQrParams, body: confirmQrIntentBodySchema };
ordersRouter.post(
  "/:id/door-qr/:intentId/confirm",
  requireAuth(),
  requireAnyPermission("order.deliver", "order.manage"),
  validate(doorQrConfirmSchemas),
  async (req, res) => {
    const { params, body } = input(req, doorQrConfirmSchemas);
    res.json({
      data: await ordersService.confirmDoorQr(
        authedCtx(req),
        params.id,
        params.intentId,
        body.transactionId,
      ),
    });
  },
);

/**
 * WEBHOOK /api/v1/webhooks/voice (ONL-29, D-210): the voice provider's status changes and
 * inbound calls to the virtual number, signed with `VOICE_WEBHOOK_SECRET` (HMAC-SHA256 hex of
 * the raw body in `X-Voice-Signature`). Mounted before the JSON parser.
 */
export function voiceSignatureValid(raw: Buffer, header: string | undefined): boolean {
  const secret = env.VOICE_WEBHOOK_SECRET;
  if (!secret || !header) return false;
  const expected = createHmac("sha256", secret).update(raw).digest();
  const given = Buffer.from(header, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export const voiceWebhookRouter: Router = Router();
voiceWebhookRouter.use(webhookLimiter);
voiceWebhookRouter.post(
  "/",
  express.raw({ type: "application/json", limit: "16kb" }),
  async (req, res) => {
    const raw: unknown = req.body;
    if (!Buffer.isBuffer(raw) || !voiceSignatureValid(raw, req.get("x-voice-signature"))) {
      throw new AppError("UNAUTHENTICATED", "Signature missing or wrong");
    }
    const parsed = voiceWebhookBodySchema.safeParse(parseJson(raw));
    if (!parsed.success) {
      throw new AppError("VALIDATION_FAILED", "Not a voice event", [
        { path: "body", message: "Unexpected fields" },
      ]);
    }
    res.json({ data: await maskedCalls.handleWebhook(parsed.data) });
  },
);

function parseJson(raw: Buffer): unknown {
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * PUBLIC /api/v1/public/order-tracking/:token (ONL-15, D-172): the signed tracking link from the
 * "out for delivery" SMS. Rate-limited per address; never cached.
 */
const TRACK_TOKEN_LENGTH = 56;
const trackParams = z.strictObject({ token: z.string().length(TRACK_TOKEN_LENGTH) });
export const publicOrderTrackingRouter: Router = Router();
publicOrderTrackingRouter.use(shareLinkLimiter);
publicOrderTrackingRouter.get("/:token", async (req, res) => {
  const parsed = trackParams.safeParse(req.params);
  res.setHeader("Cache-Control", "private, no-store");
  res.json({ data: await tracking.trackingPage(parsed.success ? parsed.data.token : "") });
});
