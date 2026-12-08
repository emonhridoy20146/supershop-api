import {
  createDisplayPlaylistBodySchema,
  displayPlaylistListQuerySchema,
  displayPlayReportQuerySchema,
  idParamSchema,
  updateDisplayPlaylistBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAnyPermission, requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as displayAds from "./display-ads.service";

/** /api/v1/display-playlists — customer display idle ad playlists (CFD-09, D-196). */
export const displayPlaylistsRouter: Router = Router();
displayPlaylistsRouter.use(requireAuth(), requirePermission("display.manage"));

const listSchemas = { query: displayPlaylistListQuerySchema };
displayPlaylistsRouter.get("/", validate(listSchemas), async (req, res) => {
  const { query } = input(req, listSchemas);
  const result = await displayAds.list(authedCtx(req), query);
  res.json({ data: result.rows, meta: listMeta(query, result.total) });
});

const idSchemas = { params: idParamSchema };
displayPlaylistsRouter.get("/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await displayAds.get(authedCtx(req), params.id) });
});

const createSchemas = { body: createDisplayPlaylistBodySchema };
displayPlaylistsRouter.post("/", validate(createSchemas), async (req, res) => {
  const { body } = input(req, createSchemas);
  const { playlist, created } = await displayAds.create(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: playlist });
});

const updateSchemas = { params: idParamSchema, body: updateDisplayPlaylistBodySchema };
displayPlaylistsRouter.patch("/:id", validate(updateSchemas), async (req, res) => {
  const { params, body } = input(req, updateSchemas);
  res.json({ data: await displayAds.update(authedCtx(req), params.id, body) });
});

/** /api/v1/display-plays — the proof-of-play report (CFD-09, D-196). */
export const displayPlaysRouter: Router = Router();
const reportSchemas = { query: displayPlayReportQuerySchema };
displayPlaysRouter.get(
  "/",
  requireAuth(),
  requireAnyPermission("display.manage", "report.sales"),
  validate(reportSchemas),
  async (req, res) => {
    const { query } = input(req, reportSchemas);
    res.json({ data: await displayAds.playReport(authedCtx(req), query) });
  },
);
