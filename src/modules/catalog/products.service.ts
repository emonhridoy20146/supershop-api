import {
  BUSINESS_RULES,
  COURIER_HAZARDS,
  courierBlockReasons,
  type CourierHazard,
  CONFLICT_REASONS,
  MAX_VARIANTS_PER_PRODUCT,
  variantListIssues,
  type DrugInfo,
  type DrugInfoDto,
  type ProductDto,
  type ProductImageDto,
  type ProductListItemDto,
  type ProductStatus,
  type RestrictedClass,
  type SaleType,
  type StorageCondition,
  type VariantDto,
  type VariantInput,
} from "@supershop/shared";
import { db, type DbOrTx, type Tx } from "../../db/client";
import { isPgError, PG_ERROR } from "../../db/errors";
import { AppError, conflictError, duplicateError, notFound, ruleError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import { changesOf } from "../../lib/objects";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { getSetting } from "../org/settings.service";
import { fileUrl } from "../files/files.service";
import { useActiveBrand } from "./brands.service";
import {
  categoryMap,
  categoryRef,
  categorySubtreeIds,
  useActiveCategory,
} from "./categories.service";
import { assertFresh, uniqueSlug } from "./common";
import * as productsRepository from "./products.repository";
import type { ProductRow } from "./products.repository";
import { useActiveUnit } from "./units.service";
import * as unitsRepository from "./units.repository";
import type { UnitRow } from "./units.repository";
import * as brandsRepository from "./brands.repository";
import { variantDtos } from "./variant-view";
import { insertVariantTree, mapVariantUniqueViolation, treeSnapshot } from "./variant-writer";
import * as variantsRepository from "./variants.repository";

/**
 * Products (CAT-02, 04, 08, 13, 16): the product family with its SKUs. Base unit and sale type
 * are fixed at creation because stock is counted in them; selling prices are set when a SKU is
 * created and change only through price changes (PRC-01, 02).
 */

type ImageView = Awaited<ReturnType<typeof productsRepository.imagesOf>>[number];

export function imageDto(row: ImageView): ProductImageDto {
  return {
    id: row.id,
    fileId: row.fileId,
    url: fileUrl({ id: row.fileId, storageKey: row.storageKey, visibility: row.visibility }),
    width: row.width,
    height: row.height,
    sortOrder: row.sortOrder,
  };
}

async function toDto(
  context: AuthedContext,
  row: ProductRow,
  database: DbOrTx = db,
): Promise<ProductDto> {
  const [categories, brand, unit, variantRows, images, aliases] = await Promise.all([
    categoryMap(database),
    row.brandId ? brandsRepository.findBrand(database, row.brandId) : undefined,
    unitsRepository.findUnit(database, row.baseUnitId),
    variantsRepository.variantsOfProducts(database, [row.id]),
    productsRepository.imagesOf(database, [row.id]),
    productsRepository.aliasesOf(database, [row.id]),
  ]);
  if (!unit) throw new Error(`product ${row.id} has no base unit`);
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    category: categoryRef(categories, row.categoryId),
    brand: brand ? { id: brand.id, name: brand.name } : null,
    description: row.description,
    baseUnit: {
      id: unit.id,
      code: unit.code,
      name: unit.name,
      allowsFraction: unit.allowsFraction,
    },
    saleType: row.saleType,
    vatRateBp: row.vatRateBp,
    hsCode: row.hsCode,
    trackExpiry: row.trackExpiry,
    shelfLifeDays: row.shelfLifeDays,
    trackSerial: row.trackSerial,
    warrantyMonths: row.warrantyMonths,
    status: row.status,
    statusReason: row.statusReason,
    isOnline: row.isOnline,
    bstiLicenceNo: row.bstiLicenceNo,
    countryOfOrigin: row.countryOfOrigin,
    importer: row.importer,
    ingredients: row.ingredients,
    allergens: row.allergens,
    storageCondition: row.storageCondition,
    storageInstructions: row.storageInstructions,
    bfsaNo: row.bfsaNo,
    bfsaValidUntil: row.bfsaValidUntil,
    restrictedClass: row.restrictedClass,
    drug: drugOf(row),
    nameBn: row.nameBn,
    promotionExcluded: row.promotionExcluded,
    vatExempt: row.vatExempt,
    courierSafe: row.courierSafe,
    courierHazards: courierHazardsOf(row),
    courierBlockedBy: courierBlockReasons(
      { ...row, courierHazards: courierHazardsOf(row) },
      await getSetting("online.courierAllowedHazards", context.branchId ?? undefined, database),
    ),
    searchAliases: aliases.get(row.id) ?? [],
    variants: await variantDtos(context, variantRows, database),
    images: images.map(imageDto),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** CAT-23: the stored hazards, keeping only known values. */
export function courierHazardsOf(row: { courierHazards: readonly string[] }): CourierHazard[] {
  return COURIER_HAZARDS.filter((hazard) => row.courierHazards.includes(hazard));
}

/** 7.X1: the product's medicine details, or null for other goods. */
export function drugOf(row: {
  drugClass: DrugInfoDto["drugClass"] | null;
  genericName: string | null;
  drugStrength: string | null;
  dosageForm: string | null;
  dgdaRegNo: string | null;
}): DrugInfoDto | null {
  if (row.drugClass === null || row.genericName === null) return null;
  return {
    drugClass: row.drugClass,
    genericName: row.genericName,
    strength: row.drugStrength,
    dosageForm: row.dosageForm,
    dgdaRegNo: row.dgdaRegNo,
  };
}

/** The product columns that hold a drug's details (all null for other goods). */
function drugColumns(drug: DrugInfo | null) {
  return {
    drugClass: drug?.drugClass ?? null,
    genericName: drug?.genericName ?? null,
    drugStrength: drug?.strength ?? null,
    dosageForm: drug?.dosageForm ?? null,
    dgdaRegNo: drug?.dgdaRegNo ?? null,
  };
}

function snapshot(row: ProductRow) {
  return {
    name: row.name,
    slug: row.slug,
    categoryId: row.categoryId,
    brandId: row.brandId,
    description: row.description,
    baseUnitId: row.baseUnitId,
    saleType: row.saleType,
    vatRateBp: row.vatRateBp,
    hsCode: row.hsCode,
    trackExpiry: row.trackExpiry,
    shelfLifeDays: row.shelfLifeDays,
    trackSerial: row.trackSerial,
    warrantyMonths: row.warrantyMonths,
    status: row.status,
    isOnline: row.isOnline,
    bstiLicenceNo: row.bstiLicenceNo,
    countryOfOrigin: row.countryOfOrigin,
    importer: row.importer,
    ingredients: row.ingredients,
    allergens: row.allergens,
    storageCondition: row.storageCondition,
    storageInstructions: row.storageInstructions,
    bfsaNo: row.bfsaNo,
    bfsaValidUntil: row.bfsaValidUntil,
    restrictedClass: row.restrictedClass,
    drug: drugOf(row),
    nameBn: row.nameBn,
    promotionExcluded: row.promotionExcluded,
    courierSafe: row.courierSafe,
    courierHazards: row.courierHazards,
  };
}

export async function list(
  context: AuthedContext,
  query: {
    page: number;
    pageSize: number;
    sort: { field: "name" | "createdAt" | "updatedAt"; direction: "asc" | "desc" };
    q?: string | undefined;
    status: ProductStatus | "all";
    categoryId?: string | undefined;
    brandId?: string | undefined;
    saleType?: SaleType | undefined;
    isOnline?: boolean | undefined;
    trackExpiry?: boolean | undefined;
  },
): Promise<{ rows: ProductListItemDto[]; total: number }> {
  const { page, pageSize, sort, categoryId, ...filters } = query;
  const result = await productsRepository.listProducts(
    db,
    { ...filters, categoryIds: categoryId ? await categorySubtreeIds(categoryId) : undefined },
    { page, pageSize, sort },
  );
  const ids = result.rows.map((row) => row.id);
  const brandIds = [...new Set(result.rows.flatMap((row) => (row.brandId ? [row.brandId] : [])))];
  const [categories, summaries, images, brands] = await Promise.all([
    categoryMap(),
    productsRepository.listSummaries(db, ids),
    productsRepository.imagesOf(db, ids),
    brandsRepository.findBrands(db, brandIds),
  ]);
  const brandNames = new Map(brands.map((brand) => [brand.id, brand.name]));
  // CAT-23 (D-190): what the caller's branch allows by courier.
  const courierAllowed = await getSetting(
    "online.courierAllowedHazards",
    context.branchId ?? undefined,
  );
  const rows = result.rows.map((row): ProductListItemDto => {
    const defaultVariant = summaries.defaults.find((variant) => variant.productId === row.id);
    // Images arrive ordered, so the first one of the product is its cover.
    const cover = images.find((image) => image.productId === row.id);
    const brandName = row.brandId ? brandNames.get(row.brandId) : undefined;
    return {
      id: row.id,
      name: row.name,
      slug: row.slug,
      category: categoryRef(categories, row.categoryId),
      brand: row.brandId && brandName !== undefined ? { id: row.brandId, name: brandName } : null,
      saleType: row.saleType,
      status: row.status,
      isOnline: row.isOnline,
      vatRateBp: row.vatRateBp,
      restrictedClass: row.restrictedClass,
      vatExempt: row.vatExempt,
      variantCount: summaries.counts.get(row.id) ?? 0,
      defaultVariant: defaultVariant
        ? {
            id: defaultVariant.id,
            sku: defaultVariant.sku,
            name: defaultVariant.name,
            pricePaisa: defaultVariant.pricePaisa,
            mrpPaisa: defaultVariant.mrpPaisa,
            barcode: defaultVariant.barcode,
          }
        : null,
      image: cover ? { url: imageDto(cover).url } : null,
      drug: drugOf(row),
      courierBlockedBy: courierBlockReasons(
        { ...row, courierHazards: courierHazardsOf(row) },
        courierAllowed,
      ),
      updatedAt: row.updatedAt.toISOString(),
    };
  });
  return { rows, total: result.total };
}

export async function get(context: AuthedContext, id: string): Promise<ProductDto> {
  const row = await productsRepository.findProduct(db, id);
  if (!row) throw notFound("Product");
  return toDto(context, row);
}

/** Locks the product for a change to it, its SKUs or its images. */
export async function lockProduct(tx: Tx, id: string): Promise<ProductRow> {
  const row = await productsRepository.lockProduct(tx, id);
  if (!row) throw notFound("Product");
  return row;
}

/** Piece goods need a counted unit; weighed and measured goods a fractional one (CAT-04). */
function assertSaleTypeFitsUnit(saleType: SaleType, unit: UnitRow): void {
  if ((saleType === "piece") === unit.allowsFraction) {
    throw ruleError(
      BUSINESS_RULES.SALE_TYPE_UNIT,
      saleType === "piece"
        ? `Goods sold by the piece need a counted unit; ${unit.code} takes fractions`
        : `Goods sold by ${saleType} need a unit that takes fractions; ${unit.code} does not`,
      { field: "baseUnitId", saleType, unitCode: unit.code },
    );
  }
}

function mapUniqueViolation(error: unknown): never {
  if (isPgError(error, PG_ERROR.UNIQUE_VIOLATION, "products_slug_uq")) {
    throw duplicateError("slug", "Another product already uses this slug");
  }
  mapVariantUniqueViolation(error);
}

export interface CreateProductInput {
  id: string;
  name: string;
  slug?: string | undefined;
  categoryId: string;
  brandId: string | null;
  description: string | null;
  baseUnitId: string;
  saleType: SaleType;
  vatRateBp: number;
  hsCode: string | null;
  trackExpiry: boolean;
  shelfLifeDays: number | null;
  trackSerial: boolean;
  warrantyMonths: number | null;
  isOnline: boolean;
  bstiLicenceNo: string | null;
  countryOfOrigin: string | null;
  importer: string | null;
  ingredients: string | null;
  allergens: string | null;
  storageCondition: StorageCondition | null;
  storageInstructions: string | null;
  bfsaNo: string | null;
  bfsaValidUntil: string | null;
  restrictedClass: RestrictedClass | null;
  /** 7.X1; imports leave it out. */
  drug?: DrugInfo | null | undefined;
  /** 7.X2; imports leave it out. */
  nameBn?: string | null | undefined;
  promotionExcluded: boolean;
  vatExempt: boolean;
  /** CAT-23; imports leave them out (safe, no hazards). */
  courierSafe?: boolean | undefined;
  courierHazards?: CourierHazard[] | undefined;
  searchAliases: string[];
  variants: VariantInput[];
}

type EditableFields = Omit<CreateProductInput, "id" | "variants" | "baseUnitId" | "saleType">;
export type UpdateProductInput = { [K in keyof EditableFields]?: EditableFields[K] | undefined } & {
  ifUnmodifiedSince?: string | undefined;
};

/** Creates a product with its SKUs, barcodes and packs in one transaction. Idempotent on `id`. */
export async function create(
  context: AuthedContext,
  body: CreateProductInput,
): Promise<{ product: ProductDto; created: boolean }> {
  const existing = await productsRepository.findProduct(db, body.id);
  if (existing) {
    if (existing.name !== body.name || existing.categoryId !== body.categoryId) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different product already has this id");
    }
    return { product: await toDto(context, existing), created: false };
  }
  if (body.slug !== undefined && (await productsRepository.isSlugTaken(db, body.slug))) {
    throw duplicateError("slug", "Another product already uses this slug");
  }
  const usedVariantIds = await variantsRepository.findVariants(
    db,
    body.variants.map((variant) => variant.id),
  );
  if (usedVariantIds.length > 0) {
    throw conflictError(
      CONFLICT_REASONS.ID_MISMATCH,
      "A variant id is already used by another SKU",
    );
  }
  const { variants: variantInputs, slug: givenSlug, ...fields } = body;
  const slug =
    givenSlug ??
    (await uniqueSlug(body.name, "product", (candidate) =>
      productsRepository.isSlugTaken(db, candidate),
    ));
  const flagged = variantInputs.findIndex((variant) => variant.isDefault);

  try {
    await db.transaction((tx) =>
      insertProductTree(tx, context, {
        ...fields,
        slug,
        variants: variantInputs,
        // Exactly one default SKU: the one flagged, else the first.
        defaultIndex: flagged >= 0 ? flagged : 0,
      }),
    );
  } catch (error) {
    mapUniqueViolation(error);
  }
  return { product: await get(context, body.id), created: true };
}

/**
 * Writes a new product with its SKUs, barcodes and packs inside the caller's transaction, with
 * its audit row: product creation and imports (CAT-11). Category, brand and unit are checked
 * (and share-locked) here; SKU and barcode clashes surface as unique violations.
 */
export async function insertProductTree(
  tx: Tx,
  context: AuthedContext,
  input: Omit<CreateProductInput, "slug" | "variants" | "searchAliases"> & {
    readonly searchAliases: readonly string[];
    readonly slug: string;
    readonly variants: readonly VariantInput[];
    readonly defaultIndex: number;
  },
): Promise<ProductRow> {
  const { variants: variantInputs, defaultIndex, searchAliases, drug, ...fields } = input;
  if (drug && !fields.trackExpiry) throw drugNeedsExpiry();
  await useActiveCategory(tx, fields.categoryId, "categoryId");
  if (fields.brandId) await useActiveBrand(tx, fields.brandId, "brandId");
  const unit = await useActiveUnit(tx, fields.baseUnitId, "baseUnitId");
  assertSaleTypeFitsUnit(fields.saleType, unit);
  const now = new Date();
  const row = await productsRepository.insertProduct(tx, {
    ...fields,
    ...drugColumns(drug ?? null),
    createdAt: now,
    updatedAt: now,
    createdBy: context.actor.id,
    updatedBy: context.actor.id,
  });
  await productsRepository.replaceAliases(
    tx,
    row.id,
    searchAliases.map((alias) => ({ id: newId(), alias })),
    now,
  );
  const tree = await insertVariantTree(tx, context, row, variantInputs, {
    pathOf: (index) => `variants.${index}.`,
    firstSortOrder: 0,
    defaultIndex,
  });
  await audit.record(tx, context, {
    action: "product.created",
    entityType: "product",
    entityId: row.id,
    branchId: null,
    after: { ...snapshot(row), searchAliases, variants: treeSnapshot(tree) },
  });
  return row;
}

function drugNeedsExpiry(): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
    { path: "trackExpiry", message: "Medicines are tracked by batch and expiry" },
  ]);
}

/** What the audit log keeps of a product (imports reuse it for their update rows). */
export const productSnapshot = snapshot;

/** Whether a sale type fits a unit (CAT-04); imports check rows with it before writing. */
export function saleTypeFitsUnit(saleType: SaleType, unit: UnitRow): boolean {
  return (saleType === "piece") !== unit.allowsFraction;
}

export async function update(
  context: AuthedContext,
  id: string,
  body: UpdateProductInput,
): Promise<ProductDto> {
  const changes = changesOf(body);
  if (changes.slug !== undefined && (await productsRepository.isSlugTaken(db, changes.slug, id))) {
    throw duplicateError("slug", "Another product already uses this slug");
  }
  try {
    await db.transaction(async (tx) => {
      const current = await lockProduct(tx, id);
      assertFresh(current, body.ifUnmodifiedSince, "product");
      if (changes.categoryId !== undefined && changes.categoryId !== current.categoryId) {
        await useActiveCategory(tx, changes.categoryId, "categoryId");
      }
      if (changes.brandId && changes.brandId !== current.brandId) {
        await useActiveBrand(tx, changes.brandId, "brandId");
      }
      if (changes.trackSerial === true && current.saleType !== "piece") {
        throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
          {
            path: "trackSerial",
            message: "Only products sold by the piece can carry serial numbers",
          },
        ]);
      }
      if (
        changes.trackExpiry !== undefined &&
        changes.trackExpiry !== current.trackExpiry &&
        (await productsRepository.hasStock(tx, id))
      ) {
        throw ruleError(
          BUSINESS_RULES.TRACK_EXPIRY_LOCKED,
          "Expiry tracking cannot change while the product has stock",
          { field: "trackExpiry" },
        );
      }
      const vatChanges =
        (changes.vatRateBp !== undefined && changes.vatRateBp !== current.vatRateBp) ||
        (changes.vatExempt !== undefined && changes.vatExempt !== current.vatExempt);
      if (vatChanges && (await getSetting("sales.vatRateApproval", undefined, tx))) {
        throw ruleError(
          BUSINESS_RULES.VAT_RATE_APPROVAL,
          "A VAT-rate change needs a VAT officer and a finance head; ask for one instead",
          { field: changes.vatRateBp !== undefined ? "vatRateBp" : "vatExempt" },
        );
      }
      const { searchAliases, drug, ...fieldChanges } = changes;
      const drugAfter = drug === undefined ? drugOf(current) : drug;
      if (drugAfter && !(fieldChanges.trackExpiry ?? current.trackExpiry)) throw drugNeedsExpiry();
      const now = new Date();
      const aliasesBefore = (await productsRepository.aliasesOf(tx, [id])).get(id) ?? [];
      if (searchAliases !== undefined) {
        await productsRepository.replaceAliases(
          tx,
          id,
          searchAliases.map((alias) => ({ id: newId(), alias })),
          now,
        );
      }
      const updated = await productsRepository.updateProduct(tx, id, {
        ...fieldChanges,
        ...(drug === undefined ? {} : drugColumns(drug)),
        updatedAt: now,
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "product.updated",
        entityType: "product",
        entityId: id,
        branchId: null,
        before: { ...snapshot(current), searchAliases: aliasesBefore },
        after: { ...snapshot(updated), searchAliases: searchAliases ?? aliasesBefore },
      });
    });
  } catch (error) {
    mapUniqueViolation(error);
  }
  return get(context, id);
}

/**
 * CAT-13: active, discontinued (no more purchasing) or blocked (no selling), with the reason.
 * The status of the product applies to all its SKUs; a single SKU can be stricter.
 */
export async function setStatus(
  context: AuthedContext,
  id: string,
  body: { status: ProductStatus; reason: string },
): Promise<ProductDto> {
  await db.transaction(async (tx) => {
    const current = await lockProduct(tx, id);
    if (current.status === body.status) return;
    const now = new Date();
    await productsRepository.updateProduct(tx, id, {
      status: body.status,
      statusReason: body.reason,
      statusChangedAt: now,
      statusChangedBy: context.actor.id,
      updatedAt: now,
      updatedBy: context.actor.id,
    });
    await audit.record(tx, context, {
      action: "product.status_changed",
      entityType: "product",
      entityId: id,
      branchId: null,
      before: { status: current.status, statusReason: current.statusReason },
      after: { status: body.status, statusReason: body.reason },
      reason: body.reason,
    });
  });
  return get(context, id);
}

/** Adds a SKU to a product (CAT-02). Idempotent on the variant `id`. */
export async function addVariant(
  context: AuthedContext,
  productId: string,
  body: VariantInput,
): Promise<{ variant: VariantDto; created: boolean }> {
  const product = await productsRepository.findProduct(db, productId);
  if (!product) throw notFound("Product");
  const existing = await variantsRepository.findVariant(db, body.id);
  if (existing) {
    if (existing.productId !== productId || existing.name !== body.name) {
      throw conflictError(CONFLICT_REASONS.ID_MISMATCH, "A different SKU already has this id");
    }
    const [dto] = await variantDtos(context, [existing]);
    if (!dto) throw notFound("Variant");
    return { variant: dto, created: false };
  }
  if (body.mrpPaisa !== null && body.pricePaisa > body.mrpPaisa) {
    throw ruleError(BUSINESS_RULES.PRICE_ABOVE_MRP, "The price cannot be above the MRP", {
      field: "pricePaisa",
      pricePaisa: body.pricePaisa,
      mrpPaisa: body.mrpPaisa,
    });
  }
  const issues = variantListIssues([body], product.saleType);
  if (issues.length > 0) {
    throw new AppError(
      "VALIDATION_FAILED",
      "Check the highlighted fields",
      issues.map((issue) => ({
        // Paths are relative to the list (`variants.0.barcodes.1.code`); the body is one variant.
        path: issue.path.slice(2).map(String).join(".") || "barcodes",
        message: issue.message,
      })),
    );
  }

  try {
    await db.transaction(async (tx) => {
      const locked = await lockProduct(tx, productId);
      const siblings = await variantsRepository.variantsOfProducts(tx, [productId]);
      if (siblings.length >= MAX_VARIANTS_PER_PRODUCT) {
        throw new AppError("VALIDATION_FAILED", "Check the highlighted fields", [
          { path: "id", message: `A product has at most ${MAX_VARIANTS_PER_PRODUCT} variants` },
        ]);
      }
      const now = new Date();
      if (body.isDefault) await variantsRepository.clearDefault(tx, productId, now);
      const tree = await insertVariantTree(tx, context, locked, [body], {
        pathOf: () => "",
        firstSortOrder: Math.max(-1, ...siblings.map((sibling) => sibling.sortOrder)) + 1,
        defaultIndex: body.isDefault || siblings.length === 0 ? 0 : -1,
      });
      await productsRepository.updateProduct(tx, productId, {
        updatedAt: now,
        updatedBy: context.actor.id,
      });
      const [snapshotOfNew] = treeSnapshot(tree);
      await audit.record(tx, context, {
        action: "variant.created",
        entityType: "variant",
        entityId: body.id,
        branchId: null,
        after: { productId, ...snapshotOfNew },
      });
    });
  } catch (error) {
    mapVariantUniqueViolation(error);
  }
  const created = await variantsRepository.findVariant(db, body.id);
  const [dto] = created ? await variantDtos(context, [created]) : [];
  if (!dto) throw notFound("Variant");
  return { variant: dto, created: true };
}
