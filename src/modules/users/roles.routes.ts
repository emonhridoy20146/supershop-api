import {
  createRoleBodySchema,
  idParamSchema,
  roleListQuerySchema,
  setRoleDiscountLimitsBodySchema,
  setRolePermissionsBodySchema,
  updateRoleBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as rolesService from "./roles.service";

/** /api/v1/roles — roles and the permission matrix (AUTH-07). */
export const rolesRouter: Router = Router();

const listSchemas = { query: roleListQuerySchema };
rolesRouter.get(
  "/",
  requireAuth(),
  requirePermission("role.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await rolesService.list(query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createSchemas = { body: createRoleBodySchema };
rolesRouter.post(
  "/",
  requireAuth(),
  requirePermission("role.manage"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { role, created } = await rolesService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: role });
  },
);

const idSchemas = { params: idParamSchema };
rolesRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("role.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await rolesService.get(params.id) });
  },
);

const updateSchemas = { params: idParamSchema, body: updateRoleBodySchema };
rolesRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("role.manage"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await rolesService.update(authedCtx(req), params.id, body) });
  },
);

const permissionSchemas = { params: idParamSchema, body: setRolePermissionsBodySchema };
rolesRouter.put(
  "/:id/permissions",
  requireAuth(),
  requirePermission("role.manage"),
  validate(permissionSchemas),
  async (req, res) => {
    const { params, body } = input(req, permissionSchemas);
    res.json({ data: await rolesService.setPermissions(authedCtx(req), params.id, body) });
  },
);

// D-159 (Q-PR4, Q-P3a): the role's manual-discount limits; owners only (checked in the service).
const limitSchemas = { params: idParamSchema, body: setRoleDiscountLimitsBodySchema };
rolesRouter.put(
  "/:id/discount-limits",
  requireAuth(),
  requirePermission("role.manage"),
  validate(limitSchemas),
  async (req, res) => {
    const { params, body } = input(req, limitSchemas);
    res.json({ data: await rolesService.setDiscountLimits(authedCtx(req), params.id, body) });
  },
);

rolesRouter.post(
  "/:id/reset",
  requireAuth(),
  requirePermission("role.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await rolesService.resetToDefault(authedCtx(req), params.id) });
  },
);

rolesRouter.post(
  "/:id/archive",
  requireAuth(),
  requirePermission("role.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await rolesService.archive(authedCtx(req), params.id) });
  },
);

rolesRouter.post(
  "/:id/restore",
  requireAuth(),
  requirePermission("role.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await rolesService.restore(authedCtx(req), params.id) });
  },
);
