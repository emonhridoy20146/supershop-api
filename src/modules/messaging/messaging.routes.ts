import {
  inboundSmsBodySchema,
  consentQuerySchema,
  messageLogQuerySchema,
  recordConsentBodySchema,
  registerPushDeviceBodySchema,
  removePushDeviceBodySchema,
  smsTemplateKeyParamSchema,
  testMessageBodySchema,
  whatsappTemplateBodySchema,
} from "@supershop/shared";
import express, { Router } from "express";
import { AppError } from "../../lib/errors";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAnyPermission, requireAuth, requirePermission } from "../../middleware/auth";
import { testMessageLimiter, webhookLimiter } from "../../middleware/rate-limit";
import { input, validate } from "../../middleware/validate";
import * as inbound from "./inbound-sms.service";
import * as messaging from "./messaging.service";
import * as whatsappInbox from "../whatsapp-inbox/whatsapp-inbox.service";

const manageIntegrations = requirePermission("integration.manage");

/**
 * /api/v1/messages — the unified message log over SMS, e-mail, push and WhatsApp, the channels'
 * set-up, test messages and the WhatsApp template mapping (task 7.5, INT-04, D-166).
 */
export const messagesRouter: Router = Router();
messagesRouter.use(requireAuth());

const logSchemas = { query: messageLogQuerySchema };
messagesRouter.get(
  "/",
  requirePermission("message.view"),
  validate(logSchemas),
  async (req, res) => {
    const { query } = input(req, logSchemas);
    const { rows, total } = await messaging.listLog(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

messagesRouter.get("/channels", manageIntegrations, (_req, res) => {
  res.json({ data: messaging.channels() });
});

const testSchemas = { body: testMessageBodySchema };
messagesRouter.post(
  "/test",
  manageIntegrations,
  testMessageLimiter,
  validate(testSchemas),
  async (req, res) => {
    const { body } = input(req, testSchemas);
    res.json({ data: await messaging.testSend(authedCtx(req), body) });
  },
);

messagesRouter.get("/whatsapp-templates", manageIntegrations, async (_req, res) => {
  res.json({ data: await messaging.whatsappTemplateList() });
});

const templateSchemas = { params: smsTemplateKeyParamSchema, body: whatsappTemplateBodySchema };
messagesRouter.put(
  "/whatsapp-templates/:key",
  manageIntegrations,
  validate(templateSchemas),
  async (req, res) => {
    const { params, body } = input(req, templateSchemas);
    res.json({ data: await messaging.updateWhatsappTemplate(authedCtx(req), params.key, body) });
  },
);

/** /api/v1/consents — CUS-07: a customer's consents by purpose and channel, with their history. */
export const consentsRouter: Router = Router();
consentsRouter.use(requireAuth());

const consentQuerySchemas = { query: consentQuerySchema };
consentsRouter.get(
  "/",
  requirePermission("customer.view"),
  validate(consentQuerySchemas),
  async (req, res) => {
    const { query } = input(req, consentQuerySchemas);
    res.json({ data: await messaging.customerConsents(query.customerId) });
  },
);

const consentSchemas = { body: recordConsentBodySchema };
consentsRouter.post(
  "/",
  requirePermission("consent.manage"),
  validate(consentSchemas),
  async (req, res) => {
    const { body } = input(req, consentSchemas);
    const { consents, created } = await messaging.recordConsent(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: consents });
  },
);

/**
 * /api/v1/push-devices — the signed-in user's own app devices (customer or staff app). No
 * permission beyond being signed in: each user only ever registers, lists and removes their own.
 */
export const pushDevicesRouter: Router = Router();
pushDevicesRouter.use(requireAuth());
// 10.7 (D-260): a device for the customer app (store.account) or a staff app (anyone who works
// with notifications, orders or the POS); the service matches the app to the account.
pushDevicesRouter.use(
  requireAnyPermission(
    "store.account",
    "notification.view",
    "order.deliver",
    "order.pick",
    "pos.access",
    "task.view",
  ),
);

pushDevicesRouter.get("/", async (req, res) => {
  res.json({ data: await messaging.myDevices(authedCtx(req)) });
});

const registerSchemas = { body: registerPushDeviceBodySchema };
pushDevicesRouter.post("/", validate(registerSchemas), async (req, res) => {
  const { body } = input(req, registerSchemas);
  res.json({ data: await messaging.registerDevice(authedCtx(req), body) });
});

const removeSchemas = { body: removePushDeviceBodySchema };
pushDevicesRouter.post("/remove", validate(removeSchemas), async (req, res) => {
  const { body } = input(req, removeSchemas);
  await messaging.removeDevice(authedCtx(req), body.token);
  res.status(204).end();
});

/**
 * /api/v1/webhooks/… — calls from providers. Public, but every call must carry the provider's
 * signature over the raw body (mounted before the JSON parser), and they are rate-limited.
 */
export const webhooksRouter: Router = Router();
webhooksRouter.use(webhookLimiter);

webhooksRouter.get("/whatsapp", (req, res) => {
  const challenge = messaging.whatsappVerification(req.query);
  if (challenge === null) throw new AppError("FORBIDDEN", "Verification failed");
  res.type("text/plain").send(challenge);
});

webhooksRouter.post(
  "/whatsapp",
  express.raw({ type: "application/json", limit: "1mb" }),
  async (req, res) => {
    const raw: unknown = req.body;
    if (
      !Buffer.isBuffer(raw) ||
      !messaging.whatsappSignatureValid(raw, req.get("x-hub-signature-256"))
    ) {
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
    const result = await messaging.handleWhatsappWebhook(payload);
    // ONL-26 (D-208): customer messages also land in the agent console's inbox.
    const messages = await whatsappInbox.receiveWebhook(payload);
    res.json({ data: { ...result, messages } });
  },
);

/** CUS-08 (D-197): replies to the shop's SMS number, with the gateway's shared secret. */
webhooksRouter.post("/sms", express.json({ limit: "16kb" }), async (req, res) => {
  const valid = inbound.inboundSecretValid(req.get("x-sms-inbound-secret"));
  if (valid === null) throw new AppError("NOT_FOUND", "Not found");
  if (!valid) throw new AppError("UNAUTHENTICATED", "Secret missing or wrong");
  const parsed = inboundSmsBodySchema.safeParse(req.body);
  if (!parsed.success) {
    throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
      { path: "body", message: "Send id, from and text" },
    ]);
  }
  res.json({ data: await inbound.handleInboundSms(parsed.data) });
});
