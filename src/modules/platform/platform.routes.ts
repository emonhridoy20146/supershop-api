import {
  apiKeyListQuerySchema,
  createApiKeyBodySchema,
  createWebhookBodySchema,
  idParamSchema,
  idSchema,
  revokeApiKeyBodySchema,
  updateWebhookBodySchema,
  webhookDeliveryListQuerySchema,
  webhookListQuerySchema,
} from "@supershop/shared";
import { Router } from "express";
import { z } from "zod";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as apiKeys from "./api-keys.service";
import * as webhooks from "./webhooks.service";

const HTTP_CREATED = 201;
const idSchemas = { params: idParamSchema };

/** /api/v1/api-keys — keys for third-party systems (INT-05, D-183). */
export const apiKeysRouter: Router = Router();
apiKeysRouter.use(requireAuth(), requirePermission("api_key.manage"));

const keyListSchemas = { query: apiKeyListQuerySchema };
apiKeysRouter.get("/", validate(keyListSchemas), async (req, res) => {
  const { query } = input(req, keyListSchemas);
  const { rows, total } = await apiKeys.list(query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const issueSchemas = { body: createApiKeyBodySchema };
apiKeysRouter.post("/", validate(issueSchemas), async (req, res) => {
  const { body } = input(req, issueSchemas);
  res.status(HTTP_CREATED).json({ data: await apiKeys.issue(authedCtx(req), body) });
});

apiKeysRouter.get("/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await apiKeys.get(params.id) });
});

const revokeSchemas = { params: idParamSchema, body: revokeApiKeyBodySchema };
apiKeysRouter.post("/:id/revoke", validate(revokeSchemas), async (req, res) => {
  const { params, body } = input(req, revokeSchemas);
  res.json({ data: await apiKeys.revoke(authedCtx(req), params.id, body) });
});

/** /api/v1/webhook-endpoints — signed outbound webhooks (INT-05, D-183). */
export const webhookEndpointsRouter: Router = Router();
webhookEndpointsRouter.use(requireAuth(), requirePermission("webhook.manage"));

webhookEndpointsRouter.get("/events", (_req, res) => {
  res.json({ data: webhooks.events() });
});

const hookListSchemas = { query: webhookListQuerySchema };
webhookEndpointsRouter.get("/", validate(hookListSchemas), async (req, res) => {
  const { query } = input(req, hookListSchemas);
  const { rows, total } = await webhooks.list(query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const createSchemas = { body: createWebhookBodySchema };
webhookEndpointsRouter.post("/", validate(createSchemas), async (req, res) => {
  const { body } = input(req, createSchemas);
  res.status(HTTP_CREATED).json({ data: await webhooks.create(authedCtx(req), body) });
});

webhookEndpointsRouter.get("/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await webhooks.get(params.id) });
});

const updateSchemas = { params: idParamSchema, body: updateWebhookBodySchema };
webhookEndpointsRouter.patch("/:id", validate(updateSchemas), async (req, res) => {
  const { params, body } = input(req, updateSchemas);
  res.json({ data: await webhooks.update(authedCtx(req), params.id, body) });
});

webhookEndpointsRouter.post("/:id/rotate-secret", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await webhooks.rotateSecret(authedCtx(req), params.id) });
});

webhookEndpointsRouter.post("/:id/test", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await webhooks.test(authedCtx(req), params.id) });
});

const deliveryListSchemas = { params: idParamSchema, query: webhookDeliveryListQuerySchema };
webhookEndpointsRouter.get("/:id/deliveries", validate(deliveryListSchemas), async (req, res) => {
  const { params, query } = input(req, deliveryListSchemas);
  const { rows, total } = await webhooks.deliveries(params.id, query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const redeliverSchemas = {
  params: z.strictObject({ id: idSchema, deliveryId: idSchema }),
};
webhookEndpointsRouter.post(
  "/:id/deliveries/:deliveryId/redeliver",
  validate(redeliverSchemas),
  async (req, res) => {
    const { params } = input(req, redeliverSchemas);
    res.json({ data: await webhooks.redeliver(authedCtx(req), params.id, params.deliveryId) });
  },
);
