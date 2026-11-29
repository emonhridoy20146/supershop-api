import {
  addBarcodeBodySchema,
  idParamSchema,
  packInputSchema,
  setBundleBodySchema,
  setPriceTiersBodySchema,
  statusChangeBodySchema,
  updatePackBodySchema,
  updateVariantBodySchema,
  variantBarcodeParamsSchema,
  variantBranchBodySchema,
  variantBranchParamsSchema,
  variantPackParamsSchema,
} from "@supershop/shared";
import { Router } from "express";
import { authedCtx } from "../../lib/request-context";
import { requireAnyPermission, requireAuth, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import * as tiersService from "../pricing/price-tiers.service";
import * as bundlesService from "./bundles.service";
import * as variantsService from "./variants.service";

/**
 * /api/v1/variants — one SKU: details, status, barcodes (CAT-03), packs (CAT-05) and its
 * settings per branch (CAT-08), quantity price tiers (PRC-08) and bundle components (CAT-09).
 * New SKUs are created under `/products/:id/variants`.
 */
export const variantsRouter: Router = Router();

const idSchemas = { params: idParamSchema };
variantsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("product.view"),
  optionalBranch(),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await variantsService.get(authedCtx(req), params.id) });
  },
);

const updateSchemas = { params: idParamSchema, body: updateVariantBodySchema };
variantsRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("product.update"),
  optionalBranch(),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await variantsService.update(authedCtx(req), params.id, body) });
  },
);

const statusSchemas = { params: idParamSchema, body: statusChangeBodySchema };
variantsRouter.post(
  "/:id/status",
  requireAuth(),
  requirePermission("product.update"),
  optionalBranch(),
  validate(statusSchemas),
  async (req, res) => {
    const { params, body } = input(req, statusSchemas);
    res.json({ data: await variantsService.setStatus(authedCtx(req), params.id, body) });
  },
);

const addBarcodeSchemas = { params: idParamSchema, body: addBarcodeBodySchema };
variantsRouter.post(
  "/:id/barcodes",
  requireAuth(),
  requirePermission("product.update"),
  optionalBranch(),
  validate(addBarcodeSchemas),
  async (req, res) => {
    const { params, body } = input(req, addBarcodeSchemas);
    const { variant, created } = await variantsService.addBarcode(authedCtx(req), params.id, body);
    res.status(created ? 201 : 200).json({ data: variant });
  },
);

const barcodeSchemas = { params: variantBarcodeParamsSchema };
variantsRouter.delete(
  "/:id/barcodes/:barcodeId",
  requireAuth(),
  requirePermission("product.update"),
  optionalBranch(),
  validate(barcodeSchemas),
  async (req, res) => {
    const { params } = input(req, barcodeSchemas);
    res.json({
      data: await variantsService.removeBarcode(authedCtx(req), params.id, params.barcodeId),
    });
  },
);

const addPackSchemas = { params: idParamSchema, body: packInputSchema };
variantsRouter.post(
  "/:id/packs",
  requireAuth(),
  requirePermission("product.update"),
  optionalBranch(),
  validate(addPackSchemas),
  async (req, res) => {
    const { params, body } = input(req, addPackSchemas);
    const { variant, created } = await variantsService.addPack(authedCtx(req), params.id, body);
    res.status(created ? 201 : 200).json({ data: variant });
  },
);

const updatePackSchemas = { params: variantPackParamsSchema, body: updatePackBodySchema };
variantsRouter.patch(
  "/:id/packs/:packId",
  requireAuth(),
  requirePermission("product.update"),
  optionalBranch(),
  validate(updatePackSchemas),
  async (req, res) => {
    const { params, body } = input(req, updatePackSchemas);
    res.json({
      data: await variantsService.updatePack(authedCtx(req), params.id, params.packId, body),
    });
  },
);

const packSchemas = { params: variantPackParamsSchema };
for (const [action, isActive] of [
  ["deactivate", false],
  ["activate", true],
] as const) {
  variantsRouter.post(
    `/:id/packs/:packId/${action}`,
    requireAuth(),
    requirePermission("product.update"),
    optionalBranch(),
    validate(packSchemas),
    async (req, res) => {
      const { params } = input(req, packSchemas);
      res.json({
        data: await variantsService.setPackActive(
          authedCtx(req),
          params.id,
          params.packId,
          isActive,
        ),
      });
    },
  );
}

const branchSchemas = { params: variantBranchParamsSchema };
variantsRouter.get(
  "/:id/branches/:branchId",
  requireAuth(),
  requirePermission("product.view"),
  validate(branchSchemas),
  async (req, res) => {
    const { params } = input(req, branchSchemas);
    res.json({
      data: await variantsService.getBranchSettings(authedCtx(req), params.id, params.branchId),
    });
  },
);

const putBranchSchemas = { params: variantBranchParamsSchema, body: variantBranchBodySchema };
variantsRouter.put(
  "/:id/branches/:branchId",
  requireAuth(),
  requirePermission("product.update"),
  validate(putBranchSchemas),
  async (req, res) => {
    const { params, body } = input(req, putBranchSchemas);
    res.json({
      data: await variantsService.putBranchSettings(
        authedCtx(req),
        params.id,
        params.branchId,
        body,
      ),
    });
  },
);

variantsRouter.get(
  "/:id/price-tiers",
  requireAuth(),
  requireAnyPermission("product.view", "promotion.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await tiersService.list(authedCtx(req), params.id) });
  },
);

const tiersSchemas = { params: idParamSchema, body: setPriceTiersBodySchema };
variantsRouter.put(
  "/:id/price-tiers",
  requireAuth(),
  requirePermission("promotion.manage"),
  validate(tiersSchemas),
  async (req, res) => {
    const { params, body } = input(req, tiersSchemas);
    res.json({ data: await tiersService.set(authedCtx(req), params.id, body) });
  },
);

variantsRouter.get(
  "/:id/bundle",
  requireAuth(),
  requirePermission("product.view"),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await bundlesService.get(authedCtx(req), params.id) });
  },
);

const bundleSchemas = { params: idParamSchema, body: setBundleBodySchema };
variantsRouter.put(
  "/:id/bundle",
  requireAuth(),
  requirePermission("product.update"),
  validate(bundleSchemas),
  async (req, res) => {
    const { params, body } = input(req, bundleSchemas);
    res.json({ data: await bundlesService.set(authedCtx(req), params.id, body) });
  },
);
