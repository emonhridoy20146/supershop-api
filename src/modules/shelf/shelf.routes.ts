import {
  createFixtureBodySchema,
  eslAckBodySchema,
  eslExportQuerySchema,
  eslFeedQuerySchema,
  eslLabelListQuerySchema,
  eslRefreshBodySchema,
  fixtureListQuerySchema,
  createLabelScaleBodySchema,
  idParamSchema,
  idSchema,
  labelScaleListQuerySchema,
  labelScaleLoadBodySchema,
  labelScaleLoadListQuerySchema,
  labelScalePluQuerySchema,
  createShelfCameraBodySchema,
  resolveShelfFindingBodySchema,
  shelfCameraListQuerySchema,
  shelfCameraReportQuerySchema,
  shelfCaptureBodySchema,
  shelfCaptureListQuerySchema,
  shelfFindingListQuerySchema,
  updateShelfCameraBodySchema,
  scalePluAttributesBodySchema,
  updateLabelScaleBodySchema,
  planogramComplianceQuerySchema,
  setPlanogramBodySchema,
  unplacedQuerySchema,
  updateFixtureBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { z } from "zod";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAnyPermission, requireAuth, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import * as esl from "./esl.service";
import * as scales from "./label-scales.service";
import * as cameras from "./shelf-cameras.service";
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

/** /api/v1/label-scales — label-printing scales and their PLU lists (INT-12, D-217). */
export const labelScaleRouter: Router = Router();
labelScaleRouter.use(requireAuth(), optionalBranch());

const scaleListSchemas = { query: labelScaleListQuerySchema };
labelScaleRouter.get(
  "/",
  requireAnyPermission("label_scale.manage", "label_scale.sync"),
  validate(scaleListSchemas),
  async (req, res) => {
    const { query } = input(req, scaleListSchemas);
    const { rows, total } = await scales.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createScaleSchemas = { body: createLabelScaleBodySchema };
labelScaleRouter.post(
  "/",
  requirePermission("label_scale.manage"),
  validate(createScaleSchemas),
  async (req, res) => {
    const { body } = input(req, createScaleSchemas);
    const result = await scales.create(authedCtx(req), body);
    res.status(result.created ? HTTP_CREATED : HTTP_OK).json({ data: result.scale });
  },
);

const variantParamSchemas = { params: z.strictObject({ variantId: idSchema }) };
labelScaleRouter.get(
  "/plu-details/:variantId",
  requirePermission("label_scale.manage"),
  validate(variantParamSchemas),
  async (req, res) => {
    const { params } = input(req, variantParamSchemas);
    res.json({ data: await scales.getAttributes(params.variantId) });
  },
);

const attributeSchemas = {
  params: z.strictObject({ variantId: idSchema }),
  body: scalePluAttributesBodySchema,
};
labelScaleRouter.put(
  "/plu-details/:variantId",
  requirePermission("label_scale.manage"),
  validate(attributeSchemas),
  async (req, res) => {
    const { params, body } = input(req, attributeSchemas);
    res.json({ data: await scales.setAttributes(authedCtx(req), params.variantId, body) });
  },
);

labelScaleRouter.get(
  "/:id",
  requireAnyPermission("label_scale.manage", "label_scale.sync"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await scales.get(authedCtx(req), params.id) });
  },
);

const updateScaleSchemas = { params: idParamSchema, body: updateLabelScaleBodySchema };
labelScaleRouter.patch(
  "/:id",
  requirePermission("label_scale.manage"),
  validate(updateScaleSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateScaleSchemas);
    res.json({ data: await scales.update(authedCtx(req), params.id, body) });
  },
);

const pluSchemas = { params: idParamSchema, query: labelScalePluQuerySchema };
labelScaleRouter.get(
  "/:id/plus",
  requireAnyPermission("label_scale.sync", "label_scale.manage"),
  validate(pluSchemas),
  async (req, res) => {
    const { params, query } = input(req, pluSchemas);
    const result = await scales.plus(authedCtx(req), params.id, query);
    if (result.format === "json") {
      res.json({ data: result.data });
      return;
    }
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${result.fileName}"`);
    res.setHeader("X-Scale-Checksum", result.checksum);
    res.send(result.bytes);
  },
);

const loadSchemas = { params: idParamSchema, body: labelScaleLoadBodySchema };
labelScaleRouter.post(
  "/:id/loads",
  requirePermission("label_scale.sync"),
  validate(loadSchemas),
  async (req, res) => {
    const { params, body } = input(req, loadSchemas);
    res.json({ data: await scales.reportLoad(authedCtx(req), params.id, body) });
  },
);

const loadListSchemas = { params: idParamSchema, query: labelScaleLoadListQuerySchema };
labelScaleRouter.get(
  "/:id/loads",
  requireAnyPermission("label_scale.manage", "label_scale.sync"),
  validate(loadListSchemas),
  async (req, res) => {
    const { params, query } = input(req, loadListSchemas);
    const { rows, total } = await scales.loads(authedCtx(req), params.id, query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

/** /api/v1/shelf-cameras — the shelf camera pilot (INT-17, D-218). */
export const shelfCameraRouter: Router = Router();
shelfCameraRouter.use(requireAuth(), optionalBranch());

const cameraListSchemas = { query: shelfCameraListQuerySchema };
shelfCameraRouter.get(
  "/",
  requirePermission("shelf_camera.view"),
  validate(cameraListSchemas),
  async (req, res) => {
    const { query } = input(req, cameraListSchemas);
    const { rows, total } = await cameras.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createCameraSchemas = { body: createShelfCameraBodySchema };
shelfCameraRouter.post(
  "/",
  requirePermission("shelf_camera.manage"),
  validate(createCameraSchemas),
  async (req, res) => {
    const { body } = input(req, createCameraSchemas);
    const result = await cameras.create(authedCtx(req), body);
    res.status(result.created ? HTTP_CREATED : HTTP_OK).json({ data: result.camera });
  },
);

const captureListSchemas = { query: shelfCaptureListQuerySchema };
shelfCameraRouter.get(
  "/captures",
  requirePermission("shelf_camera.view"),
  validate(captureListSchemas),
  async (req, res) => {
    const { query } = input(req, captureListSchemas);
    const { rows, total } = await cameras.listCaptures(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

shelfCameraRouter.get(
  "/captures/:id",
  requirePermission("shelf_camera.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await cameras.getCapture(authedCtx(req), params.id) });
  },
);

const findingListSchemas = { query: shelfFindingListQuerySchema };
shelfCameraRouter.get(
  "/findings",
  requirePermission("shelf_camera.view"),
  validate(findingListSchemas),
  async (req, res) => {
    const { query } = input(req, findingListSchemas);
    const { rows, total } = await cameras.listFindings(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const resolveSchemas = { params: idParamSchema, body: resolveShelfFindingBodySchema };
shelfCameraRouter.post(
  "/findings/:id/resolve",
  requirePermission("shelf_camera.resolve"),
  validate(resolveSchemas),
  async (req, res) => {
    const { params, body } = input(req, resolveSchemas);
    res.json({ data: await cameras.resolveFinding(authedCtx(req), params.id, body) });
  },
);

const reportSchemas = { query: shelfCameraReportQuerySchema };
shelfCameraRouter.get(
  "/report",
  requirePermission("shelf_camera.view"),
  validate(reportSchemas),
  async (req, res) => {
    const { query } = input(req, reportSchemas);
    res.json({ data: await cameras.report(authedCtx(req), query) });
  },
);

shelfCameraRouter.get(
  "/:id",
  requirePermission("shelf_camera.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await cameras.get(authedCtx(req), params.id) });
  },
);

const updateCameraSchemas = { params: idParamSchema, body: updateShelfCameraBodySchema };
shelfCameraRouter.patch(
  "/:id",
  requirePermission("shelf_camera.manage"),
  validate(updateCameraSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateCameraSchemas);
    res.json({ data: await cameras.update(authedCtx(req), params.id, body) });
  },
);

const captureSchemas = { params: idParamSchema, body: shelfCaptureBodySchema };
shelfCameraRouter.post(
  "/:id/captures",
  requirePermission("shelf_camera.report"),
  validate(captureSchemas),
  async (req, res) => {
    const { params, body } = input(req, captureSchemas);
    res.json({ data: await cameras.receiveCapture(authedCtx(req), params.id, body) });
  },
);
