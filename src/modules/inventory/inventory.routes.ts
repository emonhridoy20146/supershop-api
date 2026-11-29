import {
  branchQuerySchema,
  createLocationBodySchema,
  createRelocationBodySchema,
  idParamSchema,
  locationListQuerySchema,
  openingStockBodySchema,
  reasonBodySchema,
  stockCardQuerySchema,
  stockListQuerySchema,
  updateLocationBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requireBranch, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import * as locationsService from "./locations.service";
import * as stockService from "./stock.service";

/** /api/v1/locations — places inside a branch (INV-02). */
export const locationsRouter: Router = Router();

const locationListSchemas = { query: locationListQuerySchema };
locationsRouter.get(
  "/",
  requireAuth(),
  requirePermission("stock.view"),
  validate(locationListSchemas),
  async (req, res) => {
    const { query } = input(req, locationListSchemas);
    res.json({ data: await locationsService.list(authedCtx(req), query) });
  },
);

const createLocationSchemas = { body: createLocationBodySchema };
locationsRouter.post(
  "/",
  requireAuth(),
  requirePermission("location.manage"),
  requireBranch(),
  validate(createLocationSchemas),
  async (req, res) => {
    const { body } = input(req, createLocationSchemas);
    const { location, created } = await locationsService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: location });
  },
);

const idSchemas = { params: idParamSchema };
locationsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("stock.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await locationsService.get(authedCtx(req), params.id) });
  },
);

const updateLocationSchemas = { params: idParamSchema, body: updateLocationBodySchema };
locationsRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("location.manage"),
  validate(updateLocationSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateLocationSchemas);
    res.json({ data: await locationsService.update(authedCtx(req), params.id, body) });
  },
);

const deactivateSchemas = { params: idParamSchema, body: reasonBodySchema };
locationsRouter.post(
  "/:id/deactivate",
  requireAuth(),
  requirePermission("location.manage"),
  validate(deactivateSchemas),
  async (req, res) => {
    const { params, body } = input(req, deactivateSchemas);
    res.json({
      data: await locationsService.setActive(authedCtx(req), params.id, false, body.reason),
    });
  },
);

locationsRouter.post(
  "/:id/activate",
  requireAuth(),
  requirePermission("location.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await locationsService.setActive(authedCtx(req), params.id, true, null) });
  },
);

/** /api/v1/stock — levels, stock card, opening stock, integrity (INV-01, 02, 03, 10). */
export const stockRouter: Router = Router();

const stockListSchemas = { query: stockListQuerySchema };
stockRouter.get(
  "/",
  requireAuth(),
  requirePermission("stock.view"),
  optionalBranch(),
  validate(stockListSchemas),
  async (req, res) => {
    const { query } = input(req, stockListSchemas);
    const result = await stockService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const variantStockSchemas = { params: idParamSchema, query: branchQuerySchema };
stockRouter.get(
  "/variants/:id",
  requireAuth(),
  requirePermission("stock.view"),
  optionalBranch(),
  validate(variantStockSchemas),
  async (req, res) => {
    const { params, query } = input(req, variantStockSchemas);
    res.json({
      data: await stockService.variantStock(authedCtx(req), params.id, query.branchId),
    });
  },
);

const cardSchemas = { params: idParamSchema, query: stockCardQuerySchema };
stockRouter.get(
  "/variants/:id/card",
  requireAuth(),
  requirePermission("stock.view"),
  optionalBranch(),
  validate(cardSchemas),
  async (req, res) => {
    const { params, query } = input(req, cardSchemas);
    const { card, total } = await stockService.stockCard(authedCtx(req), params.id, query);
    res.json({ data: card, meta: listMeta(query, total) });
  },
);

const openingSchemas = { body: openingStockBodySchema };
stockRouter.post(
  "/opening",
  requireAuth(),
  requirePermission("stock.import"),
  requireBranch(),
  validate(openingSchemas),
  async (req, res) => {
    const { body } = input(req, openingSchemas);
    const { opening, created } = await stockService.postOpeningStock(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: opening });
  },
);

stockRouter.post(
  "/integrity-check",
  requireAuth(),
  requirePermission("stock.verify"),
  async (req, res) => {
    res.json({ data: await stockService.verifyAndRecord(authedCtx(req)) });
  },
);

/** /api/v1/stock-relocations — moves between locations of a branch (INV-02). */
export const stockRelocationsRouter: Router = Router();

const relocationSchemas = { body: createRelocationBodySchema };
stockRelocationsRouter.post(
  "/",
  requireAuth(),
  requirePermission("stock.move"),
  requireBranch(),
  validate(relocationSchemas),
  async (req, res) => {
    const { body } = input(req, relocationSchemas);
    const { relocation, created } = await stockService.relocate(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: relocation });
  },
);

stockRelocationsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("stock.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await stockService.getRelocation(authedCtx(req), params.id) });
  },
);
