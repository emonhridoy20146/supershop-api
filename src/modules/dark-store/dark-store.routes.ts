import {
  darkStoreBranchQuerySchema,
  darkStoreSlotListQuerySchema,
  idParamSchema,
  pickPathQuerySchema,
  setDarkStoreSlotsBodySchema,
  setOrderBayBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as darkStore from "./dark-store.service";

/**
 * /api/v1/dark-store — dark-store mode (ONL-27, D-209): the SLA board, product slots and the
 * slotting suggestion, the pick path of one or several orders, and the handover bay.
 */
export const darkStoreRouter: Router = Router();
darkStoreRouter.use(requireAuth());

const branchSchemas = { query: darkStoreBranchQuerySchema };
darkStoreRouter.get(
  "/board",
  requirePermission("order.view"),
  validate(branchSchemas),
  async (req, res) => {
    const { query } = input(req, branchSchemas);
    res.json({ data: await darkStore.board(authedCtx(req), query.branchId) });
  },
);

const slotListSchemas = { query: darkStoreSlotListQuerySchema };
darkStoreRouter.get(
  "/slots",
  requirePermission("warehouse.view"),
  validate(slotListSchemas),
  async (req, res) => {
    const { query } = input(req, slotListSchemas);
    const { rows, total } = await darkStore.listSlots(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

const setSlotSchemas = { body: setDarkStoreSlotsBodySchema };
darkStoreRouter.put(
  "/slots",
  requirePermission("bin.manage"),
  validate(setSlotSchemas),
  async (req, res) => {
    const { body } = input(req, setSlotSchemas);
    res.json({ data: await darkStore.setSlots(authedCtx(req), body) });
  },
);

darkStoreRouter.get(
  "/slotting",
  requirePermission("warehouse.view"),
  validate(branchSchemas),
  async (req, res) => {
    const { query } = input(req, branchSchemas);
    res.json({ data: await darkStore.slotting(authedCtx(req), query.branchId) });
  },
);

const pathSchemas = { query: pickPathQuerySchema };
darkStoreRouter.get(
  "/pick-path",
  requirePermission("order.pick"),
  validate(pathSchemas),
  async (req, res) => {
    const { query } = input(req, pathSchemas);
    res.json({ data: await darkStore.pickPath(authedCtx(req), query.orderIds) });
  },
);

const baySchemas = { params: idParamSchema, body: setOrderBayBodySchema };
darkStoreRouter.put(
  "/orders/:id/bay",
  requirePermission("order.pick"),
  validate(baySchemas),
  async (req, res) => {
    const { params, body } = input(req, baySchemas);
    res.json({ data: await darkStore.setBay(authedCtx(req), params.id, body.bay) });
  },
);
