import {
  deactivateTerminalBodySchema,
  createTerminalBodySchema,
  idParamSchema,
  terminalListQuerySchema,
  updateTerminalBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as terminalsService from "./terminals.service";

/** /api/v1/terminals — counters per branch (ORG-03). */
export const terminalsRouter: Router = Router();

const listSchemas = { query: terminalListQuerySchema };
terminalsRouter.get(
  "/",
  requireAuth(),
  requirePermission("terminal.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await terminalsService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createSchemas = { body: createTerminalBodySchema };
terminalsRouter.post(
  "/",
  requireAuth(),
  requirePermission("terminal.manage"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { terminal, created } = await terminalsService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: terminal });
  },
);

const idSchemas = { params: idParamSchema };
terminalsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("terminal.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await terminalsService.get(authedCtx(req), params.id) });
  },
);

const updateSchemas = { params: idParamSchema, body: updateTerminalBodySchema };
terminalsRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("terminal.manage"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await terminalsService.update(authedCtx(req), params.id, body) });
  },
);

const deactivateSchemas = { params: idParamSchema, body: deactivateTerminalBodySchema };
terminalsRouter.post(
  "/:id/deactivate",
  requireAuth(),
  requirePermission("terminal.manage"),
  validate(deactivateSchemas),
  async (req, res) => {
    const { params, body } = input(req, deactivateSchemas);
    res.json({
      data: await terminalsService.setActive(authedCtx(req), params.id, false, body.reason, {
        force: body.force,
      }),
    });
  },
);

terminalsRouter.post(
  "/:id/activate",
  requireAuth(),
  requirePermission("terminal.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await terminalsService.setActive(authedCtx(req), params.id, true, null) });
  },
);
