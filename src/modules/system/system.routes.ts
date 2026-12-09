import { masterDataExportQuerySchema } from "@supershop/shared";
import { Router } from "express";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { dataExportLimiter } from "../../middleware/rate-limit";
import { input, validate } from "../../middleware/validate";
import * as dataExport from "./data-export.service";
import * as health from "./health.service";
import * as retention from "./retention.service";

/** /api/v1/data-exports — ADM-03 (D-230): all master data, owner-level, audited. */
export const dataExportsRouter: Router = Router();
dataExportsRouter.use(requireAuth(), requirePermission("data.export"));

dataExportsRouter.get("/master/tables", async (req, res) => {
  res.json({ data: await dataExport.masterDataTables(authedCtx(req)) });
});

const masterSchemas = { query: masterDataExportQuerySchema };
dataExportsRouter.get("/master", dataExportLimiter, validate(masterSchemas), async (req, res) => {
  const { query } = input(req, masterSchemas);
  const file = await dataExport.exportMasterData(authedCtx(req), query);
  res.setHeader("Content-Type", file.contentType);
  res.setHeader("Content-Length", String(file.bytes.length));
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Content-Disposition", `attachment; filename="${file.fileName}"`);
  res.end(file.bytes);
});

/** /api/v1/system — ADM-05 (D-230): the system health page. */
export const systemRouter: Router = Router();
systemRouter.use(requireAuth(), requirePermission("system.health.view"));

systemRouter.get("/health", async (req, res) => {
  res.json({ data: await health.systemHealth(authedCtx(req)) });
});

/** OPS-09 (D-235): what is kept, for how long, and the last retention run. */
systemRouter.get("/retention", async (_req, res) => {
  res.json({ data: await retention.overview() });
});
