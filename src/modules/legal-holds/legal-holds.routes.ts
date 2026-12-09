import {
  createLegalHoldBodySchema,
  idParamSchema,
  legalHoldListQuerySchema,
  releaseLegalHoldBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as holds from "./legal-holds.service";

const view = requirePermission("legal_hold.view");
const manage = requirePermission("legal_hold.manage");

/** /api/v1/legal-holds — holds that stop deletion and archiving (VAT-21, D-241). */
export const legalHoldsRouter: Router = Router();
legalHoldsRouter.use(requireAuth());

const listSchemas = { query: legalHoldListQuerySchema };
legalHoldsRouter.get("/", view, validate(listSchemas), async (req, res) => {
  const { query } = input(req, listSchemas);
  const { rows, total } = await holds.list(authedCtx(req), query);
  res.json({ data: rows, meta: listMeta(query, total) });
});

const createSchemas = { body: createLegalHoldBodySchema };
legalHoldsRouter.post("/", manage, validate(createSchemas), async (req, res) => {
  const { body } = input(req, createSchemas);
  const { hold, created } = await holds.place(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: hold });
});

const idSchemas = { params: idParamSchema };
legalHoldsRouter.get("/:id", view, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await holds.get(authedCtx(req), params.id) });
});

const releaseSchemas = { params: idParamSchema, body: releaseLegalHoldBodySchema };
legalHoldsRouter.post("/:id/release", manage, validate(releaseSchemas), async (req, res) => {
  const { params, body } = input(req, releaseSchemas);
  res.json({ data: await holds.release(authedCtx(req), params.id, body.reason) });
});
