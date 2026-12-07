import {
  campaignEffectivenessQuerySchema,
  promotionEffectivenessQuerySchema,
  staffPerformanceQuerySchema,
  supplierScorecardQuerySchema,
  warehouseScorecardQuerySchema,
  categoryContributionQuerySchema,
  churnListQuerySchema,
  cohortQuerySchema,
  kpiProgressQuerySchema,
  kpiTargetBodySchema,
  likeForLikeQuerySchema,
  lossPreventionQuerySchema,
  priceElasticityQuerySchema,
  updateKpiTargetBodySchema,
  analyticsQueryBodySchema,
  analyticsRefreshBodySchema,
  analyticsScheduleBodySchema,
  analyticsScheduleListQuerySchema,
  idParamSchema,
  updateAnalyticsScheduleBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import { CONTENT_TYPES } from "../imports/tabular";
import * as schedules from "./analytics-schedules.service";
import * as analytics from "./analytics.service";
import * as effectiveness from "./effectiveness.service";
import * as insights from "./insights.service";
import * as kpis from "./kpi.service";
import * as scorecards from "./scorecards.service";

const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const idSchemas = { params: idParamSchema };

/**
 * /api/v1/analytics — the reporting store and the analytics workspace (BIZ-01, 02; D-174).
 * Questions stay inside the caller's branches; cost, margin and stock value need
 * `report.profit`. Saved views of the workspace use /saved-views with screen `analytics`.
 */
export const analyticsRouter: Router = Router();
analyticsRouter.use(requireAuth());

const querySchemas = { body: analyticsQueryBodySchema };
analyticsRouter.post(
  "/query",
  requirePermission("analytics.view"),
  validate(querySchemas),
  async (req, res) => {
    const { body } = input(req, querySchemas);
    res.json({ data: await analytics.query(authedCtx(req), body) });
  },
);

analyticsRouter.post(
  "/query/export",
  requirePermission("analytics.view"),
  validate(querySchemas),
  async (req, res) => {
    const { body } = input(req, querySchemas);
    const file = await analytics.exportQuery(authedCtx(req), body);
    res.setHeader("Content-Type", CONTENT_TYPES.xlsx);
    res.setHeader("Content-Length", String(file.content.length));
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Disposition", `attachment; filename="${file.fileName}"`);
    res.end(file.content);
  },
);

analyticsRouter.get("/status", requirePermission("analytics.view"), async (_req, res) => {
  res.json({ data: await analytics.status() });
});

const refreshSchemas = { body: analyticsRefreshBodySchema };
analyticsRouter.post(
  "/refresh",
  requirePermission("analytics.manage"),
  validate(refreshSchemas),
  async (req, res) => {
    const { body } = input(req, refreshSchemas);
    res.json({ data: await analytics.refresh(authedCtx(req), body) });
  },
);

// Scheduled emails -------------------------------------------------------------------------------

const scheduleListSchemas = { query: analyticsScheduleListQuerySchema };
analyticsRouter.get(
  "/schedules",
  requirePermission("analytics.manage"),
  validate(scheduleListSchemas),
  async (req, res) => {
    const { query } = input(req, scheduleListSchemas);
    const { rows, total } = await schedules.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const scheduleCreateSchemas = { body: analyticsScheduleBodySchema };
analyticsRouter.post(
  "/schedules",
  requirePermission("analytics.manage"),
  validate(scheduleCreateSchemas),
  async (req, res) => {
    const { body } = input(req, scheduleCreateSchemas);
    res.status(HTTP_CREATED).json({ data: await schedules.create(authedCtx(req), body) });
  },
);

analyticsRouter.get(
  "/schedules/:id",
  requirePermission("analytics.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await schedules.get(authedCtx(req), params.id) });
  },
);

analyticsRouter.get(
  "/schedules/:id/runs",
  requirePermission("analytics.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await schedules.runs(authedCtx(req), params.id) });
  },
);

const scheduleUpdateSchemas = { params: idParamSchema, body: updateAnalyticsScheduleBodySchema };
analyticsRouter.patch(
  "/schedules/:id",
  requirePermission("analytics.manage"),
  validate(scheduleUpdateSchemas),
  async (req, res) => {
    const { params, body } = input(req, scheduleUpdateSchemas);
    res.json({ data: await schedules.update(authedCtx(req), params.id, body) });
  },
);

analyticsRouter.delete(
  "/schedules/:id",
  requirePermission("analytics.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    await schedules.remove(authedCtx(req), params.id);
    res.status(HTTP_NO_CONTENT).end();
  },
);

analyticsRouter.post(
  "/schedules/:id/send",
  requirePermission("analytics.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await schedules.sendNow(authedCtx(req), params.id) });
  },
);

// Insights (BIZ-06, 07, 09; D-176) ---------------------------------------------------------------

const lossSchemas = { query: lossPreventionQuerySchema };
analyticsRouter.get(
  "/loss-prevention",
  requirePermission("loss_prevention.view"),
  validate(lossSchemas),
  async (req, res) => {
    const { query } = input(req, lossSchemas);
    res.json({ data: await insights.lossPrevention(authedCtx(req), query) });
  },
);

const lflSchemas = { query: likeForLikeQuerySchema };
analyticsRouter.get(
  "/like-for-like",
  requirePermission("analytics.view"),
  validate(lflSchemas),
  async (req, res) => {
    const { query } = input(req, lflSchemas);
    res.json({ data: await insights.likeForLike(authedCtx(req), query) });
  },
);

const contributionSchemas = { query: categoryContributionQuerySchema };
analyticsRouter.get(
  "/category-contribution",
  requirePermission("analytics.view"),
  validate(contributionSchemas),
  async (req, res) => {
    const { query } = input(req, contributionSchemas);
    res.json({ data: await insights.categoryContribution(authedCtx(req), query) });
  },
);

const elasticitySchemas = { query: priceElasticityQuerySchema };
analyticsRouter.get(
  "/price-elasticity",
  requirePermission("analytics.view"),
  validate(elasticitySchemas),
  async (req, res) => {
    const { query } = input(req, elasticitySchemas);
    res.json({ data: await insights.priceElasticity(authedCtx(req), query) });
  },
);

const cohortSchemas = { query: cohortQuerySchema };
analyticsRouter.get(
  "/cohorts",
  requirePermission("analytics.view"),
  validate(cohortSchemas),
  async (req, res) => {
    const { query } = input(req, cohortSchemas);
    res.json({ data: await insights.cohorts(authedCtx(req), query) });
  },
);

/** Names and phones of customers: needs the customer list too. */
const churnSchemas = { query: churnListQuerySchema };
analyticsRouter.get(
  "/churn",
  requirePermission("analytics.view", "customer.view"),
  validate(churnSchemas),
  async (req, res) => {
    const { query } = input(req, churnSchemas);
    const { rows, total } = await insights.churn(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

// KPI targets (BIZ-10) ---------------------------------------------------------------------------

const kpiListSchemas = { query: kpiProgressQuerySchema };
analyticsRouter.get(
  "/kpis",
  requirePermission("kpi.view"),
  validate(kpiListSchemas),
  async (req, res) => {
    const { query } = input(req, kpiListSchemas);
    const { rows, total } = await kpis.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

analyticsRouter.get(
  "/kpis/:id",
  requirePermission("kpi.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await kpis.get(authedCtx(req), params.id) });
  },
);

const kpiCreateSchemas = { body: kpiTargetBodySchema };
analyticsRouter.post(
  "/kpis",
  requirePermission("kpi.manage"),
  validate(kpiCreateSchemas),
  async (req, res) => {
    const { body } = input(req, kpiCreateSchemas);
    res.status(HTTP_CREATED).json({ data: await kpis.create(authedCtx(req), body) });
  },
);

const kpiUpdateSchemas = { params: idParamSchema, body: updateKpiTargetBodySchema };
analyticsRouter.patch(
  "/kpis/:id",
  requirePermission("kpi.manage"),
  validate(kpiUpdateSchemas),
  async (req, res) => {
    const { params, body } = input(req, kpiUpdateSchemas);
    res.json({ data: await kpis.update(authedCtx(req), params.id, body) });
  },
);

// Scorecards (SRM-06, WMS-12, HRM-12; D-177) -----------------------------------------------------

const supplierCardSchemas = { query: supplierScorecardQuerySchema };
analyticsRouter.get(
  "/scorecards/suppliers",
  requirePermission("kpi.view"),
  validate(supplierCardSchemas),
  async (req, res) => {
    const { query } = input(req, supplierCardSchemas);
    const { rows, total } = await scorecards.supplierScorecards(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const warehouseCardSchemas = { query: warehouseScorecardQuerySchema };
analyticsRouter.get(
  "/scorecards/warehouses",
  requirePermission("kpi.view"),
  validate(warehouseCardSchemas),
  async (req, res) => {
    const { query } = input(req, warehouseCardSchemas);
    res.json({ data: await scorecards.warehouseScorecards(authedCtx(req), query) });
  },
);

const staffCardSchemas = { query: staffPerformanceQuerySchema };
analyticsRouter.get(
  "/scorecards/staff",
  requirePermission("kpi.view"),
  validate(staffCardSchemas),
  async (req, res) => {
    const { query } = input(req, staffCardSchemas);
    const { rows, total } = await scorecards.staffPerformance(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

// Promotion and campaign effectiveness (MKT-09; D-179) ------------------------------------------

const promotionEffectSchemas = { query: promotionEffectivenessQuerySchema };
analyticsRouter.get(
  "/effectiveness/promotions",
  requirePermission("analytics.view"),
  validate(promotionEffectSchemas),
  async (req, res) => {
    const { query } = input(req, promotionEffectSchemas);
    res.json({ data: await effectiveness.promotionEffectiveness(authedCtx(req), query) });
  },
);

const campaignEffectSchemas = { query: campaignEffectivenessQuerySchema };
analyticsRouter.get(
  "/effectiveness/campaigns",
  requirePermission("analytics.view"),
  validate(campaignEffectSchemas),
  async (req, res) => {
    const { query } = input(req, campaignEffectSchemas);
    res.json({ data: await effectiveness.campaignEffectiveness(authedCtx(req), query) });
  },
);
