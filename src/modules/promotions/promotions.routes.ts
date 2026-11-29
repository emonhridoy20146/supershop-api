import {
  couponListQuerySchema,
  createCouponBodySchema,
  createPromotionBodySchema,
  endPromotionBodySchema,
  idParamSchema,
  promotionListQuerySchema,
  updateCouponBodySchema,
  updatePromotionBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as couponsService from "./coupons.service";
import * as promotionsService from "./promotions.service";

/** /api/v1/promotions — promotions with their scope, targets and limits (PRC-03…05, 13…19). */
export const promotionsRouter: Router = Router();

const listSchemas = { query: promotionListQuerySchema };
promotionsRouter.get(
  "/",
  requireAuth(),
  requirePermission("promotion.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await promotionsService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createSchemas = { body: createPromotionBodySchema };
promotionsRouter.post(
  "/",
  requireAuth(),
  requirePermission("promotion.manage"),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { promotion, created } = await promotionsService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: promotion });
  },
);

const idSchemas = { params: idParamSchema };
promotionsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("promotion.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await promotionsService.get(authedCtx(req), params.id) });
  },
);

const updateSchemas = { params: idParamSchema, body: updatePromotionBodySchema };
promotionsRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("promotion.manage"),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await promotionsService.update(authedCtx(req), params.id, body) });
  },
);

const endSchemas = { params: idParamSchema, body: endPromotionBodySchema };
promotionsRouter.post(
  "/:id/end",
  requireAuth(),
  requirePermission("promotion.manage"),
  validate(endSchemas),
  async (req, res) => {
    const { params, body } = input(req, endSchemas);
    res.json({ data: await promotionsService.end(authedCtx(req), params.id, body) });
  },
);

for (const [path, isActive] of [
  ["deactivate", false],
  ["activate", true],
] as const) {
  promotionsRouter.post(
    `/:id/${path}`,
    requireAuth(),
    requirePermission("promotion.manage"),
    validate(idSchemas),
    async (req, res) => {
      const { params } = input(req, idSchemas);
      res.json({ data: await promotionsService.setActive(authedCtx(req), params.id, isActive) });
    },
  );
}

/** /api/v1/coupons — coupon codes of coupon-only promotions (PRC-07). */
export const couponsRouter: Router = Router();

const couponListSchemas = { query: couponListQuerySchema };
couponsRouter.get(
  "/",
  requireAuth(),
  requirePermission("promotion.view"),
  validate(couponListSchemas),
  async (req, res) => {
    const { query } = input(req, couponListSchemas);
    const result = await couponsService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const couponCreateSchemas = { body: createCouponBodySchema };
couponsRouter.post(
  "/",
  requireAuth(),
  requirePermission("coupon.manage"),
  validate(couponCreateSchemas),
  async (req, res) => {
    const { body } = input(req, couponCreateSchemas);
    const { coupon, created } = await couponsService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: coupon });
  },
);

couponsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("promotion.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await couponsService.get(authedCtx(req), params.id) });
  },
);

const couponUpdateSchemas = { params: idParamSchema, body: updateCouponBodySchema };
couponsRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("coupon.manage"),
  validate(couponUpdateSchemas),
  async (req, res) => {
    const { params, body } = input(req, couponUpdateSchemas);
    res.json({ data: await couponsService.update(authedCtx(req), params.id, body) });
  },
);
