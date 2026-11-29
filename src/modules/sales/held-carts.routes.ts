import { holdCartBodySchema, idParamSchema } from "@supershop/shared";
import { Router } from "express";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as heldService from "./held-carts.service";

/** /api/v1/held-carts — bills put aside on the cashier's counter (POS-07). */
export const heldCartsRouter: Router = Router();

heldCartsRouter.get("/", requireAuth(), requirePermission("pos.access"), async (req, res) => {
  res.json({ data: await heldService.list(authedCtx(req)) });
});

const holdSchemas = { body: holdCartBodySchema };
heldCartsRouter.post(
  "/",
  requireAuth(),
  requirePermission("pos.access"),
  validate(holdSchemas),
  async (req, res) => {
    const { body } = input(req, holdSchemas);
    const { held, created } = await heldService.hold(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: held });
  },
);

const idSchemas = { params: idParamSchema };
heldCartsRouter.post(
  "/:id/recall",
  requireAuth(),
  requirePermission("pos.access"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await heldService.recall(authedCtx(req), params.id) });
  },
);

heldCartsRouter.delete(
  "/:id",
  requireAuth(),
  requirePermission("pos.access"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    await heldService.discard(authedCtx(req), params.id);
    res.status(204).end();
  },
);
