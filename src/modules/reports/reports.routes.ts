import {
  dashboardQuerySchema,
  reportExportQuerySchema,
  reportQuerySchema,
} from "@supershop/shared";
import { eq } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { db } from "../../db/client";
import { business, users } from "../../db/schema";
import { sendPdf } from "../../lib/pdf";
import { authedCtx } from "../../lib/request-context";
import { requireAnyPermission, requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import { CONTENT_TYPES } from "../imports/tabular";
import { exportFileName, reportPdf, reportXlsx } from "./report-export";
import * as dashboardService from "./dashboard.service";
import * as reportsService from "./reports.service";

const REPORT_PERMISSIONS = [
  "report.sales",
  "report.profit",
  "report.stock",
  "report.purchase",
  "report.cashier",
  "report.accounting",
] as const;

const keyParams = z.strictObject({
  key: z.string().regex(/^[a-z_]{3,40}$/, { error: "Unknown report" }),
});

/** /api/v1/reports — the report centre (RPT-02…07, ACC-06, INV-08/09). */
export const reportsRouter: Router = Router();

reportsRouter.get("/", requireAuth(), requireAnyPermission(...REPORT_PERMISSIONS), (req, res) => {
  res.json({ data: reportsService.catalog(authedCtx(req)) });
});

const runSchemas = { params: keyParams, query: reportQuerySchema };
reportsRouter.get(
  "/:key",
  requireAuth(),
  requireAnyPermission(...REPORT_PERMISSIONS),
  validate(runSchemas),
  async (req, res) => {
    const { params, query } = input(req, runSchemas);
    res.json({ data: await reportsService.run(authedCtx(req), params.key, query) });
  },
);

const exportSchemas = { params: keyParams, query: reportExportQuerySchema };
reportsRouter.get(
  "/:key/export",
  requireAuth(),
  requirePermission("report.export"),
  validate(exportSchemas),
  async (req, res) => {
    const { params, query } = input(req, exportSchemas);
    const context = authedCtx(req);
    const { format, ...filters } = query;
    const report = await reportsService.run(context, params.key, filters);
    if (format === "pdf") {
      const [shop] = await db.select({ name: business.name }).from(business).limit(1);
      const [me] = await db
        .select({ name: users.name })
        .from(users)
        .where(eq(users.id, context.actor.id));
      sendPdf(
        res,
        await reportPdf(report, shop?.name ?? "", me?.name ?? ""),
        exportFileName(report, "pdf"),
      );
      return;
    }
    const bytes = await reportXlsx(report);
    res.setHeader("Content-Type", CONTENT_TYPES.xlsx);
    res.setHeader("Content-Length", String(bytes.length));
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${exportFileName(report, "xlsx")}"`,
    );
    res.end(bytes);
  },
);

/** /api/v1/dashboard — the owner's day at a glance (RPT-01). */
export const dashboardRouter: Router = Router();

const dashboardSchemas = { query: dashboardQuerySchema };
dashboardRouter.get(
  "/",
  requireAuth(),
  requirePermission("dashboard.view"),
  validate(dashboardSchemas),
  async (req, res) => {
    const { query } = input(req, dashboardSchemas);
    res.json({ data: await dashboardService.dashboard(authedCtx(req), query) });
  },
);
