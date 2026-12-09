import { withMeta } from "../../lib/route-meta";
import {
  EDI_MAX_BYTES,
  EDIFACT_CONTENT_TYPE,
  acknowledgeEdiMessageBodySchema,
  createEdiConnectionBodySchema,
  ediConnectionListQuerySchema,
  ediMessageListQuerySchema,
  ediOutboxQuerySchema,
  idParamSchema,
  updateEdiConnectionBodySchema,
} from "@supershop/shared";
import express, { Router, type Request, type RequestHandler } from "express";
import { z } from "zod";
import { AppError } from "../../lib/errors";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { readCredential, requireAuth, requirePermission } from "../../middleware/auth";
import { applyLimiter, sessionLimiter } from "../../middleware/rate-limit";
import { input, validate } from "../../middleware/validate";
import * as edi from "./edi.service";

/**
 * /api/v1/edi — SRM-12 (D-213), the shop's side: EDI connections with suppliers and the log of
 * documents exchanged. Reading needs `supplier.edi.view`; changes need `supplier.edi.manage`.
 */
export const ediRouter: Router = Router();
ediRouter.use(requireAuth());

const HTTP_CREATED = 201;
const view = requirePermission("supplier.edi.view");
const manage = requirePermission("supplier.edi.manage");

const connectionListSchemas = { query: ediConnectionListQuerySchema };
ediRouter.get("/connections", view, validate(connectionListSchemas), async (req, res) => {
  const { query } = input(req, connectionListSchemas);
  const { rows, total } = await edi.listConnections(query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const createSchemas = { body: createEdiConnectionBodySchema };
ediRouter.post("/connections", manage, validate(createSchemas), async (req, res) => {
  const { body } = input(req, createSchemas);
  res.status(HTTP_CREATED).json({ data: await edi.createConnection(authedCtx(req), body) });
});

const idSchemas = { params: idParamSchema };
ediRouter.get("/connections/:id", view, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await edi.getConnection(params.id) });
});

const updateSchemas = { params: idParamSchema, body: updateEdiConnectionBodySchema };
ediRouter.patch("/connections/:id", manage, validate(updateSchemas), async (req, res) => {
  const { params, body } = input(req, updateSchemas);
  res.json({ data: await edi.updateConnection(authedCtx(req), params.id, body) });
});

ediRouter.post("/connections/:id/rotate-key", manage, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await edi.rotateKey(authedCtx(req), params.id) });
});

ediRouter.post("/connections/:id/rotate-secret", manage, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await edi.rotateSecret(authedCtx(req), params.id) });
});

const messageListSchemas = { query: ediMessageListQuerySchema };
ediRouter.get("/messages", view, validate(messageListSchemas), async (req, res) => {
  const { query } = input(req, messageListSchemas);
  const { rows, total } = await edi.listMessages(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

ediRouter.get("/messages/:id", view, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await edi.getMessage(authedCtx(req), params.id) });
});

ediRouter.post("/messages/:id/resend", manage, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await edi.resend(authedCtx(req), params.id) });
});

// ---------------------------------------------------------------------------------------------

/**
 * /api/v1/edi-partner — SRM-12 (D-213), the supplier's system: authenticated only by its EDI key
 * (`Authorization: Bearer sse_…`), from its allowed addresses, rate-limited per connection. It
 * sends documents to `/inbox` and pulls ours from `/outbox`.
 */
export const ediPartnerRouter: Router = Router();

const partners = new WeakMap<Request, edi.EdiPartner>();

function partnerOf(req: Request): edi.EdiPartner {
  const partner = partners.get(req);
  if (!partner) throw new AppError("INTERNAL", "The EDI key check is missing on this route");
  return partner;
}

const requireEdiKey: RequestHandler = withMeta<RequestHandler>(
  async (req, res, next) => {
    const credential = readCredential(req);
    if (!credential || credential.viaCookie || !edi.looksLikeEdiKey(credential.token)) {
      throw new AppError("UNAUTHENTICATED", "Send the EDI key as Authorization: Bearer");
    }
    const partner = await edi.authenticateEdiKey(credential.token, req.ip ?? null);
    if (!partner) throw new AppError("UNAUTHENTICATED", "This EDI key is not valid");
    partners.set(req, partner);
    // As requireAuth does: the request carries its actor (here the supplier's EDI user).
    req.auth = {
      actor: partner.actor,
      sessionId: partner.connection.id,
      terminalId: null,
      viaCookie: false,
    };
    await applyLimiter(sessionLimiter, req, res);
    next();
  },
  { auth: true },
);
ediPartnerRouter.use(requireEdiKey);
ediPartnerRouter.use(
  express.text({ type: [EDIFACT_CONTENT_TYPE, "text/plain"], limit: EDI_MAX_BYTES }),
);

/** A JSON document (checked against the document schemas by the service) or EDIFACT text. */
const inboxSchemas = {
  body: z.union([z.string().max(EDI_MAX_BYTES), z.record(z.string(), z.unknown())]),
};
ediPartnerRouter.post("/inbox", validate(inboxSchemas), async (req, res) => {
  const { body } = input(req, inboxSchemas);
  res.json({ data: await edi.receive(authedCtx(req), partnerOf(req), body) });
});

const outboxSchemas = { query: ediOutboxQuerySchema };
ediPartnerRouter.get("/outbox", validate(outboxSchemas), async (req, res) => {
  const { query } = input(req, outboxSchemas);
  res.json({ data: await edi.pull(partnerOf(req), query) });
});

const ackSchemas = { params: idParamSchema, body: acknowledgeEdiMessageBodySchema };
ediPartnerRouter.post("/outbox/:id/ack", validate(ackSchemas), async (req, res) => {
  const { params, body } = input(req, ackSchemas);
  res.json({ data: await edi.acknowledge(partnerOf(req), params.id, body) });
});
