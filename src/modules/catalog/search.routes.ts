import {
  barcodeParamSchema,
  catalogSearchQuerySchema,
  resolveScanBodySchema,
} from "@supershop/shared";
import { Router } from "express";
import { authedCtx } from "../../lib/request-context";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { optionalBranch } from "../../middleware/optional-branch";
import { input, validate } from "../../middleware/validate";
import * as searchService from "./search.service";

/**
 * /api/v1/catalog — fast SKU lookup by barcode, SKU or name (CAT-14). With `X-Branch-Id` the
 * price is the branch's effective price and (with `stock.view`) stock on hand is included.
 */
export const catalogSearchRouter: Router = Router();

const searchSchemas = { query: catalogSearchQuerySchema };
catalogSearchRouter.get(
  "/search",
  requireAuth(),
  requirePermission("product.view"),
  optionalBranch(),
  validate(searchSchemas),
  async (req, res) => {
    const { query } = input(req, searchSchemas);
    res.json({ data: await searchService.search(authedCtx(req), query) });
  },
);

const barcodeSchemas = { params: barcodeParamSchema };
catalogSearchRouter.get(
  "/barcodes/:code",
  requireAuth(),
  requirePermission("product.view"),
  optionalBranch(),
  validate(barcodeSchemas),
  async (req, res) => {
    const { params } = input(req, barcodeSchemas);
    res.json({ data: await searchService.byBarcode(authedCtx(req), params.code) });
  },
);

const scanSchemas = { body: resolveScanBodySchema };
/** CAT-24: a raw scan (GS1 DataMatrix / Digital Link included) → SKU, batch and expiry. */
catalogSearchRouter.post(
  "/scan",
  requireAuth(),
  requirePermission("product.view"),
  optionalBranch(),
  validate(scanSchemas),
  async (req, res) => {
    const { body } = input(req, scanSchemas);
    res.json({ data: await searchService.resolveScan(authedCtx(req), body.code) });
  },
);
