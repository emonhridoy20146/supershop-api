import {
  createSavedViewBodySchema,
  idParamSchema,
  savedViewListQuerySchema,
  updateSavedViewBodySchema,
} from "@supershop/shared";
import { type RequestHandler, Router } from "express";
import { forbidden } from "../../lib/errors";
import { authedCtx } from "../../lib/request-context";
import { requireAuth } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as savedViewsService from "./saved-views.service";

/**
 * /api/v1/saved-views — table views of the signed-in user (docs/05 §6a). Self-service: the
 * service scopes every call to the caller, so no permission is needed beyond a staff session
 * (docs/04-api-conventions.md §7).
 */
export const savedViewsRouter: Router = Router();

/** Views belong to back-office users; supplier and customer sessions have none. */
const staffOnly: RequestHandler = (req, _res, next) => {
  if (req.auth?.actor.type !== "staff") throw forbidden();
  next();
};

const listSchemas = { query: savedViewListQuerySchema };
savedViewsRouter.get("/", requireAuth(), staffOnly, validate(listSchemas), async (req, res) => {
  const { query } = input(req, listSchemas);
  res.json({ data: await savedViewsService.list(authedCtx(req), query.screen) });
});

const createSchemas = { body: createSavedViewBodySchema };
savedViewsRouter.post("/", requireAuth(), staffOnly, validate(createSchemas), async (req, res) => {
  const { body } = input(req, createSchemas);
  const { view, created } = await savedViewsService.create(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: view });
});

const updateSchemas = { params: idParamSchema, body: updateSavedViewBodySchema };
savedViewsRouter.patch(
  "/:id",
  requireAuth(),
  staffOnly,
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await savedViewsService.update(authedCtx(req), params.id, body) });
  },
);

const idSchemas = { params: idParamSchema };
savedViewsRouter.delete("/:id", requireAuth(), staffOnly, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  await savedViewsService.remove(authedCtx(req), params.id);
  res.status(204).end();
});
