import { createHmac, timingSafeEqual } from "node:crypto";
import {
  banglaQrCallbackSchema,
  cancelPaymentIntentBodySchema,
  confirmQrIntentBodySchema,
  createGatewaySettlementBodySchema,
  createQrIntentBodySchema,
  gatewayReconciliationQuerySchema,
  gatewaySettlementListQuerySchema,
  idParamSchema,
  PAYMENT_GATEWAYS,
  parseTaka,
  paymentIntentListQuerySchema,
  paymentRefundListQuerySchema,
  postGatewaySettlementBodySchema,
  refundPaymentIntentBodySchema,
  startOrderPaymentBodySchema,
  type PaymentGateway,
} from "@supershop/shared";
import express, { Router, type Request, type RequestHandler } from "express";
import { z } from "zod";
import { env } from "../../config/env";
import { AppError, notFound } from "../../lib/errors";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import {
  requireAnyPermission,
  requireAuth,
  requireBranch,
  requirePermission,
} from "../../middleware/auth";
import { shareLinkLimiter, webhookLimiter } from "../../middleware/rate-limit";
import { input, validate } from "../../middleware/validate";
import { resolveBranchId } from "../inventory/scope";
import { gatewayOf } from "../integrations/payments";
import { acquirerRouter } from "./acquirer.routes";
import * as intents from "./intents.service";
import * as refunds from "./refunds.service";
import * as settlements from "./settlements.service";

const idSchemas = { params: idParamSchema };
const TOKEN_MIN = 16;
const TOKEN_MAX = 80;
/** Longest gateway field kept from a return or notification. */
const FIELD_MAX = 500;
/** "See other": the browser follows with a GET, whatever it arrived with. */
const SEE_OTHER = 303;
/**
 * An optional "sha256=" prefix on the signature. Matches "sha256=ab12"; leaves "ab12".
 * https://regex101.com/?regex=%5Esha256%3D&testString=sha256%3Dab12
 */
const SIGNATURE_PREFIX = /^sha256=/;
/**
 * The acquirer's words for a completed payment. Matches "SUCCESS", "Paid"; rejects "FAILED".
 * https://regex101.com/?regex=%5E(success%7Cpaid%7Ccompleted%7Capproved)%24&flags=i&testString=SUCCESS%0AFAILED
 */
const PAID_STATUS = /^(success|paid|completed|approved)$/i;

/** /api/v1/online-payments/… (task 7.8, INT-01, INT-02, PAY-07, POS-25, D-170). */
export const onlinePaymentsRouter: Router = Router();
onlinePaymentsRouter.use(requireAuth());
const viewPayments = requirePermission("payment_gateway.view");
const atCounterOrView = requireAnyPermission("pos.access", "payment_gateway.view");
const reconcile = requirePermission("payment_gateway.reconcile");

const intentListSchemas = { query: paymentIntentListQuerySchema };
onlinePaymentsRouter.get(
  "/intents",
  viewPayments,
  validate(intentListSchemas),
  async (req, res) => {
    const { query } = input(req, intentListSchemas);
    const { rows, total } = await intents.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const qrSchemas = { body: createQrIntentBodySchema };
onlinePaymentsRouter.post(
  "/intents/qr",
  requirePermission("pos.access"),
  requireBranch(),
  validate(qrSchemas),
  async (req, res) => {
    const { body } = input(req, qrSchemas);
    const context = authedCtx(req);
    const { intent, created } = await intents.createQr(context, resolveBranchId(context), body);
    res.status(created ? 201 : 200).json({ data: intent });
  },
);

onlinePaymentsRouter.get("/intents/:id", atCounterOrView, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await intents.get(authedCtx(req), params.id) });
});

const confirmSchemas = { params: idParamSchema, body: confirmQrIntentBodySchema };
onlinePaymentsRouter.post(
  "/intents/:id/confirm",
  requirePermission("pos.access"),
  validate(confirmSchemas),
  async (req, res) => {
    const { params, body } = input(req, confirmSchemas);
    res.json({ data: await intents.confirmQr(authedCtx(req), params.id, body.transactionId) });
  },
);

const cancelSchemas = { params: idParamSchema, body: cancelPaymentIntentBodySchema };
onlinePaymentsRouter.post(
  "/intents/:id/cancel",
  requirePermission("pos.access"),
  validate(cancelSchemas),
  async (req, res) => {
    const { params, body } = input(req, cancelSchemas);
    res.json({ data: await intents.cancel(authedCtx(req), params.id, body.reason) });
  },
);

const manualRefundSchemas = { params: idParamSchema, body: refundPaymentIntentBodySchema };
onlinePaymentsRouter.post(
  "/intents/:id/refunds",
  requirePermission("payment_gateway.refund"),
  validate(manualRefundSchemas),
  async (req, res) => {
    const { params, body } = input(req, manualRefundSchemas);
    const { refund, created } = await refunds.refundManually(authedCtx(req), params.id, body);
    res.status(created ? 201 : 200).json({ data: refund });
  },
);

const refundListSchemas = { query: paymentRefundListQuerySchema };
onlinePaymentsRouter.get(
  "/refunds",
  viewPayments,
  validate(refundListSchemas),
  async (req, res) => {
    const { query } = input(req, refundListSchemas);
    const { rows, total } = await refunds.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

onlinePaymentsRouter.get("/refunds/:id", viewPayments, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await refunds.get(authedCtx(req), params.id) });
});

onlinePaymentsRouter.post(
  "/refunds/:id/retry",
  requirePermission("payment_gateway.refund"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await refunds.retry(authedCtx(req), params.id) });
  },
);

const settlementListSchemas = { query: gatewaySettlementListQuerySchema };
onlinePaymentsRouter.get(
  "/settlements",
  viewPayments,
  validate(settlementListSchemas),
  async (req, res) => {
    const { query } = input(req, settlementListSchemas);
    const { rows, total } = await settlements.list(query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const settlementCreateSchemas = { body: createGatewaySettlementBodySchema };
onlinePaymentsRouter.post(
  "/settlements",
  reconcile,
  validate(settlementCreateSchemas),
  async (req, res) => {
    const { body } = input(req, settlementCreateSchemas);
    const { settlement, created } = await settlements.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: settlement });
  },
);

onlinePaymentsRouter.get(
  "/settlements/:id",
  viewPayments,
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await settlements.get(params.id) });
  },
);

const settlementPostSchemas = { params: idParamSchema, body: postGatewaySettlementBodySchema };
onlinePaymentsRouter.post(
  "/settlements/:id/post",
  reconcile,
  validate(settlementPostSchemas),
  async (req, res) => {
    const { params, body } = input(req, settlementPostSchemas);
    res.json({ data: await settlements.post(authedCtx(req), params.id, body) });
  },
);

onlinePaymentsRouter.post(
  "/settlements/:id/cancel",
  reconcile,
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await settlements.cancel(authedCtx(req), params.id) });
  },
);

// PAY-11 (D-203): Bangla QR outlet set-up, settlement file import, disputes.
onlinePaymentsRouter.use(acquirerRouter);

const reconciliationSchemas = { query: gatewayReconciliationQuerySchema };
onlinePaymentsRouter.get(
  "/reconciliation",
  viewPayments,
  validate(reconciliationSchemas),
  async (req, res) => {
    const { query } = input(req, reconciliationSchemas);
    res.json({ data: await settlements.reconciliation(query) });
  },
);

/**
 * PUBLIC (docs/06-security.md §3): /api/v1/public/order-payments/:token — the signed pay link
 * is the credential; rate-limited per address; a bad token answers 404 (ONL-14).
 */
const tokenParam = z.strictObject({ token: z.string().min(TOKEN_MIN).max(TOKEN_MAX) });
const tokenOnly: RequestHandler = (req, _res, next) => {
  if (!tokenParam.safeParse(req.params).success) throw notFound("Payment link");
  next();
};

export const publicOrderPaymentsRouter: Router = Router();
publicOrderPaymentsRouter.use(shareLinkLimiter);
publicOrderPaymentsRouter.get("/:token", tokenOnly, async (req, res) => {
  const { token } = tokenParam.parse(req.params);
  res.setHeader("Cache-Control", "private, no-store");
  res.json({ data: await intents.payPage(token) });
});
const startSchemas = { body: startOrderPaymentBodySchema };
publicOrderPaymentsRouter.post(
  "/:token/start",
  tokenOnly,
  validate(startSchemas),
  async (req, res) => {
    const { token } = tokenParam.parse(req.params);
    const { body } = input(req, startSchemas);
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ data: await intents.startPayment(token, body.gateway) });
  },
);

/**
 * PUBLIC: where gateways send the customer back, and post their notifications. Mounted before
 * the JSON parser and the origin check (a gateway's page posts from its own origin): nothing
 * here is trusted — every result is asked of the gateway itself by the service.
 */
const gatewayParam = z.strictObject({ gateway: z.enum(PAYMENT_GATEWAYS) });

function fields(req: Request): Record<string, string> {
  const merged: Record<string, unknown> = {
    ...(req.query as Record<string, unknown>),
    ...(typeof req.body === "object" && req.body !== null
      ? (req.body as Record<string, unknown>)
      : {}),
  };
  return Object.fromEntries(
    Object.entries(merged).flatMap(([key, value]) =>
      typeof value === "string" ? [[key, value.slice(0, FIELD_MAX)] as const] : [],
    ),
  );
}

function gatewayOfRequest(req: Request): PaymentGateway {
  const parsed = gatewayParam.safeParse(req.params);
  if (!parsed.success) throw notFound("Gateway");
  return parsed.data.gateway;
}

export const gatewayCallbacksRouter: Router = Router();
gatewayCallbacksRouter.use(shareLinkLimiter);
const form = express.urlencoded({ extended: false, limit: "64kb" });

const back: RequestHandler = async (req, res) => {
  const target = await intents.handleReturn(gatewayOfRequest(req), fields(req));
  res.redirect(SEE_OTHER, target);
};
gatewayCallbacksRouter.get("/:gateway/return", back);
gatewayCallbacksRouter.post("/:gateway/return", form, back);

gatewayCallbacksRouter.post("/:gateway/notify", form, async (req, res) => {
  res.json({ data: await intents.handleNotify(gatewayOfRequest(req), fields(req)) });
});

/** Development only: the fake gateway's "payment page" pays at once and comes back. */
gatewayCallbacksRouter.get("/:gateway/fake-pay", (req, res) => {
  const gateway = gatewayOfRequest(req);
  if (env.NODE_ENV === "production" || gatewayOf(gateway)?.mode !== "fake") {
    throw notFound("Gateway");
  }
  const query = fields(req);
  const amountPaisa = String(parseTaka(query.amount ?? "0"));
  const params = new URLSearchParams({
    ref: query.ref ?? "",
    status: query.status ?? "success",
    amountPaisa,
  });
  res.redirect(SEE_OTHER, `/api/v1/public/payments/${gateway}/return?${params.toString()}`);
});

/**
 * WEBHOOK: the Bangla QR acquirer's payment confirmation (INT-02). HMAC-SHA256 of the raw body
 * with `BANGLA_QR_CALLBACK_SECRET`, hex, in `X-Signature`; refused when the secret is not set.
 */
export function banglaQrSignatureValid(raw: Buffer, header: string | undefined): boolean {
  const secret = env.BANGLA_QR_CALLBACK_SECRET;
  if (!secret || !header) return false;
  const expected = createHmac("sha256", secret).update(raw).digest();
  const given = Buffer.from(header.replace(SIGNATURE_PREFIX, ""), "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export const banglaQrWebhookRouter: Router = Router();
banglaQrWebhookRouter.use(webhookLimiter);
banglaQrWebhookRouter.post(
  "/",
  express.raw({ type: "application/json", limit: "64kb" }),
  async (req, res) => {
    const raw: unknown = req.body;
    if (!Buffer.isBuffer(raw) || !banglaQrSignatureValid(raw, req.get("x-signature"))) {
      throw new AppError("UNAUTHENTICATED", "Signature missing or wrong");
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw.toString("utf8"));
    } catch {
      throw new AppError("VALIDATION_FAILED", "Body is not JSON", [
        { path: "body", message: "Not JSON" },
      ]);
    }
    const parsed = banglaQrCallbackSchema.safeParse(payload);
    if (!parsed.success) {
      throw new AppError("VALIDATION_FAILED", "Not a payment confirmation", [
        { path: "body", message: "Unexpected fields" },
      ]);
    }
    const body = parsed.data;
    const result = await intents.handleQrCallback({
      reference: body.reference,
      amountPaisa: parseTaka(body.amount),
      transactionId: body.transactionId,
      success: PAID_STATUS.test(body.status),
    });
    res.json({ data: result });
  },
);
