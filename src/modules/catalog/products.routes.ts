import {
  addProductImageBodySchema,
  createProductBodySchema,
  createVariantBodySchema,
  idParamSchema,
  productImageOrderBodySchema,
  productImageParamsSchema,
  productListQuerySchema,
  statusChangeBodySchema,
  updateProductBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { listMeta } from "../../lib/pagination";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import * as imagesService from "./images.service";
import * as productsService from "./products.service";

/**
 * /api/v1/products — products with their SKUs (CAT-02, 04, 08, 13, 16) and images (CAT-07).
 * `X-Branch-Id` is optional on reads and writes that return SKUs: with it, each SKU carries
 * its branch price, levels and stock (and cost for callers with `cost.view`).
 */
export const productsRouter: Router = Router();

const listSchemas = { query: productListQuerySchema };
productsRouter.get(
  "/",
  requireAuth(),
  requirePermission("product.view"),
  validate(listSchemas),
  async (req, res) => {
    const { query } = input(req, listSchemas);
    const result = await productsService.list(authedCtx(req), query);
    res.json({ data: result.rows, meta: listMeta(query, result.total) });
  },
);

const createSchemas = { body: createProductBodySchema };
productsRouter.post(
  "/",
  requireAuth(),
  requirePermission("product.create"),
  optionalBranch(),
  validate(createSchemas),
  async (req, res) => {
    const { body } = input(req, createSchemas);
    const { product, created } = await productsService.create(authedCtx(req), body);
    res.status(created ? 201 : 200).json({ data: product });
  },
);

const idSchemas = { params: idParamSchema };
productsRouter.get(
  "/:id",
  requireAuth(),
  requirePermission("product.view"),
  optionalBranch(),
  validate(idSchemas),
  async (req, res) => {
    const { params } = input(req, idSchemas);
    res.json({ data: await productsService.get(authedCtx(req), params.id) });
  },
);

const updateSchemas = { params: idParamSchema, body: updateProductBodySchema };
productsRouter.patch(
  "/:id",
  requireAuth(),
  requirePermission("product.update"),
  optionalBranch(),
  validate(updateSchemas),
  async (req, res) => {
    const { params, body } = input(req, updateSchemas);
    res.json({ data: await productsService.update(authedCtx(req), params.id, body) });
  },
);

const statusSchemas = { params: idParamSchema, body: statusChangeBodySchema };
productsRouter.post(
  "/:id/status",
  requireAuth(),
  requirePermission("product.update"),
  optionalBranch(),
  validate(statusSchemas),
  async (req, res) => {
    const { params, body } = input(req, statusSchemas);
    res.json({ data: await productsService.setStatus(authedCtx(req), params.id, body) });
  },
);

const variantSchemas = { params: idParamSchema, body: createVariantBodySchema };
productsRouter.post(
  "/:id/variants",
  requireAuth(),
  requirePermission("product.update"),
  optionalBranch(),
  validate(variantSchemas),
  async (req, res) => {
    const { params, body } = input(req, variantSchemas);
    const { variant, created } = await productsService.addVariant(authedCtx(req), params.id, body);
    res.status(created ? 201 : 200).json({ data: variant });
  },
);

const addImageSchemas = { params: idParamSchema, body: addProductImageBodySchema };
productsRouter.post(
  "/:id/images",
  requireAuth(),
  requirePermission("product.update"),
  validate(addImageSchemas),
  async (req, res) => {
    const { params, body } = input(req, addImageSchemas);
    const { images, created } = await imagesService.add(authedCtx(req), params.id, body.fileId);
    res.status(created ? 201 : 200).json({ data: images });
  },
);

const orderSchemas = { params: idParamSchema, body: productImageOrderBodySchema };
productsRouter.put(
  "/:id/images/order",
  requireAuth(),
  requirePermission("product.update"),
  validate(orderSchemas),
  async (req, res) => {
    const { params, body } = input(req, orderSchemas);
    res.json({ data: await imagesService.reorder(authedCtx(req), params.id, body.imageIds) });
  },
);

const imageSchemas = { params: productImageParamsSchema };
productsRouter.delete(
  "/:id/images/:imageId",
  requireAuth(),
  requirePermission("product.update"),
  validate(imageSchemas),
  async (req, res) => {
    const { params } = input(req, imageSchemas);
    res.json({ data: await imagesService.remove(authedCtx(req), params.id, params.imageId) });
  },
);
