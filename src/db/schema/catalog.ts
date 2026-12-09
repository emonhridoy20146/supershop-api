import {
  BARCODE_KINDS,
  PRICE_CHANGE_STATUSES,
  PRODUCT_STATUSES,
  SALE_TYPES,
  RESTRICTED_CLASSES,
  STORAGE_CONDITIONS,
  DRUG_CLASSES,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  smallint,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import {
  createdAt,
  id,
  milliColumn,
  paisaColumn,
  restrict,
  syncVersion,
  timestamptz,
  updatedAt,
} from "./columns";
import { files } from "./files";
import { branches, regions } from "./org";
import { users } from "./users";

export const saleType = pgEnum("sale_type", SALE_TYPES);
export const productStatus = pgEnum("product_status", PRODUCT_STATUSES);
export const barcodeKind = pgEnum("barcode_kind", BARCODE_KINDS);
export const storageCondition = pgEnum("storage_condition", STORAGE_CONDITIONS);
export const restrictedClass = pgEnum("restricted_class", RESTRICTED_CLASSES);
export const drugClass = pgEnum("drug_class", DRUG_CLASSES);
export const priceChangeStatus = pgEnum("price_change_status", PRICE_CHANGE_STATUSES);

/** Units of measure (CAT-01). Seeded in phase 1; managed from the catalog since phase 2. */
export const units = pgTable(
  "units",
  {
    id: id(),
    code: text().notNull().unique("units_code_uq"),
    name: text().notNull(),
    allowsFraction: boolean().notNull(),
    isActive: boolean().notNull().default(true),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("units_created_by_idx").on(t.createdBy),
    index("units_updated_by_idx").on(t.updatedBy),
    check("units_code_ck", sql`${t.code} ~ '^[a-z]{1,8}$'`),
  ],
);

/** Category tree, at most three levels deep (CAT-01). Names are unique among siblings. */
export const categories = pgTable(
  "categories",
  {
    id: id(),
    parentId: uuid().references((): AnyPgColumn => categories.id, restrict),
    name: text().notNull(),
    slug: text().notNull().unique("categories_slug_uq"),
    depth: smallint().notNull(),
    sortOrder: integer().notNull().default(0),
    imageFileId: uuid().references(() => files.id, restrict),
    /** CUS-03: earns no loyalty points (applies to every category below it too). */
    pointsExcluded: boolean().notNull().default(false),
    /** PRC-17: promotions skip items of this category and its sub-categories. */
    promotionExcluded: boolean().notNull().default(false),
    isActive: boolean().notNull().default(true),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    uniqueIndex("categories_parent_name_uq").on(
      sql`coalesce(${t.parentId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
      sql`lower(${t.name})`,
    ),
    index("categories_parent_id_idx").on(t.parentId),
    index("categories_image_file_id_idx").on(t.imageFileId),
    index("categories_created_by_idx").on(t.createdBy),
    index("categories_updated_by_idx").on(t.updatedBy),
    check("categories_depth_ck", sql`${t.depth} between 1 and 3`),
    check("categories_root_depth_ck", sql`(${t.parentId} is null) = (${t.depth} = 1)`),
    check("categories_not_own_parent_ck", sql`${t.parentId} is distinct from ${t.id}`),
    check("categories_slug_ck", sql`${t.slug} ~ '^[a-z0-9]+(-[a-z0-9]+)*$'`),
    check("categories_sort_order_ck", sql`${t.sortOrder} >= 0`),
  ],
);

export const brands = pgTable(
  "brands",
  {
    id: id(),
    name: text().notNull(),
    isActive: boolean().notNull().default(true),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    uniqueIndex("brands_name_lower_uq").on(sql`lower(${t.name})`),
    index("brands_created_by_idx").on(t.createdBy),
    index("brands_updated_by_idx").on(t.updatedBy),
  ],
);

/** The product family; each sellable SKU is a row of `variants` (CAT-02). */
export const products = pgTable(
  "products",
  {
    id: id(),
    name: text().notNull(),
    slug: text().notNull().unique("products_slug_uq"),
    categoryId: uuid()
      .notNull()
      .references(() => categories.id, restrict),
    brandId: uuid().references(() => brands.id, restrict),
    description: text(),
    baseUnitId: uuid()
      .notNull()
      .references(() => units.id, restrict),
    saleType: saleType().notNull(),
    vatRateBp: integer().notNull(),
    hsCode: text(),
    trackExpiry: boolean().notNull().default(false),
    shelfLifeDays: integer(),
    /** CAT-15 / WMS-11: every unit carries a serial or IMEI (task 6.5). */
    trackSerial: boolean().notNull().default(false),
    /** CAT-15: months of warranty a sale gives. */
    warrantyMonths: smallint(),
    status: productStatus().notNull().default("active"),
    statusReason: text(),
    statusChangedAt: timestamptz(),
    statusChangedBy: uuid().references(() => users.id, restrict),
    isOnline: boolean().notNull().default(false),
    // Compliance (CAT-16)
    bstiLicenceNo: text(),
    countryOfOrigin: text(),
    importer: text(),
    ingredients: text(),
    allergens: text(),
    storageCondition: storageCondition(),
    storageInstructions: text(),
    // CAT-19, CAT-20
    bfsaNo: text(),
    bfsaValidUntil: date({ mode: "string" }),
    restrictedClass: restrictedClass(),
    /** 7.X2 (D-162): optional Bangla name printed on repack and shelf labels (raster). */
    nameBn: text(),
    /** 7.X1 (D-161): medicine details; a drug is always expiry-tracked. */
    drugClass: drugClass(),
    genericName: text(),
    drugStrength: text(),
    dosageForm: text(),
    dgdaRegNo: text(),
    /** PRC-17: promotions skip this product. */
    promotionExcluded: boolean().notNull().default(false),
    /** VAT-17: exempt supply, distinct from a 0 % rate. */
    vatExempt: boolean().notNull().default(false),
    /** CAT-23 (D-190): false = never shipped by courier. */
    courierSafe: boolean().notNull().default(true),
    /** CAT-23: liquid / glass packaging (`COURIER_HAZARDS`). */
    courierHazards: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("products_name_trgm_idx").using("gin", sql`${t.name} gin_trgm_ops`),
    index("products_category_id_idx").on(t.categoryId),
    index("products_brand_id_idx").on(t.brandId),
    index("products_base_unit_id_idx").on(t.baseUnitId),
    index("products_status_changed_by_idx").on(t.statusChangedBy),
    index("products_created_by_idx").on(t.createdBy),
    index("products_updated_by_idx").on(t.updatedBy),
    check("products_slug_ck", sql`${t.slug} ~ '^[a-z0-9]+(-[a-z0-9]+)*$'`),
    check("products_vat_rate_ck", sql`${t.vatRateBp} between 0 and 10000`),
    check(
      "products_courier_hazards_ck",
      sql`${t.courierHazards} <@ array['liquid', 'glass']::text[]`,
    ),
    check("products_hs_code_ck", sql`${t.hsCode} ~ '^[0-9]{4,10}$'`),
    check("products_shelf_life_ck", sql`${t.shelfLifeDays} between 1 and 3650`),
    check("products_warranty_ck", sql`${t.warrantyMonths} between 1 and 120`),
    check("products_serial_piece_ck", sql`not ${t.trackSerial} or ${t.saleType} = 'piece'`),
    check("products_country_ck", sql`${t.countryOfOrigin} ~ '^[A-Z]{2}$'`),
    check(
      "products_drug_ck",
      sql`(${t.drugClass} is null) = (${t.genericName} is null) and (${t.drugClass} is null or ${t.trackExpiry})`,
    ),
  ],
);

/** The sellable SKU. Prices include VAT and never exceed the MRP (docs/07 §3; MRP optional, D-043). */
export const variants = pgTable(
  "variants",
  {
    id: id(),
    productId: uuid()
      .notNull()
      .references(() => products.id, restrict),
    sku: text().notNull().unique("variants_sku_uq"),
    name: text().notNull(),
    attributes: jsonb().$type<Record<string, string>>().notNull().default({}),
    mrpPaisa: paisaColumn(),
    pricePaisa: paisaColumn().notNull(),
    isDefault: boolean().notNull().default(false),
    status: productStatus().notNull().default("active"),
    sortOrder: integer().notNull().default(0),
    /** CAT-06: five-digit code printed on scale labels (weight or price embedded). */
    scaleCode: text(),
    /** Units inside one sold unit, e.g. cigarettes per pack (CAT-21). */
    contentCount: integer(),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    uniqueIndex("variants_scale_code_uq").on(t.scaleCode),
    check("variants_scale_code_ck", sql`${t.scaleCode} ~ '^[0-9]{5}$'`),
    check("variants_content_count_ck", sql`${t.contentCount} between 1 and 10000`),
    uniqueIndex("variants_product_default_uq")
      .on(t.productId)
      .where(sql`${t.isDefault}`),
    index("variants_name_trgm_idx").using("gin", sql`${t.name} gin_trgm_ops`),
    index("variants_sku_trgm_idx").using("gin", sql`${t.sku} gin_trgm_ops`),
    index("variants_product_id_idx").on(t.productId),
    index("variants_created_by_idx").on(t.createdBy),
    index("variants_updated_by_idx").on(t.updatedBy),
    check("variants_sku_ck", sql`${t.sku} ~ '^[A-Z0-9][A-Z0-9._-]{1,39}$'`),
    check("variants_price_ck", sql`${t.pricePaisa} >= 0`),
    check("variants_mrp_ck", sql`${t.mrpPaisa} > 0`),
    check("variants_price_mrp_ck", sql`${t.mrpPaisa} is null or ${t.pricePaisa} <= ${t.mrpPaisa}`),
    check("variants_sort_order_ck", sql`${t.sortOrder} >= 0`),
  ],
);

/** Pack units: buy by the carton, sell by the piece (CAT-05). `factor_milli` base units per pack. */
export const variantPacks = pgTable(
  "variant_packs",
  {
    id: id(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    unitId: uuid()
      .notNull()
      .references(() => units.id, restrict),
    factorMilli: milliColumn().notNull(),
    isPurchaseDefault: boolean().notNull().default(false),
    isActive: boolean().notNull().default(true),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("variant_packs_variant_unit_factor_uq").on(t.variantId, t.unitId, t.factorMilli),
    uniqueIndex("variant_packs_purchase_default_uq")
      .on(t.variantId)
      .where(sql`${t.isPurchaseDefault} and ${t.isActive}`),
    index("variant_packs_unit_id_idx").on(t.unitId),
    index("variant_packs_created_by_idx").on(t.createdBy),
    index("variant_packs_updated_by_idx").on(t.updatedBy),
    check("variant_packs_factor_ck", sql`${t.factorMilli} >= 2`),
  ],
);

/** Barcodes of a SKU (CAT-03). A pack barcode sells `pack_qty_milli` base units per scan. */
export const barcodes = pgTable(
  "barcodes",
  {
    id: id(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    code: text().notNull(),
    kind: barcodeKind().notNull(),
    packQtyMilli: milliColumn().notNull().default(1000),
    packId: uuid().references(() => variantPacks.id, restrict),
    isPrimary: boolean().notNull().default(false),
    isActive: boolean().notNull().default(true),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    uniqueIndex("barcodes_code_active_uq")
      .on(t.code)
      .where(sql`${t.isActive}`),
    uniqueIndex("barcodes_variant_primary_uq")
      .on(t.variantId)
      .where(sql`${t.isPrimary} and ${t.isActive}`),
    index("barcodes_code_idx").on(t.code),
    index("barcodes_variant_id_idx").on(t.variantId),
    index("barcodes_pack_id_idx").on(t.packId),
    index("barcodes_created_by_idx").on(t.createdBy),
    index("barcodes_updated_by_idx").on(t.updatedBy),
    check("barcodes_code_ck", sql`${t.code} ~ '^[0-9A-Za-z.-]{4,40}$'`),
    check("barcodes_pack_qty_ck", sql`${t.packQtyMilli} > 0`),
  ],
);

/** Per-branch listing, price override and stock levels of a SKU (CAT-08, PRC-01). */
export const variantBranch = pgTable(
  "variant_branch",
  {
    id: id(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    pricePaisa: paisaColumn(),
    minQtyMilli: milliColumn(),
    maxQtyMilli: milliColumn(),
    reorderQtyMilli: milliColumn(),
    /** INV-11: the most the branch may hold by law (anti-hoarding); receipts above it are refused. */
    legalMaxQtyMilli: milliColumn(),
    isListed: boolean().notNull().default(true),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("variant_branch_variant_branch_uq").on(t.variantId, t.branchId),
    index("variant_branch_branch_id_idx").on(t.branchId),
    index("variant_branch_updated_by_idx").on(t.updatedBy),
    check("variant_branch_price_ck", sql`${t.pricePaisa} >= 0`),
    check(
      "variant_branch_levels_ck",
      sql`${t.minQtyMilli} >= 0 and ${t.maxQtyMilli} >= 0 and ${t.reorderQtyMilli} >= 0`,
    ),
    check(
      "variant_branch_min_max_ck",
      sql`${t.minQtyMilli} is null or ${t.maxQtyMilli} is null or ${t.maxQtyMilli} >= ${t.minQtyMilli}`,
    ),
    check("variant_branch_legal_max_ck", sql`${t.legalMaxQtyMilli} >= 0`),
  ],
);

/** Search synonyms and transliterated names of a product (CAT-26), e.g. "alu" for potato. */
export const productAliases = pgTable(
  "product_aliases",
  {
    id: id(),
    productId: uuid()
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    alias: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("product_aliases_product_alias_uq").on(t.productId, sql`lower(${t.alias})`),
    index("product_aliases_alias_trgm_idx").using("gin", sql`${t.alias} gin_trgm_ops`),
  ],
);

/** Product photos (CAT-07): public WebP files, ordered. */
export const productImages = pgTable(
  "product_images",
  {
    id: id(),
    productId: uuid()
      .notNull()
      .references(() => products.id, restrict),
    fileId: uuid()
      .notNull()
      .references(() => files.id, restrict),
    sortOrder: integer().notNull().default(0),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("product_images_file_id_uq").on(t.fileId),
    index("product_images_product_id_idx").on(t.productId, t.sortOrder),
    index("product_images_created_by_idx").on(t.createdBy),
  ],
);

/**
 * Price history and schedule (PRC-01, PRC-02). `branch_id` null = base price; a null new price
 * removes a branch override. Rows are never deleted; a scheduled change can be cancelled.
 */
/** Zone prices over regions (PRC-12): a group's price applies in the branches of its regions. */
export const priceGroups = pgTable(
  "price_groups",
  {
    id: id(),
    code: text().notNull().unique("price_groups_code_uq"),
    name: text().notNull(),
    isActive: boolean().notNull().default(true),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    uniqueIndex("price_groups_name_lower_uq").on(sql`lower(${t.name})`),
    index("price_groups_created_by_idx").on(t.createdBy),
    index("price_groups_updated_by_idx").on(t.updatedBy),
    check("price_groups_code_ck", sql`${t.code} ~ '^[A-Z0-9]{2,8}$'`),
  ],
);

/** Each region belongs to at most one price group; sub-regions inherit it. */
export const priceGroupRegions = pgTable(
  "price_group_regions",
  {
    id: id(),
    priceGroupId: uuid()
      .notNull()
      .references(() => priceGroups.id, restrict),
    regionId: uuid()
      .notNull()
      .references(() => regions.id, restrict)
      .unique("price_group_regions_region_uq"),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("price_group_regions_group_idx").on(t.priceGroupId),
    index("price_group_regions_created_by_idx").on(t.createdBy),
  ],
);

/** A group's price of a SKU; null = no group price (rows stay, so terminals see the removal). */
export const priceGroupPrices = pgTable(
  "price_group_prices",
  {
    id: id(),
    priceGroupId: uuid()
      .notNull()
      .references(() => priceGroups.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    pricePaisa: paisaColumn(),
    syncVersion: syncVersion(),
    updatedAt: updatedAt(),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("price_group_prices_group_variant_uq").on(t.priceGroupId, t.variantId),
    index("price_group_prices_variant_id_idx").on(t.variantId),
    index("price_group_prices_updated_by_idx").on(t.updatedBy),
    check("price_group_prices_price_ck", sql`${t.pricePaisa} >= 0`),
  ],
);

export const priceChanges = pgTable(
  "price_changes",
  {
    id: id(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    branchId: uuid().references(() => branches.id, restrict),
    priceGroupId: uuid().references(() => priceGroups.id, restrict),
    oldPricePaisa: paisaColumn(),
    newPricePaisa: paisaColumn(),
    effectiveAt: timestamptz().notNull(),
    status: priceChangeStatus().notNull(),
    appliedAt: timestamptz(),
    reason: text(),
    /** PUR-14 (D-193): a near-expiry markdown (PRC-09); order proposals learn from it. */
    isMarkdown: boolean().notNull().default(false),
    failureReason: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    cancelledBy: uuid().references(() => users.id, restrict),
    cancelledAt: timestamptz(),
    /** AUTH-16 (D-188): the second person who approved or rejected the change. */
    approvedBy: uuid().references(() => users.id, restrict),
    approvedAt: timestamptz(),
    rejectedBy: uuid().references(() => users.id, restrict),
    rejectedAt: timestamptz(),
    rejectReason: text(),
  },
  (t) => [
    index("price_changes_approved_by_idx").on(t.approvedBy),
    index("price_changes_rejected_by_idx").on(t.rejectedBy),
    check(
      "price_changes_rejected_ck",
      sql`(${t.status}::text = 'rejected') = (${t.rejectedBy} is not null and ${t.rejectedAt} is not null and ${t.rejectReason} is not null)`,
    ),
    check(
      "price_changes_maker_checker_ck",
      sql`${t.approvedBy} is null or ${t.approvedBy} is distinct from ${t.createdBy}`,
    ),
    index("price_changes_variant_idx").on(t.variantId, t.effectiveAt),
    index("price_changes_due_idx")
      .on(t.effectiveAt)
      .where(sql`${t.status} = 'scheduled'`),
    index("price_changes_branch_id_idx").on(t.branchId),
    index("price_changes_price_group_id_idx").on(t.priceGroupId),
    check("price_changes_one_target_ck", sql`${t.branchId} is null or ${t.priceGroupId} is null`),
    index("price_changes_created_by_idx").on(t.createdBy),
    index("price_changes_cancelled_by_idx").on(t.cancelledBy),
    check("price_changes_price_ck", sql`${t.newPricePaisa} >= 0 and ${t.oldPricePaisa} >= 0`),
    check(
      "price_changes_base_price_ck",
      sql`${t.branchId} is not null or ${t.priceGroupId} is not null or ${t.newPricePaisa} is not null`,
    ),
    check(
      "price_changes_applied_ck",
      sql`(${t.status} = 'applied') = (${t.appliedAt} is not null)`,
    ),
  ],
);
