import {
  askAssistantBodySchema,
  assistantAskerListQuerySchema,
  assistantConversationListQuerySchema,
  createSopBodySchema,
  idParamSchema,
  sopListQuerySchema,
  updateSopBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { assistantAskLimiter } from "../../middleware/rate-limit";
import { input, validate } from "../../middleware/validate";
import * as assistant from "./assistant.service";
import * as sops from "./sops.service";

const HTTP_CREATED = 201;

/** /api/v1/assistant — the staff AI assistant (AIA-01, 02; D-226). */
export const assistantRouter: Router = Router();
assistantRouter.use(requireAuth());
assistantRouter.use(requirePermission("assistant.use"));
// The acting branch decides the on/off setting, prices and stock the assistant reads.
assistantRouter.use(optionalBranch());

assistantRouter.get("/status", async (req, res) => {
  res.json({ data: await assistant.status(authedCtx(req)) });
});

const askSchemas = { body: askAssistantBodySchema };
assistantRouter.post("/ask", assistantAskLimiter, validate(askSchemas), async (req, res) => {
  const { body } = input(req, askSchemas);
  res.status(HTTP_CREATED).json({ data: await assistant.ask(authedCtx(req), body) });
});

const listSchemas = { query: assistantConversationListQuerySchema };
assistantRouter.get("/conversations", validate(listSchemas), async (req, res) => {
  const { query } = input(req, listSchemas);
  const result = await assistant.listConversations(authedCtx(req), query);
  res.json({ data: result.rows, meta: listMeta(query, result.total) });
});

const askerSchemas = { query: assistantAskerListQuerySchema };
assistantRouter.get(
  "/askers",
  requirePermission("assistant.review"),
  validate(askerSchemas),
  async (req, res) => {
    const { query } = input(req, askerSchemas);
    const result = await assistant.listAskers(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const idSchemas = { params: idParamSchema };
assistantRouter.get("/conversations/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await assistant.getConversation(authedCtx(req), params.id) });
});

/** /api/v1/sops — the SOP documents the assistant answers from (AIA-01, D-226). */
export const sopsRouter: Router = Router();
sopsRouter.use(requireAuth());

const sopListSchemas = { query: sopListQuerySchema };
sopsRouter.get(
  "/",
  requirePermission("assistant.use"),
  validate(sopListSchemas),
  async (req, res) => {
    const { query } = input(req, sopListSchemas);
    const result = await sops.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

sopsRouter.get(
  "/:id",
  requirePermission("assistant.use"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await sops.get(authedCtx(req), params.id) });
  },
);

const createSchemas = { body: createSopBodySchema };
sopsRouter.post("/", requirePermission("sop.manage"), validate(createSchemas), async (req, res) => {
  const { body } = input(req, createSchemas);
  res.status(HTTP_CREATED).json({ data: await sops.create(authedCtx(req), body) });
});

const updateSchemas = { params: idParamSchema, body: updateSopBodySchema };
sopsRouter.patch(
  "/:id",
  requirePermission("sop.manage"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await sops.update(authedCtx(req), params.id, body) });
  },
);

sopsRouter.post(
  "/:id/publish",
  requirePermission("sop.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await sops.publish(authedCtx(req), params.id) });
  },
);

sopsRouter.post(
  "/:id/archive",
  requirePermission("sop.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await sops.archive(authedCtx(req), params.id) });
  },
);
