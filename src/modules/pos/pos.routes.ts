import { idParamSchema, idSchema } from "@supershop/shared";
import { Router } from "express";
import { z } from "zod";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requireBranch, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as posService from "./pos.service";

/** /api/v1/pos — what the web POS loads and looks up while ringing up bills (task 3.8). */
export const posRouter: Router = Router();

posRouter.get(
  "/catalog",
  requireAuth(),
  requirePermission("pos.access"),
  requireBranch(),
  async (req, res) => {
    const context = authedCtx(req);
    const version = await posService.catalogVersion(context);
    const etag = `"${version}"`;
    res.setHeader("ETag", etag);
    res.setHeader("Cache-Control", "private, no-cache");
    if (req.get("if-none-match") === etag) {
      res.status(304).end();
      return;
    }
    res.json({ data: await posService.catalog(context) });
  },
);

const couponSchemas = {
  params: z.strictObject({ code: z.string().trim().min(1).max(40) }),
  query: z.strictObject({ customerId: idSchema.optional() }),
};
posRouter.get(
  "/coupons/:code",
  requireAuth(),
  requirePermission("pos.access"),
  validate(couponSchemas),
  async (req, res) => {
    const { params, query } = input(req, couponSchemas);
    res.json({
      data: await posService.coupon(authedCtx(req), params.code, query.customerId ?? null),
    });
  },
);

const customerSchemas = { params: idParamSchema };
posRouter.get(
  "/customers/:id",
  requireAuth(),
  requirePermission("pos.access"),
  requireBranch(),
  validate(customerSchemas),
  async (req, res) => {
    const { params } = input(req, customerSchemas);
    res.json({ data: await posService.customer(authedCtx(req), params.id) });
  },
);
