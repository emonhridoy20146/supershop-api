import {
  cancelRiderTripBodySchema,
  createRiderTripBodySchema,
  handoverRiderTripBodySchema,
  idParamSchema,
  riderTripListQuerySchema,
  riderTripSuggestionQuerySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as trips from "./trips.service";

/**
 * /api/v1/rider-trips — batched rider trips (ONL-28, D-209): plan a trip of several delivery
 * orders in an optimised stop order, re-optimise it, hand it over with every bag scanned, or
 * cancel it; suggested trips by zone and slot; the rider's own live trips.
 */
export const riderTripsRouter: Router = Router();
riderTripsRouter.use(requireAuth());

const listSchemas = { query: riderTripListQuerySchema };
riderTripsRouter.get(
  "/",
  requirePermission("order.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total } = await trips.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

riderTripsRouter.get("/mine", requirePermission("order.deliver"), async (req, res) => {
  res.json({ data: await trips.mine(authedCtx(req)) });
});

const suggestionSchemas = { query: riderTripSuggestionQuerySchema };
riderTripsRouter.get(
  "/suggestions",
  requirePermission("order.assign"),
  validate(suggestionSchemas),
  async (req, res) => {
    const { query } = input(req, suggestionSchemas);
    res.json({ data: await trips.suggestions(authedCtx(req), query.branchId) });
  },
);

const createSchemas = { body: createRiderTripBodySchema };
riderTripsRouter.post(
  "/",
  requirePermission("order.assign"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { trip, created } = await trips.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: trip });
  },
);

const idSchemas = { params: idParamSchema };
riderTripsRouter.get(
  "/:id",
  requirePermission("order.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await trips.get(authedCtx(req), params.id) });
  },
);

riderTripsRouter.post(
  "/:id/optimise",
  requirePermission("order.assign"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await trips.optimise(authedCtx(req), params.id) });
  },
);

const handoverSchemas = { params: idParamSchema, body: handoverRiderTripBodySchema };
riderTripsRouter.post(
  "/:id/handover",
  requirePermission("order.assign"),
  validate(handoverSchemas),
  async (req, res) => {
    const { params, body } = input(req, handoverSchemas);
    res.json({ data: await trips.handover(authedCtx(req), params.id, body.scanned) });
  },
);

const cancelSchemas = { params: idParamSchema, body: cancelRiderTripBodySchema };
riderTripsRouter.post(
  "/:id/cancel",
  requirePermission("order.assign"),
  validate(cancelSchemas),
  async (req, res) => {
    const { params, body } = input(req, cancelSchemas);
    res.json({ data: await trips.cancel(authedCtx(req), params.id, body.reason) });
  },
);
