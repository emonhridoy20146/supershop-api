import {
  deadLetterParamSchema,
  jobNameParamSchema,
  jobRunListQuerySchema,
  markdownSuggestionsQuerySchema,
  applyMarkdownBodySchema,
  posSignalsQuerySchema,
  reorderSuggestionsQuerySchema,
  runJobBodySchema,
  businessDateOf,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import { assertBranchInScope, resolveBranchId } from "../inventory/scope";
import { applyMarkdown, markdownSuggestions } from "../insights/markdown";
import { reorderSuggestions } from "../insights/reorder";
import { posSignals } from "../insights/signals";
import { listBranchScope } from "../purchasing/common";
import * as jobsService from "./jobs.service";

/** /api/v1/jobs — background jobs, their run log and dead letters (OPS-01, ADM-06). */
export const jobsRouter: Router = Router();

jobsRouter.get("/", requireAuth(), requirePermission("job.view"), async (_req, res) => {
  res.json({ data: await jobsService.list() });
});

const runsSchemas = { query: jobRunListQuerySchema };
jobsRouter.get(
  "/runs",
  requireAuth(),
  requirePermission("job.view"),
  validate(runsSchemas),
  async (req, res) => {
    const { query } = input(req, runsSchemas);
    const { rows, total } = await jobsService.runs(query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

jobsRouter.get(
  "/dead-letters",
  requireAuth(),
  requirePermission("job.view"),
  validate(runsSchemas),
  async (req, res) => {
    const { query } = input(req, runsSchemas);
    const { rows, total } = await jobsService.runs({ ...query, deadOnly: true });
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const retrySchemas = { params: deadLetterParamSchema };
jobsRouter.post(
  "/runs/:id/retry",
  requireAuth(),
  requirePermission("job.manage"),
  validate(retrySchemas),
  async (req, res) => {
    const { params } = input(req, retrySchemas);
    res.status(202).json({ data: await jobsService.retry(authedCtx(req), params.id) });
  },
);

const runSchemas = { params: jobNameParamSchema, body: runJobBodySchema };
jobsRouter.post(
  "/:name/run",
  requireAuth(),
  requirePermission("job.manage"),
  validate(runSchemas),
  async (req, res) => {
    const { params, body } = input(req, runSchemas);
    res.status(202).json({ data: await jobsService.runNow(authedCtx(req), params.name, body) });
  },
);

/** /api/v1/reorder-suggestions (PUR-04) */
export const reorderSuggestionsRouter: Router = Router();

const reorderSchemas = { query: reorderSuggestionsQuerySchema };
reorderSuggestionsRouter.get(
  "/",
  requireAuth(),
  requirePermission("po.view"),
  validate(reorderSchemas),
  async (req, res) => {
    const { query } = input(req, reorderSchemas);
    const branchId = resolveBranchId(authedCtx(req), query.branchId);
    res.json({ data: await reorderSuggestions(branchId, { supplierId: query.supplierId }) });
  },
);

/** /api/v1/markdown-suggestions (PRC-09) */
export const markdownSuggestionsRouter: Router = Router();

const markdownSchemas = { query: markdownSuggestionsQuerySchema };
markdownSuggestionsRouter.get(
  "/",
  requireAuth(),
  requirePermission("product.view"),
  validate(markdownSchemas),
  async (req, res) => {
    const { query } = input(req, markdownSchemas);
    const branchId = resolveBranchId(authedCtx(req), query.branchId);
    res.json({ data: await markdownSuggestions(branchId) });
  },
);

const applySchemas = { body: applyMarkdownBodySchema };
markdownSuggestionsRouter.post(
  "/apply",
  requireAuth(),
  requirePermission("product.price.update"),
  validate(applySchemas),
  async (req, res) => {
    const { body } = input(req, applySchemas);
    const context = authedCtx(req);
    assertBranchInScope(context, body.branchId);
    const { change, created } = await applyMarkdown(context, body);
    res.status(created ? 201 : 200).json({ data: change });
  },
);

/** /api/v1/pos-signals (POS-21) */
export const posSignalsRouter: Router = Router();

const signalSchemas = { query: posSignalsQuerySchema };
posSignalsRouter.get(
  "/",
  requireAuth(),
  requirePermission("report.cashier"),
  validate(signalSchemas),
  async (req, res) => {
    const { query } = input(req, signalSchemas);
    const context = authedCtx(req);
    if (query.branchId) assertBranchInScope(context, query.branchId);
    res.json({
      data: await posSignals(
        listBranchScope(context, query.branchId),
        query.date ?? businessDateOf(new Date()),
      ),
    });
  },
);
