import {
  createSignageScreenBodySchema,
  recordDisplayPlaysBodySchema,
  signageScreenListQuerySchema,
  updateSignageScreenBodySchema,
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
import * as signage from "./signage.service";

const HTTP_OK = 200;
const HTTP_CREATED = 201;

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

/** /api/v1/signage-screens — in-store screens and their players (ADS-01, D-223). */
export const signageScreensRouter: Router = Router();
signageScreensRouter.use(requireAuth());

const screenListSchemas = { query: signageScreenListQuerySchema };
signageScreensRouter.get(
  "/",
  requirePermission("display.manage"),
  validate(screenListSchemas),
  async (req, res) => {
    const { query } = input(req, screenListSchemas);
    const result = await signage.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createScreenSchemas = { body: createSignageScreenBodySchema };
signageScreensRouter.post(
  "/",
  requirePermission("display.manage"),
  validate(createScreenSchemas),
  async (req, res) => {
    const { body } = input(req, createScreenSchemas);
    const { screen, created } = await signage.create(authedCtx(req), body);
    res.status(created ? HTTP_CREATED : HTTP_OK).json({ data: screen });
  },
);

signageScreensRouter.get(
  "/:id",
  requirePermission("display.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await signage.get(authedCtx(req), params.id) });
  },
);

const updateScreenSchemas = { params: idParamSchema, body: updateSignageScreenBodySchema };
signageScreensRouter.patch(
  "/:id",
  requirePermission("display.manage"),
  validate(updateScreenSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateScreenSchemas);
    res.json({ data: await signage.update(authedCtx(req), params.id, body) });
  },
);

/** The screen's player (API key scoped `signage.play`): what to play, offline-capable. */
signageScreensRouter.get(
  "/:id/schedule",
  requirePermission("signage.play"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ data: await signage.schedule(authedCtx(req), params.id) });
  },
);

const screenPlaysSchemas = { params: idParamSchema, body: recordDisplayPlaysBodySchema };
signageScreensRouter.post(
  "/:id/plays",
  requirePermission("signage.play"),
  validate(screenPlaysSchemas),
  async (req, res) => {
    const { params, body } = input(req, screenPlaysSchemas);
    res.json({ data: await signage.recordPlays(authedCtx(req), params.id, body) });
  },
);
