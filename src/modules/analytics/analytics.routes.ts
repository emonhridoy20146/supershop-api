import {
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
