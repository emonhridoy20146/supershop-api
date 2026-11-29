import {
  cashMovementBodySchema,
  closeShiftBodySchema,
  idParamSchema,
  openShiftBodySchema,
  shiftListQuerySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import {
  requireAnyPermission,
  requireAuth,
  requireBranch,
  requirePermission,
} from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import * as shiftsService from "./shifts.service";

/**
 * /api/v1/shifts — cashier shifts: open with a float, cash in/out and drops, X report, blind
 * close with the Z report (POS-11, POS-12). Cashiers see their own shifts; `shift.view` sees the
 * branch's.
 */
export const shiftsRouter: Router = Router();

const idSchemas = { params: idParamSchema };

const listSchemas = { query: shiftListQuerySchema };
shiftsRouter.get(
  "/",
  requireAuth(),
  requireAnyPermission("shift.operate", "shift.view"),
  optionalBranch(),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await shiftsService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

shiftsRouter.get(
  "/current",
  requireAuth(),
  requirePermission("shift.operate"),
  async (req, res) => {
    res.json({ data: await shiftsService.current(authedCtx(req)) });
  },
);

const openSchemas = { body: openShiftBodySchema };
shiftsRouter.post(
  "/",
  requireAuth(),
  requirePermission("shift.operate"),
  requireBranch(),
  validate(openSchemas),
  async (req, res) => {
    const { body } = input(req, openSchemas);
    const { shift, created } = await shiftsService.open(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: shift });
  },
);

shiftsRouter.get(
  "/:id",
  requireAuth(),
  requireAnyPermission("shift.operate", "shift.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await shiftsService.get(authedCtx(req), params.id) });
  },
);

shiftsRouter.get(
  "/:id/cash-movements",
  requireAuth(),
  requireAnyPermission("shift.operate", "shift.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await shiftsService.movements(authedCtx(req), params.id) });
  },
);

const moveSchemas = { params: idParamSchema, body: cashMovementBodySchema };
shiftsRouter.post(
  "/:id/cash-movements",
  requireAuth(),
  requirePermission("shift.operate"),
  validate(moveSchemas),
  async (req, res) => {
    const { params, body } = input(req, moveSchemas);
    res.status(201).json({ data: await shiftsService.moveCash(authedCtx(req), params.id, body) });
  },
);

shiftsRouter.get(
  "/:id/x-report",
  requireAuth(),
  requirePermission("shift.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await shiftsService.xReport(authedCtx(req), params.id) });
  },
);

const closeSchemas = { params: idParamSchema, body: closeShiftBodySchema };
shiftsRouter.post(
  "/:id/close",
  requireAuth(),
  requireAnyPermission("shift.operate", "shift.manage"),
  validate(closeSchemas),
  async (req, res) => {
    const { params, body } = input(req, closeSchemas);
    res.json({ data: await shiftsService.close(authedCtx(req), params.id, body) });
  },
);

shiftsRouter.get(
  "/:id/z-report",
  requireAuth(),
  requireAnyPermission("shift.operate", "shift.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await shiftsService.zReport(authedCtx(req), params.id) });
  },
);
