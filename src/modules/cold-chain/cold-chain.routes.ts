import {
  acknowledgeDeviationBodySchema,
  coldChainDashboardQuerySchema,
  coldDeviationListQuerySchema,
  coldUnitListQuerySchema,
  createColdUnitBodySchema,
  dispatchCheckListQuerySchema,
  idParamSchema,
  logSheetQuerySchema,
  logTemperatureBodySchema,
  recordDispatchCheckBodySchema,
  resolveDeviationBodySchema,
  sensorReadingsBodySchema,
  temperatureLogQuerySchema,
  updateColdUnitBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAnyPermission, requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as coldChain from "./cold-chain.service";

const idSchemas = { params: idParamSchema };
const view = requirePermission("cold_chain.view");
const log = requirePermission("cold_chain.log");
const manage = requirePermission("cold_chain.manage");

/** /api/v1/cold-chain — cold units, temperature logs, deviations and dispatch checks (CLD-01…03). */
export const coldChainRouter: Router = Router();
coldChainRouter.use(requireAuth());

const dashboardSchemas = { query: coldChainDashboardQuerySchema };
coldChainRouter.get("/dashboard", view, validate(dashboardSchemas), async (req, res) => {
  const { query } = input(req, dashboardSchemas);
  res.json({ data: await coldChain.dashboard(authedCtx(req), query) });
});

// Units (CLD-01)
const unitListSchemas = { query: coldUnitListQuerySchema };
coldChainRouter.get("/units", view, validate(unitListSchemas), async (req, res) => {
  const { query } = input(req, unitListSchemas);
  const { rows, total } = await coldChain.listUnits(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const createUnitSchemas = { body: createColdUnitBodySchema };
coldChainRouter.post("/units", manage, validate(createUnitSchemas), async (req, res) => {
  const { body } = input(req, createUnitSchemas);
  const { unit, created } = await coldChain.registerUnit(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: unit });
});

coldChainRouter.get("/units/:id", view, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await coldChain.getUnit(authedCtx(req), params.id) });
});

const updateUnitSchemas = { params: idParamSchema, body: updateColdUnitBodySchema };
coldChainRouter.patch("/units/:id", manage, validate(updateUnitSchemas), async (req, res) => {
  const { params, body } = input(req, updateUnitSchemas);
  res.json({ data: await coldChain.updateUnit(authedCtx(req), params.id, body) });
});

const sheetSchemas = { params: idParamSchema, query: logSheetQuerySchema };
coldChainRouter.get("/units/:id/log-sheet", view, validate(sheetSchemas), async (req, res) => {
  const { params, query } = input(req, sheetSchemas);
  res.json({ data: await coldChain.logSheet(authedCtx(req), params.id, query.date) });
});

// Readings (CLD-01)
const logListSchemas = { query: temperatureLogQuerySchema };
coldChainRouter.get("/readings", view, validate(logListSchemas), async (req, res) => {
  const { query } = input(req, logListSchemas);
  const { rows, total } = await coldChain.listLogs(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const logSchemas = { body: logTemperatureBodySchema };
coldChainRouter.post("/readings", log, validate(logSchemas), async (req, res) => {
  const { body } = input(req, logSchemas);
  const { log: reading, created } = await coldChain.logTemperature(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: reading });
});

const sensorSchemas = { body: sensorReadingsBodySchema };
coldChainRouter.post("/readings/sensor", log, validate(sensorSchemas), async (req, res) => {
  const { body } = input(req, sensorSchemas);
  res.json({ data: await coldChain.ingestSensorReadings(authedCtx(req), body) });
});

// Deviations (CLD-02)
const deviationListSchemas = { query: coldDeviationListQuerySchema };
coldChainRouter.get("/deviations", view, validate(deviationListSchemas), async (req, res) => {
  const { query } = input(req, deviationListSchemas);
  const { rows, total } = await coldChain.listDeviations(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

coldChainRouter.get("/deviations/:id", view, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await coldChain.getDeviation(authedCtx(req), params.id) });
});

const ackSchemas = { params: idParamSchema, body: acknowledgeDeviationBodySchema };
coldChainRouter.post(
  "/deviations/:id/acknowledge",
  requireAnyPermission("cold_chain.log", "cold_chain.manage"),
  validate(ackSchemas),
  async (req, res) => {
    const { params, body } = input(req, ackSchemas);
    res.json({ data: await coldChain.acknowledgeDeviation(authedCtx(req), params.id, body) });
  },
);

const resolveSchemas = { params: idParamSchema, body: resolveDeviationBodySchema };
coldChainRouter.post(
  "/deviations/:id/resolve",
  manage,
  validate(resolveSchemas),
  async (req, res) => {
    const { params, body } = input(req, resolveSchemas);
    res.json({ data: await coldChain.resolveDeviation(authedCtx(req), params.id, body) });
  },
);

// Dispatch checks (CLD-03): whoever sends delivery orders out records them.
const dispatchers = requireAnyPermission("cold_chain.log", "order.assign", "order.deliver");

const checkListSchemas = { query: dispatchCheckListQuerySchema };
coldChainRouter.get("/dispatch-checks", view, validate(checkListSchemas), async (req, res) => {
  const { query } = input(req, checkListSchemas);
  const { rows, total } = await coldChain.listChecks(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const checkSchemas = { body: recordDispatchCheckBodySchema };
coldChainRouter.post("/dispatch-checks", dispatchers, validate(checkSchemas), async (req, res) => {
  const { body } = input(req, checkSchemas);
  const { check, created } = await coldChain.recordDispatchCheck(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: check });
});

coldChainRouter.get(
  "/orders/:id",
  requireAnyPermission("cold_chain.view", "order.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await coldChain.orderColdCheck(authedCtx(req), params.id) });
  },
);
