import {
  bannerListQuerySchema,
  createBannerBodySchema,
  createDeliverySlotBodySchema,
  createDeliveryZoneBodySchema,
  deliverySetupQuerySchema,
  idParamSchema,
  putFeaturedProductsBodySchema,
  reasonBodySchema,
  updateBannerBodySchema,
  updateDeliverySlotBodySchema,
  updateDeliveryZoneBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { authedCtx } from "../../lib/request-context";
import { requireAnyPermission, requireAuth, requirePermission } from "../../middleware/auth";
import { input, validate } from "../../middleware/validate";
import * as service from "./storefront.service";

/**
 * Back-office storefront set-up (task 5.8 screens): /api/v1/delivery-zones,
 * /api/v1/delivery-slots (branch-scoped, `delivery_zone.manage`; readable with `order.view`),
 * /api/v1/banners and /api/v1/featured-products (business-wide, `storefront.manage`).
 */
export const deliveryZonesRouter: Router = Router();
export const deliverySlotsRouter: Router = Router();
export const bannersRouter: Router = Router();
export const featuredProductsRouter: Router = Router();

const setupQuery = { query: deliverySetupQuerySchema };
const idSchemas = { params: idParamSchema };
const reasonSchemas = { params: idParamSchema, body: reasonBodySchema };
const canViewDelivery = requireAnyPermission("delivery_zone.manage", "order.view");
const canManageDelivery = requirePermission("delivery_zone.manage");

// Zones

deliveryZonesRouter.use(requireAuth());

deliveryZonesRouter.get("/", canViewDelivery, validate(setupQuery), async (req, res) => {
  const { query } = input(req, setupQuery);
  res.json({ data: await service.listZones(authedCtx(req), query) });
});

const createZoneSchemas = { body: createDeliveryZoneBodySchema };
deliveryZonesRouter.post("/", canManageDelivery, validate(createZoneSchemas), async (req, res) => {
  const { body } = input(req, createZoneSchemas);
  const { zone, created } = await service.createZone(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: zone });
});

deliveryZonesRouter.get("/:id", canViewDelivery, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await service.getZone(authedCtx(req), params.id) });
});

const updateZoneSchemas = { params: idParamSchema, body: updateDeliveryZoneBodySchema };
deliveryZonesRouter.patch(
  "/:id",
  canManageDelivery,
  validate(updateZoneSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateZoneSchemas);
    res.json({ data: await service.updateZone(authedCtx(req), params.id, body) });
  },
);

deliveryZonesRouter.post(
  "/:id/deactivate",
  canManageDelivery,
  validate(reasonSchemas),
  async (req, res) => {
    const { params, body } = input(req, reasonSchemas);
    res.json({ data: await service.setZoneActive(authedCtx(req), params.id, false, body.reason) });
  },
);

deliveryZonesRouter.post(
  "/:id/activate",
  canManageDelivery,
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await service.setZoneActive(authedCtx(req), params.id, true, null) });
  },
);

// Slots

deliverySlotsRouter.use(requireAuth());

deliverySlotsRouter.get("/", canViewDelivery, validate(setupQuery), async (req, res) => {
  const { query } = input(req, setupQuery);
  res.json({ data: await service.listSlots(authedCtx(req), query) });
});

const createSlotSchemas = { body: createDeliverySlotBodySchema };
deliverySlotsRouter.post("/", canManageDelivery, validate(createSlotSchemas), async (req, res) => {
  const { body } = input(req, createSlotSchemas);
  const { slot, created } = await service.createSlot(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: slot });
});

deliverySlotsRouter.get("/:id", canViewDelivery, validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await service.getSlot(authedCtx(req), params.id) });
});

const updateSlotSchemas = { params: idParamSchema, body: updateDeliverySlotBodySchema };
deliverySlotsRouter.patch(
  "/:id",
  canManageDelivery,
  validate(updateSlotSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSlotSchemas);
    res.json({ data: await service.updateSlot(authedCtx(req), params.id, body) });
  },
);

deliverySlotsRouter.post(
  "/:id/deactivate",
  canManageDelivery,
  validate(reasonSchemas),
  async (req, res) => {
    const { params, body } = input(req, reasonSchemas);
    res.json({ data: await service.setSlotActive(authedCtx(req), params.id, false, body.reason) });
  },
);

deliverySlotsRouter.post(
  "/:id/activate",
  canManageDelivery,
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await service.setSlotActive(authedCtx(req), params.id, true, null) });
  },
);

// Banners

bannersRouter.use(requireAuth(), requirePermission("storefront.manage"));

const bannerListSchemas = { query: bannerListQuerySchema };
bannersRouter.get("/", validate(bannerListSchemas), async (req, res) => {
  const { query } = input(req, bannerListSchemas);
  res.json({ data: await service.listBanners(query) });
});

const createBannerSchemas = { body: createBannerBodySchema };
bannersRouter.post("/", validate(createBannerSchemas), async (req, res) => {
  const { body } = input(req, createBannerSchemas);
  const { banner, created } = await service.createBanner(authedCtx(req), body);
  res.status(created ? 201 : 200).json({ data: banner });
});

bannersRouter.get("/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await service.getBanner(params.id) });
});

const updateBannerSchemas = { params: idParamSchema, body: updateBannerBodySchema };
bannersRouter.patch("/:id", validate(updateBannerSchemas), async (req, res) => {
  const { params, body } = input(req, updateBannerSchemas);
  res.json({ data: await service.updateBanner(authedCtx(req), params.id, body) });
});

bannersRouter.post("/:id/deactivate", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await service.setBannerActive(authedCtx(req), params.id, false) });
});

bannersRouter.post("/:id/activate", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  res.json({ data: await service.setBannerActive(authedCtx(req), params.id, true) });
});

bannersRouter.delete("/:id", validate(idSchemas), async (req, res) => {
  const { params } = input(req, idSchemas);
  await service.deleteBanner(authedCtx(req), params.id);
  res.status(204).end();
});

// Featured products

featuredProductsRouter.use(requireAuth(), requirePermission("storefront.manage"));

featuredProductsRouter.get("/", async (_req, res) => {
  res.json({ data: await service.listFeatured() });
});

const putFeaturedSchemas = { body: putFeaturedProductsBodySchema };
featuredProductsRouter.put("/", validate(putFeaturedSchemas), async (req, res) => {
  const { body } = input(req, putFeaturedSchemas);
  res.json({ data: await service.putFeatured(authedCtx(req), body.productIds) });
});
