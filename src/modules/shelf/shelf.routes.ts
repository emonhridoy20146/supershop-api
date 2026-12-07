import {
  createFixtureBodySchema,
  eslAckBodySchema,
  eslExportQuerySchema,
  eslFeedQuerySchema,
  eslLabelListQuerySchema,
  eslRefreshBodySchema,
  fixtureListQuerySchema,
  idParamSchema,
  idSchema,
  planogramComplianceQuerySchema,
  setPlanogramBodySchema,
  unplacedQuerySchema,
  updateFixtureBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { z } from "zod";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import * as esl from "./esl.service";
import * as planogram from "./planogram.service";

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const idSchemas = { params: idParamSchema };
const branchQuerySchema = z.strictObject({ branchId: idSchema.optional() });

/** /api/v1/planogram — fixtures, layouts and the shelf report (CAT-17, D-186). */
export const planogramRouter: Router = Router();
planogramRouter.use(requireAuth(), optionalBranch());

const fixtureListSchemas = { query: fixtureListQuerySchema };
planogramRouter.get(
  "/fixtures",
  requirePermission("product.view"),
  validate(fixtureListSchemas),
  async (req, res) => {
    const { query } = input(req, fixtureListSchemas);
    const { rows, total } = await planogram.listFixtures(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createFixtureSchemas = { body: createFixtureBodySchema };
planogramRouter.post(
  "/fixtures",
  requirePermission("planogram.manage"),
  validate(createFixtureSchemas),
  async (req, res) => {
    const { body } = input(req, createFixtureSchemas);
    const result = await planogram.createFixture(authedCtx(req), body);
    res.status(result.created ? HTTP_CREATED : HTTP_OK).json({ data: result.fixture });
  },
);

planogramRouter.get(
  "/fixtures/:id",
  requirePermission("product.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await planogram.getFixture(authedCtx(req), params.id) });
  },
);

const updateFixtureSchemas = { params: idParamSchema, body: updateFixtureBodySchema };
planogramRouter.patch(
  "/fixtures/:id",
  requirePermission("planogram.manage"),
  validate(updateFixtureSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateFixtureSchemas);
    res.json({ data: await planogram.updateFixture(authedCtx(req), params.id, body) });
  },
);

const positionsSchemas = { params: idParamSchema, body: setPlanogramBodySchema };
planogramRouter.put(
  "/fixtures/:id/positions",
  requirePermission("planogram.manage"),
  validate(positionsSchemas),
  async (req, res) => {
    const { params, body } = input(req, positionsSchemas);
    res.json({ data: await planogram.setPositions(authedCtx(req), params.id, body) });
  },
);

const complianceSchemas = { query: planogramComplianceQuerySchema };
planogramRouter.get(
  "/compliance",
  requirePermission("stock.view"),
  validate(complianceSchemas),
  async (req, res) => {
    const { query } = input(req, complianceSchemas);
    res.json({ data: await planogram.compliance(authedCtx(req), query) });
  },
);

const unplacedSchemas = { query: unplacedQuerySchema };
planogramRouter.get(
  "/unplaced",
  requirePermission("stock.view"),
  validate(unplacedSchemas),
  async (req, res) => {
    const { query } = input(req, unplacedSchemas);
    const { rows, total } = await planogram.unplaced(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const placementSchemas = { params: idParamSchema, query: branchQuerySchema };
planogramRouter.get(
  "/variants/:id",
  requirePermission("product.view"),
  validate(placementSchemas),
  async (req, res) => {
    const { params, query } = input(req, placementSchemas);
    res.json({ data: await planogram.placements(authedCtx(req), params.id, query.branchId) });
  },
);

/** /api/v1/esl — the electronic shelf label feed (INT-06, D-186). */
export const eslRouter: Router = Router();
eslRouter.use(requireAuth(), optionalBranch(), requirePermission("esl.manage"));

const feedSchemas = { query: eslFeedQuerySchema };
eslRouter.get("/feed", validate(feedSchemas), async (req, res) => {
  const { query } = input(req, feedSchemas);
  res.json({ data: await esl.feed(authedCtx(req), query) });
});

const ackSchemas = { body: eslAckBodySchema };
eslRouter.post("/ack", validate(ackSchemas), async (req, res) => {
  const { body } = input(req, ackSchemas);
  res.json({ data: await esl.acknowledge(authedCtx(req), body) });
});

const labelListSchemas = { query: eslLabelListQuerySchema };
eslRouter.get("/labels", validate(labelListSchemas), async (req, res) => {
  const { query } = input(req, labelListSchemas);
  const { rows, total } = await esl.labels(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const summarySchemas = { query: branchQuerySchema };
eslRouter.get("/summary", validate(summarySchemas), async (req, res) => {
  const { query } = input(req, summarySchemas);
  res.json({ data: await esl.summary(authedCtx(req), query.branchId) });
});

const refreshSchemas = { body: eslRefreshBodySchema };
eslRouter.post("/refresh", validate(refreshSchemas), async (req, res) => {
  const { body } = input(req, refreshSchemas);
  res.json({ data: await esl.refresh(authedCtx(req), body.branchId) });
});

const exportSchemas = { query: eslExportQuerySchema };
eslRouter.get("/export", validate(exportSchemas), async (req, res) => {
  const { query } = input(req, exportSchemas);
  const result = await esl.exportLabels(authedCtx(req), query);
  if (result.format === "json") {
    res.json({ data: result.data });
    return;
  }
  res.setHeader("Content-Type", result.contentType);
  res.setHeader("Content-Disposition", `attachment; filename="${result.fileName}"`);
  res.send(result.bytes);
});
