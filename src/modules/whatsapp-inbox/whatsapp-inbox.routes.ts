import {
  idParamSchema,
  whatsappAssignBodySchema,
  whatsappCloseBodySchema,
  whatsappConversationListQuerySchema,
  whatsappLinkCustomerBodySchema,
  whatsappReplyBodySchema,
  whatsappTransferBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as inbox from "./whatsapp-inbox.service";

/**
 * /api/v1/whatsapp-inbox — the agent console's WhatsApp conversations (ONL-26, D-208): the
 * queue, one thread, the customer's media, product suggestions from what they typed, replies,
 * claiming, moving to another branch, closing. Orders are placed with `POST /api/v1/orders`
 * (`source: "whatsapp"`, `conversationId`).
 */
// Anything but letters, digits, dot and dash becomes "_": "bill (1).pdf" → "bill__1_.pdf":
// https://regex101.com/?regex=%5B%5E%5Cw.-%5D&testString=bill%20(1).pdf
const UNSAFE_FILENAME = /[^\w.-]/g;

function safeFilename(name: string | null): string {
  return (name ?? "whatsapp-media").replace(UNSAFE_FILENAME, "_");
}

export const whatsappInboxRouter: Router = Router();
whatsappInboxRouter.use(requireAuth());

const listSchemas = { query: whatsappConversationListQuerySchema };
whatsappInboxRouter.get(
  "/",
  requirePermission("order.create"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total } = await inbox.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const idSchemas = { params: idParamSchema };
whatsappInboxRouter.get(
  "/messages/:id/media",
  requirePermission("order.create"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    const file = await inbox.media(authedCtx(req), params.id);
    res.setHeader("Content-Type", file.mime);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, max-age=300");
    res.setHeader("Content-Disposition", `inline; filename="${safeFilename(file.filename)}"`);
    res.send(file.bytes);
  },
);

whatsappInboxRouter.get(
  "/:id",
  requirePermission("order.create"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await inbox.get(authedCtx(req), params.id) });
  },
);

whatsappInboxRouter.get(
  "/:id/suggestions",
  requirePermission("order.create"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await inbox.suggestions(authedCtx(req), params.id) });
  },
);

whatsappInboxRouter.post(
  "/:id/read",
  requirePermission("order.create"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await inbox.markRead(authedCtx(req), params.id) });
  },
);

const replySchemas = { params: idParamSchema, body: whatsappReplyBodySchema };
whatsappInboxRouter.post(
  "/:id/reply",
  requirePermission("order.create"),
  validate(replySchemas),
  async (req, res) => {
    const { params, body } = input(req, replySchemas);
    res.json({ data: await inbox.reply(authedCtx(req), params.id, body) });
  },
);

const assignSchemas = { params: idParamSchema, body: whatsappAssignBodySchema };
whatsappInboxRouter.post(
  "/:id/assign",
  requirePermission("order.create"),
  validate(assignSchemas),
  async (req, res) => {
    const { params, body } = input(req, assignSchemas);
    res.json({ data: await inbox.assign(authedCtx(req), params.id, body.userId) });
  },
);

const transferSchemas = { params: idParamSchema, body: whatsappTransferBodySchema };
whatsappInboxRouter.post(
  "/:id/transfer",
  requirePermission("order.manage"),
  validate(transferSchemas),
  async (req, res) => {
    const { params, body } = input(req, transferSchemas);
    res.json({ data: await inbox.transfer(authedCtx(req), params.id, body) });
  },
);

const closeSchemas = { params: idParamSchema, body: whatsappCloseBodySchema };
whatsappInboxRouter.post(
  "/:id/close",
  requirePermission("order.create"),
  validate(closeSchemas),
  async (req, res) => {
    const { params, body } = input(req, closeSchemas);
    res.json({ data: await inbox.close(authedCtx(req), params.id, body.note) });
  },
);

whatsappInboxRouter.post(
  "/:id/reopen",
  requirePermission("order.create"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await inbox.reopen(authedCtx(req), params.id) });
  },
);

const customerSchemas = { params: idParamSchema, body: whatsappLinkCustomerBodySchema };
whatsappInboxRouter.post(
  "/:id/customer",
  requirePermission("order.create"),
  validate(customerSchemas),
  async (req, res) => {
    const { params, body } = input(req, customerSchemas);
    res.json({ data: await inbox.linkCustomer(authedCtx(req), params.id, body.customerId) });
  },
);
