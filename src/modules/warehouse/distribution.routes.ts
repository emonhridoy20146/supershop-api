import {
  approveReplenishmentBodySchema,
  branchQuerySchema,
  assignPickListBodySchema,
  createPickListsBodySchema,
  createReplenishmentBodySchema,
  createShipmentBodySchema,
  createVehicleBodySchema,
  crossDockBodySchema,
  dispatchShipmentBodySchema,
  generateReplenishmentBodySchema,
  idParamSchema,
  pickLineBodySchema,
  pickListListQuerySchema,
  reasonBodySchema,
  receiveShipmentBodySchema,
  replenishmentListQuerySchema,
  shipmentListQuerySchema,
  updateReplenishmentBodySchema,
  updateVehicleBodySchema,
  vehicleListQuerySchema,
} from "@supershop/shared";
import { Router } from "express";
import { z } from "zod";
import { forbidden } from "../../lib/errors";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAnyPermission, requireAuth, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import * as picking from "./picking.service";
import * as replenishment from "./replenishment.service";
import { resolveBranchId } from "../inventory/scope";
import * as shipments from "./shipments.service";
import * as staff from "./staff.service";

const idSchemas = { params: idParamSchema };
const reasonSchemas = { params: idParamSchema, body: reasonBodySchema };

/** /api/v1/replenishments — branch replenishment from the warehouse (WMS-04). */
export const replenishmentsRouter: Router = Router();

const replenishmentListSchemas = { query: replenishmentListQuerySchema };
replenishmentsRouter.get(
  "/",
  requireAuth(),
  requireAnyPermission("replenishment.request", "replenishment.approve"),
  optionalBranch(),
  validate(replenishmentListSchemas),
  async (req, res) => {
    const { query } = input(req, replenishmentListSchemas);
    const result = await replenishment.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createReplenishmentSchemas = { body: createReplenishmentBodySchema };
replenishmentsRouter.post(
  "/",
  requireAuth(),
  requirePermission("replenishment.request"),
  optionalBranch(),
  validate(createReplenishmentSchemas),
  async (req, res) => {
    const { body } = input(req, createReplenishmentSchemas);
    const { request, created } = await replenishment.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: request });
  },
);

const generateSchemas = { body: generateReplenishmentBodySchema };
replenishmentsRouter.post(
  "/generate",
  requireAuth(),
  requirePermission("replenishment.request"),
  optionalBranch(),
  validate(generateSchemas),
  async (req, res) => {
    const { body } = input(req, generateSchemas);
    const { request, created } = await replenishment.generate(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: request });
  },
);

replenishmentsRouter.get(
  "/:id",
  requireAuth(),
  requireAnyPermission("replenishment.request", "replenishment.approve"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await replenishment.get(authedCtx(req), params.id) });
  },
);

const updateReplenishmentSchemas = { params: idParamSchema, body: updateReplenishmentBodySchema };
replenishmentsRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("replenishment.request"),
  validate(updateReplenishmentSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateReplenishmentSchemas);
    res.json({ data: await replenishment.update(authedCtx(req), params.id, body) });
  },
);

replenishmentsRouter.post(
  "/:id/submit",
  requireAuth(),
  requirePermission("replenishment.request"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await replenishment.submit(authedCtx(req), params.id) });
  },
);

const approveSchemas = { params: idParamSchema, body: approveReplenishmentBodySchema };
replenishmentsRouter.post(
  "/:id/approve",
  requireAuth(),
  requirePermission("replenishment.approve"),
  validate(approveSchemas),
  async (req, res) => {
    const { params, body } = input(req, approveSchemas);
    res.json({ data: await replenishment.approve(authedCtx(req), params.id, body) });
  },
);

replenishmentsRouter.post(
  "/:id/reject",
  requireAuth(),
  requirePermission("replenishment.approve"),
  validate(reasonSchemas),
  async (req, res) => {
    const { params, body } = input(req, reasonSchemas);
    res.json({ data: await replenishment.reject(authedCtx(req), params.id, body.reason) });
  },
);

replenishmentsRouter.post(
  "/:id/cancel",
  requireAuth(),
  requirePermission("replenishment.request"),
  validate(reasonSchemas),
  async (req, res) => {
    const { params, body } = input(req, reasonSchemas);
    res.json({ data: await replenishment.cancel(authedCtx(req), params.id, body.reason) });
  },
);

/** /api/v1/pick-lists — pick lists and waves with handheld scan-confirm (WMS-05). */
export const pickListsRouter: Router = Router();

const pickListSchemas = { query: pickListListQuerySchema };
pickListsRouter.get(
  "/",
  requireAuth(),
  requirePermission("warehouse.view"),
  validate(pickListSchemas),
  async (req, res) => {
    const { query } = input(req, pickListSchemas);
    const result = await picking.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createPickSchemas = { body: createPickListsBodySchema };
pickListsRouter.post(
  "/",
  requireAuth(),
  requirePermission("pick.perform"),
  validate(createPickSchemas),
  async (req, res) => {
    const { body } = input(req, createPickSchemas);
    const context = authedCtx(req);
    // A wave (two or more transfers) is planned by `wave.manage`.
    if (body.transferIds.length > 1 && !context.actor.permissions.has("wave.manage")) {
      throw forbidden("Planning a wave needs the wave permission", { missing: ["wave.manage"] });
    }
    res.status(201).json({ data: await picking.create(context, body) });
  },
);

const staffSchemas = { query: branchQuerySchema };
pickListsRouter.get(
  "/pickers",
  requireAuth(),
  requireAnyPermission("wave.manage", "pick.perform"),
  optionalBranch(),
  validate(staffSchemas),
  async (req, res) => {
    const { query } = input(req, staffSchemas);
    const context = authedCtx(req);
    res.json({ data: await staff.pickers(context, resolveBranchId(context, query.branchId)) });
  },
);

pickListsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("warehouse.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await picking.get(authedCtx(req), params.id) });
  },
);

const assignSchemas = { params: idParamSchema, body: assignPickListBodySchema };
pickListsRouter.post(
  "/:id/assign",
  requireAuth(),
  requirePermission("wave.manage"),
  validate(assignSchemas),
  async (req, res) => {
    const { params, body } = input(req, assignSchemas);
    res.json({ data: await picking.assign(authedCtx(req), params.id, body) });
  },
);

const pickLineSchemas = {
  params: z.strictObject({ id: idParamSchema.shape.id, itemId: idParamSchema.shape.id }),
  body: pickLineBodySchema,
};
pickListsRouter.post(
  "/:id/lines/:itemId/pick",
  requireAuth(),
  requirePermission("pick.perform"),
  validate(pickLineSchemas),
  async (req, res) => {
    const { params, body } = input(req, pickLineSchemas);
    res.json({ data: await picking.pickLine(authedCtx(req), params.id, params.itemId, body) });
  },
);

for (const [path, action] of [
  ["complete", picking.complete],
  ["pack", picking.pack],
] as const) {
  pickListsRouter.post(
    `/:id/${path}`,
    requireAuth(),
    requirePermission("pick.perform"),
    validate(idSchemas),
    async (req, res) => {
      const { params } = input(req, idSchemas);
      res.json({ data: await action(authedCtx(req), params.id) });
    },
  );
}

pickListsRouter.post(
  "/:id/cancel",
  requireAuth(),
  requirePermission("wave.manage"),
  validate(reasonSchemas),
  async (req, res) => {
    const { params, body } = input(req, reasonSchemas);
    res.json({ data: await picking.cancel(authedCtx(req), params.id, body.reason) });
  },
);

/** /api/v1/vehicles — vehicles for dispatch (WMS-06). */
export const vehiclesRouter: Router = Router();

const vehicleListSchemas = { query: vehicleListQuerySchema };
vehiclesRouter.get(
  "/",
  requireAuth(),
  requireAnyPermission("vehicle.manage", "shipment.dispatch"),
  validate(vehicleListSchemas),
  async (req, res) => {
    const { query } = input(req, vehicleListSchemas);
    const result = await shipments.listVehicles(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createVehicleSchemas = { body: createVehicleBodySchema };
vehiclesRouter.post(
  "/",
  requireAuth(),
  requirePermission("vehicle.manage"),
  validate(createVehicleSchemas),
  async (req, res) => {
    const { body } = input(req, createVehicleSchemas);
    const { vehicle, created } = await shipments.createVehicle(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: vehicle });
  },
);

const updateVehicleSchemas = { params: idParamSchema, body: updateVehicleBodySchema };
vehiclesRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("vehicle.manage"),
  validate(updateVehicleSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateVehicleSchemas);
    res.json({ data: await shipments.updateVehicle(authedCtx(req), params.id, body) });
  },
);

/** /api/v1/shipments — packing, dispatch, gate pass, receiving, cross-dock (WMS-06…08). */
export const shipmentsRouter: Router = Router();

const shipmentListSchemas = { query: shipmentListQuerySchema };
shipmentsRouter.get(
  "/",
  requireAuth(),
  requireAnyPermission("shipment.dispatch", "shipment.receive"),
  optionalBranch(),
  validate(shipmentListSchemas),
  async (req, res) => {
    const { query } = input(req, shipmentListSchemas);
    const result = await shipments.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createShipmentSchemas = { body: createShipmentBodySchema };
shipmentsRouter.post(
  "/",
  requireAuth(),
  requirePermission("shipment.dispatch"),
  validate(createShipmentSchemas),
  async (req, res) => {
    const { body } = input(req, createShipmentSchemas);
    const { shipment, created } = await shipments.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: shipment });
  },
);

const crossDockSchemas = { body: crossDockBodySchema };
shipmentsRouter.post(
  "/cross-dock",
  requireAuth(),
  requirePermission("shipment.dispatch", "transfer.create"),
  validate(crossDockSchemas),
  async (req, res) => {
    const { body } = input(req, crossDockSchemas);
    res.status(201).json({ data: await shipments.crossDock(authedCtx(req), body) });
  },
);

shipmentsRouter.get(
  "/drivers",
  requireAuth(),
  requirePermission("shipment.dispatch"),
  optionalBranch(),
  validate(staffSchemas),
  async (req, res) => {
    const { query } = input(req, staffSchemas);
    const context = authedCtx(req);
    res.json({ data: await staff.drivers(context, resolveBranchId(context, query.branchId)) });
  },
);

shipmentsRouter.get(
  "/:id",
  requireAuth(),
  requireAnyPermission("shipment.dispatch", "shipment.receive"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await shipments.get(authedCtx(req), params.id) });
  },
);

shipmentsRouter.get(
  "/:id/gate-pass",
  requireAuth(),
  requireAnyPermission("shipment.dispatch", "shipment.receive"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await shipments.gatePass(authedCtx(req), params.id) });
  },
);

const dispatchSchemas = { params: idParamSchema, body: dispatchShipmentBodySchema };
shipmentsRouter.post(
  "/:id/dispatch",
  requireAuth(),
  requirePermission("shipment.dispatch", "transfer.dispatch"),
  validate(dispatchSchemas),
  async (req, res) => {
    const { params, body } = input(req, dispatchSchemas);
    res.json({ data: await shipments.dispatch(authedCtx(req), params.id, body) });
  },
);

const receiveSchemas = { params: idParamSchema, body: receiveShipmentBodySchema };
shipmentsRouter.post(
  "/:id/receive",
  requireAuth(),
  requirePermission("shipment.receive", "transfer.receive"),
  validate(receiveSchemas),
  async (req, res) => {
    const { params, body } = input(req, receiveSchemas);
    res.json({ data: await shipments.receive(authedCtx(req), params.id, body) });
  },
);

shipmentsRouter.post(
  "/:id/cancel",
  requireAuth(),
  requirePermission("shipment.dispatch"),
  validate(reasonSchemas),
  async (req, res) => {
    const { params, body } = input(req, reasonSchemas);
    await shipments.cancel(authedCtx(req), params.id, body.reason);
    res.status(204).end();
  },
);
