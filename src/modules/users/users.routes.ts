import {
  userDirectoryQuerySchema,
  createUserBodySchema,
  deactivateUserBodySchema,
  idParamSchema,
  resetPasswordBodySchema,
  secondFactorResetBodySchema,
  setPinBodySchema,
  setSupervisorCardBodySchema,
  setUserBranchesBodySchema,
  setUserScopesBodySchema,
  setUserRolesBodySchema,
  updateUserBodySchema,
  userListQuerySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAnyPermission, requireAuth, requirePermission } from "../../middleware/auth";
import { directoryLimiter } from "../../middleware/rate-limit";
import { input, validate } from "../../middleware/validate";
import { directory } from "./directory.service";
import * as usersService from "./users.service";

/** /api/v1/users — staff user management (AUTH-08). */
export const usersRouter: Router = Router();

const directorySchemas = { query: userDirectoryQuerySchema };
/** D-167: colleagues by name for the mention, delegation and assignee pickers. */
usersRouter.get(
  "/directory",
  requireAuth(),
  requireAnyPermission("task.view", "approval.view"),
  directoryLimiter,
  validate(directorySchemas),
  async (req, res) => {
    const { query } = input(req, directorySchemas);
    res.json({ data: await directory(authedCtx(req), query) });
  },
);

const listSchemas = { query: userListQuerySchema };
usersRouter.get(
  "/",
  requireAuth(),
  requirePermission("user.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await usersService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createSchemas = { body: createUserBodySchema };
usersRouter.post(
  "/",
  requireAuth(),
  requirePermission("user.create"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { result, created } = await usersService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: result });
  },
);

const idSchemas = { params: idParamSchema };
usersRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("user.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await usersService.get(authedCtx(req), params.id) });
  },
);

const updateSchemas = { params: idParamSchema, body: updateUserBodySchema };
usersRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("user.update"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await usersService.update(authedCtx(req), params.id, body) });
  },
);

const rolesSchemas = { params: idParamSchema, body: setUserRolesBodySchema };
usersRouter.put(
  "/:id/roles",
  requireAuth(),
  requirePermission("user.update"),
  validate(rolesSchemas),
  async (req, res) => {
    const { params, body } = input(req, rolesSchemas);
    res.json({ data: await usersService.setRoles(authedCtx(req), params.id, body.roleIds) });
  },
);

const branchesSchemas = { params: idParamSchema, body: setUserBranchesBodySchema };
usersRouter.put(
  "/:id/branches",
  requireAuth(),
  requirePermission("user.update"),
  validate(branchesSchemas),
  async (req, res) => {
    const { params, body } = input(req, branchesSchemas);
    res.json({ data: await usersService.setBranches(authedCtx(req), params.id, body.branchIds) });
  },
);

const scopesSchemas = { params: idParamSchema, body: setUserScopesBodySchema };
usersRouter.put(
  "/:id/scopes",
  requireAuth(),
  requirePermission("user.update"),
  validate(scopesSchemas),
  async (req, res) => {
    const { params, body } = input(req, scopesSchemas);
    res.json({ data: await usersService.setScopes(authedCtx(req), params.id, body) });
  },
);

const deactivateSchemas = { params: idParamSchema, body: deactivateUserBodySchema };
usersRouter.post(
  "/:id/deactivate",
  requireAuth(),
  requirePermission("user.deactivate"),
  validate(deactivateSchemas),
  async (req, res) => {
    const { params, body } = input(req, deactivateSchemas);
    res.json({ data: await usersService.deactivate(authedCtx(req), params.id, body.reason) });
  },
);

usersRouter.post(
  "/:id/activate",
  requireAuth(),
  requirePermission("user.deactivate"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await usersService.activate(authedCtx(req), params.id) });
  },
);

const resetSchemas = { params: idParamSchema, body: resetPasswordBodySchema };
usersRouter.post(
  "/:id/reset-password",
  requireAuth(),
  requirePermission("user.password.reset"),
  validate(resetSchemas),
  async (req, res) => {
    const { params, body } = input(req, resetSchemas);
    res.json({ data: await usersService.resetPassword(authedCtx(req), params.id, body.password) });
  },
);

/** OPS-10 (D-231): clear a user's lost authenticator; they set it up again at sign-in. */
const secondFactorResetSchemas = { params: idParamSchema, body: secondFactorResetBodySchema };
usersRouter.post(
  "/:id/second-factor/reset",
  requireAuth(),
  requirePermission("user.password.reset"),
  validate(secondFactorResetSchemas),
  async (req, res) => {
    const { params, body } = input(req, secondFactorResetSchemas);
    res.json({
      data: await usersService.resetSecondFactor(authedCtx(req), params.id, body.reason),
    });
  },
);

const pinSchemas = { params: idParamSchema, body: setPinBodySchema };
usersRouter.post(
  "/:id/pin",
  requireAuth(),
  requirePermission("user.pin.reset"),
  validate(pinSchemas),
  async (req, res) => {
    const { params, body } = input(req, pinSchemas);
    res.json({ data: await usersService.setPin(authedCtx(req), params.id, body.pin) });
  },
);

const cardSchemas = { params: idParamSchema, body: setSupervisorCardBodySchema };
usersRouter.put(
  "/:id/supervisor-card",
  requireAuth(),
  requirePermission("user.pin.reset"),
  validate(cardSchemas),
  async (req, res) => {
    const { params, body } = input(req, cardSchemas);
    res.json({
      data: await usersService.setSupervisorCard(authedCtx(req), params.id, body.cardCode),
    });
  },
);

const cardRemoveSchemas = { params: idParamSchema };
usersRouter.delete(
  "/:id/supervisor-card",
  requireAuth(),
  requirePermission("user.pin.reset"),
  validate(cardRemoveSchemas),
  async (req, res) => {
    const { params } = input(req, cardRemoveSchemas);
    res.json({ data: await usersService.removeSupervisorCard(authedCtx(req), params.id) });
  },
);

usersRouter.get(
  "/:id/sessions",
  requireAuth(),
  requirePermission("user.sessions.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await usersService.listSessions(authedCtx(req), params.id) });
  },
);

usersRouter.post(
  "/:id/sessions/revoke-all",
  requireAuth(),
  requirePermission("user.sessions.manage"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await usersService.revokeSessions(authedCtx(req), params.id) });
  },
);
