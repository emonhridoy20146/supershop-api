import {
  createOrderScheduleBodySchema,
  idParamSchema,
  orderScheduleListQuerySchema,
  reasonBodySchema,
  updateOrderScheduleBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { z } from "zod";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { storefrontLimiter } from "../../middleware/rate-limit";
import { input, validate } from "../../middleware/validate";
import * as schedules from "./order-schedules.service";

const SCHEDULE_ACTIONS = ["pause", "resume", "cancel", "skip", "unskip"] as const;
const actionParamSchema = z.strictObject({
  id: idParamSchema.shape.id,
  action: z.enum(SCHEDULE_ACTIONS),
});

/**
 * /api/v1/store/schedules — the customer's scheduled and recurring orders (ONL-17, D-172).
 * A customer session with `store.order`; another customer's schedule is "not found".
 */
export const storeSchedulesRouter: Router = Router();
storeSchedulesRouter.use(storefrontLimiter, requireAuth(), requirePermission("store.order"));

storeSchedulesRouter.get("/", async (req, res) => {
  res.json({ data: await schedules.mySchedules(authedCtx(req)) });
});

const createSchemas = { body: createOrderScheduleBodySchema };
storeSchedulesRouter.post("/", validate(createSchemas), async (req, res) => {
  const { body } = input(req, createSchemas);
  const { schedule, created } = await schedules.create(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: schedule });
});

const idSchemas = { params: idParamSchema };
storeSchedulesRouter.get("/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await schedules.mine(authedCtx(req), params.id) });
});

const updateSchemas = { params: idParamSchema, body: updateOrderScheduleBodySchema };
storeSchedulesRouter.patch("/:id", validate(updateSchemas), async (req, res) => {
  const { params, body } = input(req, updateSchemas);
  res.json({ data: await schedules.update(authedCtx(req), params.id, body) });
});

const actionSchemas = { params: actionParamSchema };
storeSchedulesRouter.post("/:id/:action", validate(actionSchemas), async (req, res) => {
  const { params } = input(req, actionSchemas);
  res.json({ data: await schedules.actOnMine(authedCtx(req), params.id, params.action) });
});

/**
 * /api/v1/order-schedules — staff see the customers' schedules of their branches (`order.view`)
 * and may pause, resume, skip or stop one with a reason (`order.manage`).
 */
export const orderSchedulesRouter: Router = Router();

const listSchemas = { query: orderScheduleListQuerySchema };
orderSchedulesRouter.get(
  "/",
  requireAuth(),
  requirePermission("order.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const { rows, total } = await schedules.list(authedCtx(req), query);
    res.json({ data: rows, meta: listMeta(query, total) });
  },
);

orderSchedulesRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("order.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await schedules.get(authedCtx(req), params.id) });
  },
);

const staffActionSchemas = { params: actionParamSchema, body: reasonBodySchema };
orderSchedulesRouter.post(
  "/:id/:action",
  requireAuth(),
  requirePermission("order.manage"),
  validate(staffActionSchemas),
  async (req, res) => {
    const { params, body } = input(req, staffActionSchemas);
    res.json({
      data: await schedules.actAsStaff(authedCtx(req), params.id, params.action, body.reason),
    });
  },
);
