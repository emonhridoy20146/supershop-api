import {
  benchmarkQuerySchema,
  createFarmCollectionBodySchema,
  createFarmPayoutBodySchema,
  createFarmerBodySchema,
  farmCollectionListQuerySchema,
  farmerListQuerySchema,
  farmPayoutListQuerySchema,
  idParamSchema,
  setBenchmarksBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAnyPermission, requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as farm from "./farm.service";

const idSchemas = { params: idParamSchema };

/** /api/v1/farmers — farmers onboarded without trade papers (PUR-13). */
export const farmersRouter: Router = Router();
farmersRouter.use(requireAuth());

const farmerListSchemas = { query: farmerListQuerySchema };
farmersRouter.get(
  "/",
  requireAnyPermission("farm.manage", "farm.collect"),
  validate(farmerListSchemas),
  async (req, res) => {
    const { query } = input(req, farmerListSchemas);
    const { rows, total } = await farm.listFarmers(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createFarmerSchemas = { body: createFarmerBodySchema };
farmersRouter.post(
  "/",
  requirePermission("farm.manage"),
  validate(createFarmerSchemas),
  async (req, res) => {
    const { body } = input(req, createFarmerSchemas);
    const { farmer, created } = await farm.createFarmer(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: farmer });
  },
);

farmersRouter.get(
  "/:id",
  requireAnyPermission("farm.manage", "farm.collect"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await farm.getFarmer(authedCtx(req), params.id) });
  },
);

/** /api/v1/farm-benchmarks — the day's benchmark price per product at a centre. */
export const farmBenchmarksRouter: Router = Router();
farmBenchmarksRouter.use(requireAuth());

const benchmarkSchemas = { query: benchmarkQuerySchema };
farmBenchmarksRouter.get(
  "/",
  requireAnyPermission("farm.manage", "farm.collect"),
  validate(benchmarkSchemas),
  async (req, res) => {
    const { query } = input(req, benchmarkSchemas);
    res.json({ data: await farm.benchmarks(authedCtx(req), query) });
  },
);

const setBenchmarkSchemas = { body: setBenchmarksBodySchema };
farmBenchmarksRouter.put(
  "/",
  requirePermission("farm.manage"),
  validate(setBenchmarkSchemas),
  async (req, res) => {
    const { body } = input(req, setBenchmarkSchemas);
    res.json({ data: await farm.setBenchmarks(authedCtx(req), body) });
  },
);

/** /api/v1/farm-collections — graded produce received at a centre. */
export const farmCollectionsRouter: Router = Router();
farmCollectionsRouter.use(requireAuth());

const collectionListSchemas = { query: farmCollectionListQuerySchema };
farmCollectionsRouter.get(
  "/",
  requireAnyPermission("farm.collect", "farm.payout"),
  validate(collectionListSchemas),
  async (req, res) => {
    const { query } = input(req, collectionListSchemas);
    const { rows, total } = await farm.listCollections(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createCollectionSchemas = { body: createFarmCollectionBodySchema };
farmCollectionsRouter.post(
  "/",
  requirePermission("farm.collect"),
  validate(createCollectionSchemas),
  async (req, res) => {
    const { body } = input(req, createCollectionSchemas);
    const { collection, created } = await farm.createCollection(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: collection });
  },
);

farmCollectionsRouter.get(
  "/:id",
  requireAnyPermission("farm.collect", "farm.payout"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await farm.getCollection(authedCtx(req), params.id) });
  },
);

/** /api/v1/farm-payouts — paying farmers to their mobile wallets. */
export const farmPayoutsRouter: Router = Router();
farmPayoutsRouter.use(requireAuth());

const payoutListSchemas = { query: farmPayoutListQuerySchema };
farmPayoutsRouter.get(
  "/",
  requirePermission("farm.payout"),
  validate(payoutListSchemas),
  async (req, res) => {
    const { query } = input(req, payoutListSchemas);
    const { rows, total } = await farm.listPayouts(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const createPayoutSchemas = { body: createFarmPayoutBodySchema };
farmPayoutsRouter.post(
  "/",
  requirePermission("farm.payout"),
  validate(createPayoutSchemas),
  async (req, res) => {
    const { body } = input(req, createPayoutSchemas);
    const { payout, created } = await farm.createPayout(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: payout });
  },
);

farmPayoutsRouter.get(
  "/:id",
  requirePermission("farm.payout"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await farm.getPayout(authedCtx(req), params.id) });
  },
);
