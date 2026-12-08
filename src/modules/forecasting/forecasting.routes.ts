import {
  addStandardForecastEventsBodySchema,
  affinityListQuerySchema,
  confirmForecastEventDatesBodySchema,
  forecastCalendarQuerySchema,
  forecastEventDatesParamsSchema,
  assortmentListQuerySchema,
  forecastDetailQuerySchema,
  forecastEventBodySchema,
  forecastEventListQuerySchema,
  forecastListQuerySchema,
  forecastRunBodySchema,
  idParamSchema,
  promotionForecastLiftBodySchema,
  updateForecastEventBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as assortment from "./assortment.service";
import * as forecasting from "./forecasting.service";

const HTTP_CREATED = 201;
const idSchemas = { params: idParamSchema };

/**
 * /api/v1/forecasting — demand forecast, forecast events, ABC/XYZ assortment classes and basket
 * affinity (BIZ-03…05, 11; D-175); the event calendar and promotion lifts (BIZ-11, 12; D-214). Reading needs `forecast.view`, changing `forecast.manage`;
 * branch lists stay inside the caller's branches.
 */
export const forecastingRouter: Router = Router();
forecastingRouter.use(requireAuth());

const listSchemas = { query: forecastListQuerySchema };
forecastingRouter.get(
  "/forecasts",
  requirePermission("forecast.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total } = await forecasting.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const runSchemas = { body: forecastRunBodySchema };
forecastingRouter.post(
  "/forecasts/run",
  requirePermission("forecast.manage"),
  validate(runSchemas),
  async (req, res) => {
    const { body } = input(req, runSchemas);
    res.json({ data: await forecasting.run(authedCtx(req), body) });
  },
);

const detailSchemas = { params: idParamSchema, query: forecastDetailQuerySchema };
forecastingRouter.get(
  "/forecasts/:id",
  requirePermission("forecast.view"),
  validate(detailSchemas),
  async (req, res) => {
    const { params, query } = input(req, detailSchemas);
    res.json({ data: await forecasting.detail(authedCtx(req), params.id, query) });
  },
);

const eventListSchemas = { query: forecastEventListQuerySchema };
forecastingRouter.get(
  "/events",
  requirePermission("forecast.view"),
  validate(eventListSchemas),
  async (req, res) => {
    const { query } = input(req, eventListSchemas);
    const { rows, total } = await forecasting.listEvents(query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const eventCreateSchemas = { body: forecastEventBodySchema };
forecastingRouter.post(
  "/events",
  requirePermission("forecast.manage"),
  validate(eventCreateSchemas),
  async (req, res) => {
    const { body } = input(req, eventCreateSchemas);
    res.status(HTTP_CREATED).json({ data: await forecasting.createEvent(authedCtx(req), body) });
  },
);

const standardSchemas = { body: addStandardForecastEventsBodySchema };
forecastingRouter.post(
  "/events/standard",
  requirePermission("forecast.manage"),
  validate(standardSchemas),
  async (req, res) => {
    const { body } = input(req, standardSchemas);
    res
      .status(HTTP_CREATED)
      .json({ data: await forecasting.addStandardEvents(authedCtx(req), body) });
  },
);

const calendarSchemas = { query: forecastCalendarQuerySchema };
forecastingRouter.get(
  "/calendar",
  requirePermission("forecast.view"),
  validate(calendarSchemas),
  async (req, res) => {
    const { query } = input(req, calendarSchemas);
    res.json({ data: await forecasting.calendar(authedCtx(req), query) });
  },
);

const datesSchemas = {
  params: forecastEventDatesParamsSchema,
  body: confirmForecastEventDatesBodySchema,
};
forecastingRouter.put(
  "/events/:id/dates/:cycle",
  requirePermission("forecast.manage"),
  validate(datesSchemas),
  async (req, res) => {
    const { params, body } = input(req, datesSchemas);
    res.json({
      data: await forecasting.confirmDates(authedCtx(req), params.id, params.cycle, body),
    });
  },
);

const datesParamSchemas = { params: forecastEventDatesParamsSchema };
forecastingRouter.delete(
  "/events/:id/dates/:cycle",
  requirePermission("forecast.manage"),
  validate(datesParamSchemas),
  async (req, res) => {
    const { params } = input(req, datesParamSchemas);
    res.json({ data: await forecasting.removeDates(authedCtx(req), params.id, params.cycle) });
  },
);

const liftSchemas = { params: idParamSchema, body: promotionForecastLiftBodySchema };
forecastingRouter.put(
  "/promotions/:id/lift",
  requirePermission("forecast.manage"),
  validate(liftSchemas),
  async (req, res) => {
    const { params, body } = input(req, liftSchemas);
    res.json({ data: await forecasting.setPromotionLift(authedCtx(req), params.id, body) });
  },
);

forecastingRouter.get(
  "/events/:id",
  requirePermission("forecast.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await forecasting.getEvent(params.id) });
  },
);

const eventUpdateSchemas = { params: idParamSchema, body: updateForecastEventBodySchema };
forecastingRouter.patch(
  "/events/:id",
  requirePermission("forecast.manage"),
  validate(eventUpdateSchemas),
  async (req, res) => {
    const { params, body } = input(req, eventUpdateSchemas);
    res.json({ data: await forecasting.updateEvent(authedCtx(req), params.id, body) });
  },
);

const assortmentSchemas = { query: assortmentListQuerySchema };
forecastingRouter.get(
  "/assortment",
  requirePermission("forecast.view"),
  validate(assortmentSchemas),
  async (req, res) => {
    const { query } = input(req, assortmentSchemas);
    const { rows, total } = await assortment.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

forecastingRouter.post(
  "/assortment/run",
  requirePermission("forecast.manage"),
  validate(runSchemas),
  async (req, res) => {
    const { body } = input(req, runSchemas);
    res.json({ data: await assortment.classifyFor(authedCtx(req), body.branchId) });
  },
);

const affinitySchemas = { query: affinityListQuerySchema };
forecastingRouter.get(
  "/affinity",
  requirePermission("forecast.view"),
  validate(affinitySchemas),
  async (req, res) => {
    const { query } = input(req, affinitySchemas);
    const { rows, total } = await assortment.affinity(query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);
