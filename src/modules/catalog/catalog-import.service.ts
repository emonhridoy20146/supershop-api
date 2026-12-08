/**
 * Product import (CAT-11): plans what a file of product rows does to the catalog, and writes the
 * plan. Planning only reads, so the preview and the commit run the same checks; the commit plans
 * again inside its transaction, under the import and product locks, and then writes.
 *
 * - A row with an existing SKU updates that SKU and its product. Other rows are grouped by product
 *   name and category into products; a group joins the one existing product of that name in that
 *   category, else it becomes a new product.
 * - Missing categories and brands are created, but only for users who may manage them.
 * - Prices of existing SKUs change through the price-change service (history, MRP guard, audit),
 *   which needs `product.price.update`; new SKUs get their first price directly (D-048).
 * - The unit and sale type of an existing product never change; expiry tracking only without stock.
 * - Barcodes in the file are added to the SKU; barcodes missing from the file are kept.
 */
import {
  CONFLICT_REASONS,
  formatPercentBp,
  formatTakaPlain,
  MAX_VARIANTS_PER_PRODUCT,
  MILLI,
  milliQty,
  paisa,
  type ImportRowError,
  type RestrictedClass,
  type SaleType,
  type StorageCondition,
  type VariantInput,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import { conflictError } from "../../lib/errors";
import { newId } from "../../lib/ids";
import type { Actor, AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { applyNowInTransaction } from "../pricing/price-changes.service";
import { groupPriceAbove } from "../pricing/price-groups.service";
import * as brandsRepository from "./brands.repository";
import type { BrandRow } from "./brands.repository";
import { categoryMap } from "./categories.service";
import * as categoriesRepository from "./categories.repository";
import type { CategoryRow } from "./categories.repository";
import { uniqueSlug } from "./common";
import { insertProductTree, productSnapshot, saleTypeFitsUnit } from "./products.service";
import * as productsRepository from "./products.repository";
import type { ProductRow } from "./products.repository";
import * as unitsRepository from "./units.repository";
import type { UnitRow } from "./units.repository";
import { barcodeKindOf, generatedSku, insertVariantTree, treeSnapshot } from "./variant-writer";
import * as variantsRepository from "./variants.repository";
import type { VariantRow } from "./variants.repository";

/** A product row of an import file, as `imports/rows.ts` parses it. */
export interface ProductRowInput {
  readonly rowNo: number;
  readonly sku: string | null;
  readonly productName: string;
  readonly variantName: string | null;
  readonly categoryPath: readonly string[];
  readonly brand?: string | null;
  readonly unitCode: string;
  readonly saleType?: SaleType | null;
  readonly vatRateBp?: number | null;
  readonly mrpPaisa?: number | null;
  readonly pricePaisa: number;
  readonly barcodes?: readonly string[];
  readonly trackExpiry?: boolean | null;
  readonly shelfLifeDays?: number | null;
  readonly hsCode?: string | null;
  readonly isOnline?: boolean | null;
  readonly countryOfOrigin?: string | null;
  readonly bstiLicenceNo?: string | null;
  readonly storageCondition?: StorageCondition | null;
  readonly bfsaNo?: string | null;
  readonly bfsaValidUntil?: string | null;
  readonly restrictedClass?: RestrictedClass | null;
  readonly searchAliases?: readonly string[];
}

/** A category or brand: an existing id, or one the import creates. */
type Ref = { readonly id: string; readonly created: boolean };

interface PlannedCategory {
  readonly id: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly depth: number;
}

interface ProductFields {
  readonly categoryId: string;
  readonly brandId: string | null;
  readonly vatRateBp: number;
  readonly hsCode: string | null;
  readonly trackExpiry: boolean;
  readonly shelfLifeDays: number | null;
  readonly isOnline: boolean;
  readonly countryOfOrigin: string | null;
  readonly bstiLicenceNo: string | null;
  readonly storageCondition: StorageCondition | null;
  readonly bfsaNo: string | null;
  readonly bfsaValidUntil: string | null;
  readonly restrictedClass: RestrictedClass | null;
}

interface NewProduct {
  readonly id: string;
  readonly name: string;
  readonly baseUnitId: string;
  readonly saleType: SaleType;
  readonly fields: ProductFields;
  readonly searchAliases: readonly string[];
  readonly variants: VariantInput[];
}

interface VariantUpdate {
  readonly variant: VariantRow;
  readonly name: string | undefined;
  readonly mrpPaisa: number | null | undefined;
  readonly pricePaisa: number | undefined;
  readonly addBarcodes: readonly string[];
}

type FieldChanges = { -readonly [K in keyof ProductFields]?: ProductFields[K] } & { name?: string };

interface ProductUpdate {
  readonly product: ProductRow;
  readonly changes: FieldChanges;
  /** Replaces the search words when the file has the column and they differ. */
  readonly searchAliases: readonly string[] | undefined;
  readonly newVariants: VariantInput[];
  readonly variantUpdates: VariantUpdate[];
}

export interface ProductImportPlan {
  readonly errors: ImportRowError[];
  /** Rows that pass every check (the ones a commit writes). */
  readonly validRows: number;
  readonly summary: Record<string, number>;
  readonly categories: readonly PlannedCategory[];
  readonly brands: readonly { readonly id: string; readonly name: string }[];
  readonly creates: readonly NewProduct[];
  readonly updates: readonly ProductUpdate[];
}

const lower = (text: string) => text.toLowerCase();
const pathKey = (path: readonly string[]) => path.map(lower).join(" > ");

/** Unit codes that measure volume; other fractional units are sold by weight unless the file says. */
const VOLUME_UNITS = new Set(["l", "ml"]);

function defaultSaleType(unit: UnitRow): SaleType {
  if (!unit.allowsFraction) return "piece";
  return VOLUME_UNITS.has(unit.code) ? "volume" : "weight";
}

class Problems {
  readonly errors: ImportRowError[] = [];
  readonly failed = new Set<number>();
  add(rowNo: number, column: string | null, message: string): void {
    this.errors.push({ row: rowNo, column, message });
    this.failed.add(rowNo);
  }
  ok(rowNo: number): boolean {
    return !this.failed.has(rowNo);
  }
}

/** The path of every category, by its lower-cased "A > B > C" key. */
function categoryPaths(map: ReadonlyMap<string, CategoryRow>): Map<string, CategoryRow> {
  const byPath = new Map<string, CategoryRow>();
  for (const row of map.values()) {
    const names: string[] = [];
    let current: CategoryRow | undefined = row;
    for (let guard = 0; current && guard < 10; guard += 1) {
      names.unshift(current.name);
      current = current.parentId ? map.get(current.parentId) : undefined;
    }
    byPath.set(pathKey(names), row);
  }
  return byPath;
}

/**
 * Serialises imports and SKU generation, and locks the products whose SKUs the rows name, so a
 * commit plans and writes against rows nobody else changes meanwhile.
 */
export async function lockForImport(tx: Tx, rows: readonly ProductRowInput[]): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('supershop.catalog.import'))`);
  await variantsRepository.lockCodeGeneration(tx);
  const skus = rows.flatMap((row) => (row.sku ? [row.sku] : []));
  const found = await variantsRepository.variantsBySku(tx, skus);
  await productsRepository.lockProducts(
    tx,
    found.map((variant) => variant.productId),
  );
}

/** Plans an import of product rows. Reads only; `actor` decides what may be created or changed. */
export async function planProductImport(
  database: DbOrTx,
  actor: Actor,
  rows: readonly ProductRowInput[],
  options: {
    readonly defaultVatRateBp: number;
    /** AUTH-16 (D-189): VAT rates of existing products change only through joint approval. */
    readonly vatRateApproval: boolean;
  },
): Promise<ProductImportPlan> {
  const problems = new Problems();
  const may = (permission: Parameters<Actor["permissions"]["has"]>[0]) =>
    actor.permissions.has(permission);

  // Units.
  const units = new Map(
    (await unitsRepository.allUnits(database)).map((unit) => [unit.code, unit]),
  );
  const unitOf = new Map<number, UnitRow>();
  for (const row of rows) {
    const unit = units.get(row.unitCode);
    if (!unit) problems.add(row.rowNo, "unit", `There is no unit with the code ${row.unitCode}`);
    else if (!unit.isActive)
      problems.add(row.rowNo, "unit", `The unit ${unit.code} is deactivated`);
    else unitOf.set(row.rowNo, unit);
  }

  // Categories: existing paths by key; missing levels are planned, parents first.
  const existingCategories = categoryPaths(await categoryMap(database));
  const plannedCategories = new Map<string, PlannedCategory>();
  const categoryOf = new Map<number, Ref>();
  for (const row of rows) {
    let parentId: string | null = null;
    let ref: Ref | null = null;
    for (let depth = 1; depth <= row.categoryPath.length; depth += 1) {
      const key = pathKey(row.categoryPath.slice(0, depth));
      const name = row.categoryPath[depth - 1] ?? "";
      const existing = existingCategories.get(key);
      if (existing) {
        if (!existing.isActive) {
          problems.add(row.rowNo, "category", `The category ${existing.name} is deactivated`);
          ref = null;
          break;
        }
        ref = { id: existing.id, created: false };
        parentId = existing.id;
        continue;
      }
      if (!may("category.manage")) {
        problems.add(
          row.rowNo,
          "category",
          `There is no category ${row.categoryPath.slice(0, depth).join(" > ")}, and you may not create categories`,
        );
        ref = null;
        break;
      }
      let planned = plannedCategories.get(key);
      if (!planned) {
        planned = { id: newId(), name, parentId, depth };
        plannedCategories.set(key, planned);
      }
      ref = { id: planned.id, created: true };
      parentId = planned.id;
    }
    if (ref) categoryOf.set(row.rowNo, ref);
  }

  // Brands.
  const brandNames = rows.flatMap((row) => (row.brand ? [row.brand] : []));
  const existingBrands = new Map(
    (await brandsRepository.brandsNamed(database, brandNames)).map((brand): [string, BrandRow] => [
      lower(brand.name),
      brand,
    ]),
  );
  const plannedBrands = new Map<string, { id: string; name: string }>();
  const brandOf = new Map<number, Ref | null>();
  for (const row of rows) {
    if (row.brand === undefined) continue;
    if (row.brand === null) {
      brandOf.set(row.rowNo, null);
      continue;
    }
    const existing = existingBrands.get(lower(row.brand));
    if (existing) {
      if (!existing.isActive) {
        problems.add(row.rowNo, "brand", `The brand ${existing.name} is deactivated`);
      } else brandOf.set(row.rowNo, { id: existing.id, created: false });
      continue;
    }
    if (!may("brand.manage")) {
      problems.add(
        row.rowNo,
        "brand",
        `There is no brand ${row.brand}, and you may not create brands`,
      );
      continue;
    }
    let planned = plannedBrands.get(lower(row.brand));
    if (!planned) {
      planned = { id: newId(), name: row.brand };
      plannedBrands.set(lower(row.brand), planned);
    }
    brandOf.set(row.rowNo, { id: planned.id, created: true });
  }

  // SKUs: once per file; existing ones are updated.
  const seenSkus = new Map<string, number>();
  for (const row of rows) {
    if (!row.sku) continue;
    const first = seenSkus.get(row.sku);
    if (first !== undefined) {
      problems.add(row.rowNo, "sku", `The SKU ${row.sku} is also on row ${first}`);
    } else seenSkus.set(row.sku, row.rowNo);
  }
  const existingVariants = new Map(
    (await variantsRepository.variantsBySku(database, [...seenSkus.keys()])).map(
      (variant): [string, VariantRow] => [variant.sku, variant],
    ),
  );
  const existingProducts = new Map(
    (
      await productsRepository.findProducts(
        database,
        [...existingVariants.values()].map((variant) => variant.productId),
      )
    ).map((product): [string, ProductRow] => [product.id, product]),
  );
  const variantOfRow = (row: ProductRowInput) =>
    row.sku ? existingVariants.get(row.sku) : undefined;

  // Barcodes: once per file, and not on another SKU.
  const seenCodes = new Map<string, number>();
  for (const row of rows) {
    for (const code of row.barcodes ?? []) {
      const first = seenCodes.get(code);
      if (first !== undefined && first !== row.rowNo) {
        problems.add(row.rowNo, "barcodes", `The barcode ${code} is also on row ${first}`);
      } else seenCodes.set(code, row.rowNo);
    }
  }
  const owners = await variantsRepository.activeBarcodesByCode(database, [...seenCodes.keys()]);
  const ownerSkus = new Map(
    (
      await variantsRepository.findVariants(
        database,
        owners.map((owner) => owner.variantId),
      )
    ).map((variant) => [variant.id, variant.sku]),
  );
  const ownerOf = new Map(owners.map((owner) => [owner.code, owner.variantId]));
  for (const row of rows) {
    const own = variantOfRow(row)?.id;
    for (const code of row.barcodes ?? []) {
      const owner = ownerOf.get(code);
      if (owner && owner !== own) {
        problems.add(
          row.rowNo,
          "barcodes",
          `The barcode ${code} belongs to SKU ${ownerSkus.get(owner) ?? "another product"}`,
        );
      }
    }
  }

  // Groups: existing products by their SKUs, new ones by name and category.
  const groups = new Map<string, ProductRowInput[]>();
  const addTo = (key: string, row: ProductRowInput) => {
    const list = groups.get(key);
    if (list) list.push(row);
    else groups.set(key, [row]);
  };
  const named: { key: string; name: string; categoryId: string }[] = [];
  for (const row of rows) {
    if (!problems.ok(row.rowNo)) continue;
    const variant = variantOfRow(row);
    if (variant) {
      addTo(`p:${variant.productId}`, row);
      continue;
    }
    const key = `n:${lower(row.productName)}|${pathKey(row.categoryPath)}`;
    const category = categoryOf.get(row.rowNo);
    if (!groups.has(key) && category && !category.created) {
      named.push({ key, name: row.productName, categoryId: category.id });
    }
    addTo(key, row);
  }
  // A group of new rows joins the one existing product of that name in that category.
  const sameName = await productsRepository.productsNamed(database, named);
  for (const { key, name, categoryId } of named) {
    const matches = sameName.filter(
      (product) => product.categoryId === categoryId && lower(product.name) === lower(name),
    );
    const groupRows = groups.get(key) ?? [];
    if (matches.length > 1) {
      for (const row of groupRows) {
        problems.add(
          row.rowNo,
          "product_name",
          `Several products are called ${name} in this category; give the SKU of the one to change`,
        );
      }
      groups.delete(key);
      continue;
    }
    const [match] = matches;
    if (!match) continue;
    existingProducts.set(match.id, match);
    groups.delete(key);
    for (const row of groupRows) addTo(`p:${match.id}`, row);
  }

  // Product-level values of a group must agree; the first valid row sets them.
  const productLevel = (row: ProductRowInput) => {
    const unit = unitOf.get(row.rowNo);
    return {
      product_name: row.productName,
      category: pathKey(row.categoryPath),
      brand: row.brand === undefined ? undefined : row.brand === null ? null : lower(row.brand),
      unit: row.unitCode,
      sale_type: row.saleType ?? (unit ? defaultSaleType(unit) : null),
      vat_rate: row.vatRateBp,
      track_expiry: row.trackExpiry,
      shelf_life_days: row.shelfLifeDays,
      hs_code: row.hsCode,
      online: row.isOnline,
      country_of_origin: row.countryOfOrigin,
      bsti_licence_no: row.bstiLicenceNo,
      storage_condition: row.storageCondition,
      bfsa_no: row.bfsaNo,
      bfsa_valid_until: row.bfsaValidUntil,
      restricted_class: row.restrictedClass,
      search_aliases: row.searchAliases?.map(lower).join("|"),
    };
  };
  for (const [key, groupRows] of groups) {
    const [first, ...others] = groupRows;
    if (!first) continue;
    const expected = productLevel(first);
    const kept = [first];
    for (const row of others) {
      const actual = productLevel(row);
      const column = (Object.keys(expected) as (keyof typeof expected)[]).find((field) =>
        // Existing products are renamed by the first row; letter case of names may differ.
        field === "product_name" && key.startsWith("n:")
          ? false
          : expected[field] !== actual[field],
      );
      if (column) {
        problems.add(
          row.rowNo,
          column,
          `Differs from row ${first.rowNo}, which describes the same product`,
        );
      } else kept.push(row);
    }
    groups.set(key, kept);
  }

  const creates: NewProduct[] = [];
  const updates: ProductUpdate[] = [];
  const priceAllowed = may("product.price.update");
  const variantOf = (row: ProductRowInput): VariantInput => ({
    id: newId(),
    ...(row.sku ? { sku: row.sku } : {}),
    name: row.variantName ?? row.productName,
    attributes: {},
    mrpPaisa: row.mrpPaisa === undefined || row.mrpPaisa === null ? null : paisa(row.mrpPaisa),
    pricePaisa: paisa(row.pricePaisa),
    isDefault: false,
    barcodes: (row.barcodes ?? []).map((code) => ({
      code,
      packQtyMilli: milliQty(MILLI),
      isPrimary: false,
    })),
    packs: [],
  });
  const fieldsOf = (row: ProductRowInput, category: Ref): ProductFields => {
    const brand = brandOf.get(row.rowNo);
    return {
      categoryId: category.id,
      brandId: brand ? brand.id : null,
      vatRateBp: row.vatRateBp ?? options.defaultVatRateBp,
      hsCode: row.hsCode ?? null,
      trackExpiry: row.trackExpiry ?? false,
      shelfLifeDays: row.shelfLifeDays ?? null,
      isOnline: row.isOnline ?? false,
      countryOfOrigin: row.countryOfOrigin ?? null,
      bstiLicenceNo: row.bstiLicenceNo ?? null,
      storageCondition: row.storageCondition ?? null,
      bfsaNo: row.bfsaNo ?? null,
      bfsaValidUntil: row.bfsaValidUntil ?? null,
      restrictedClass: row.restrictedClass ?? null,
    };
  };

  // New products.
  for (const [key, groupRows] of groups) {
    if (!key.startsWith("n:")) continue;
    const [first] = groupRows;
    const unit = first ? unitOf.get(first.rowNo) : undefined;
    const category = first ? categoryOf.get(first.rowNo) : undefined;
    if (!first || !unit || !category) continue;
    const saleType = first.saleType ?? defaultSaleType(unit);
    if (!saleTypeFitsUnit(saleType, unit)) {
      for (const row of groupRows) {
        problems.add(
          row.rowNo,
          "sale_type",
          saleType === "piece"
            ? `Goods sold by the piece need a counted unit; ${unit.code} takes fractions`
            : `Goods sold by ${saleType} need a unit that takes fractions; ${unit.code} does not`,
        );
      }
      continue;
    }
    const usable = groupRows.slice(0, MAX_VARIANTS_PER_PRODUCT);
    for (const row of groupRows.slice(MAX_VARIANTS_PER_PRODUCT)) {
      problems.add(row.rowNo, null, `A product has at most ${MAX_VARIANTS_PER_PRODUCT} variants`);
    }
    creates.push({
      id: newId(),
      name: first.productName,
      baseUnitId: unit.id,
      saleType,
      fields: fieldsOf(first, category),
      searchAliases: first.searchAliases ?? [],
      variants: usable.map(variantOf),
    });
  }

  // Existing products.
  const productIds = [...groups.keys()].flatMap((key) =>
    key.startsWith("p:") ? [key.slice(2)] : [],
  );
  const siblings = await variantsRepository.variantsOfProducts(database, productIds);
  const aliasesNow = await productsRepository.aliasesOf(database, productIds);
  const barcodesOfSkus = await variantsRepository.barcodesOf(
    database,
    [...existingVariants.values()].map((variant) => variant.id),
  );
  for (const productId of productIds) {
    const product = existingProducts.get(productId);
    const groupRows = groups.get(`p:${productId}`) ?? [];
    const [first] = groupRows;
    if (!product || !first) continue;
    const failAll = (column: string, message: string) => {
      for (const row of groupRows) problems.add(row.rowNo, column, message);
    };
    const unit = unitOf.get(first.rowNo);
    if (!unit || unit.id !== product.baseUnitId) {
      failAll("unit", "The unit of an existing product cannot change");
      continue;
    }
    if (first.saleType && first.saleType !== product.saleType) {
      failAll("sale_type", "The sale type of an existing product cannot change");
      continue;
    }
    const category = categoryOf.get(first.rowNo);
    if (!category) continue;
    const changes: FieldChanges = {};
    if (first.productName !== product.name) changes.name = first.productName;
    if (category.id !== product.categoryId) changes.categoryId = category.id;
    const brand = brandOf.get(first.rowNo);
    if (first.brand !== undefined && (brand?.id ?? null) !== product.brandId) {
      changes.brandId = brand?.id ?? null;
    }
    const vat =
      first.vatRateBp === undefined ? undefined : (first.vatRateBp ?? options.defaultVatRateBp);
    if (vat !== undefined && vat !== product.vatRateBp) {
      if (options.vatRateApproval) {
        failAll(
          "vat_rate",
          "A VAT-rate change needs a VAT officer and a finance head; ask for one on the product, or leave the rate as it is",
        );
        continue;
      }
      changes.vatRateBp = vat;
    }
    const optionalField = <K extends keyof ProductFields>(
      field: K,
      value: ProductFields[K] | undefined,
    ) => {
      if (value !== undefined && value !== product[field]) changes[field] = value;
    };
    optionalField("hsCode", first.hsCode === undefined ? undefined : (first.hsCode ?? null));
    optionalField(
      "trackExpiry",
      first.trackExpiry === undefined ? undefined : (first.trackExpiry ?? false),
    );
    optionalField(
      "shelfLifeDays",
      first.shelfLifeDays === undefined ? undefined : (first.shelfLifeDays ?? null),
    );
    optionalField("isOnline", first.isOnline === undefined ? undefined : (first.isOnline ?? false));
    optionalField(
      "countryOfOrigin",
      first.countryOfOrigin === undefined ? undefined : (first.countryOfOrigin ?? null),
    );
    optionalField(
      "bstiLicenceNo",
      first.bstiLicenceNo === undefined ? undefined : (first.bstiLicenceNo ?? null),
    );
    optionalField(
      "storageCondition",
      first.storageCondition === undefined ? undefined : (first.storageCondition ?? null),
    );
    optionalField("bfsaNo", first.bfsaNo === undefined ? undefined : (first.bfsaNo ?? null));
    optionalField(
      "bfsaValidUntil",
      first.bfsaValidUntil === undefined ? undefined : (first.bfsaValidUntil ?? null),
    );
    optionalField(
      "restrictedClass",
      first.restrictedClass === undefined ? undefined : (first.restrictedClass ?? null),
    );
    const currentAliases = aliasesNow.get(product.id) ?? [];
    const searchAliases =
      first.searchAliases !== undefined &&
      first.searchAliases.join("\u0000") !== currentAliases.join("\u0000")
        ? first.searchAliases
        : undefined;
    if (
      changes.trackExpiry !== undefined &&
      (await productsRepository.hasStock(database, product.id))
    ) {
      failAll("track_expiry", "Expiry tracking cannot change while the product has stock");
      continue;
    }

    const variantUpdates: VariantUpdate[] = [];
    const newVariants: VariantInput[] = [];
    const count = siblings.filter((sibling) => sibling.productId === product.id).length;
    for (const row of groupRows) {
      const variant = variantOfRow(row);
      if (!variant) {
        if (count + newVariants.length >= MAX_VARIANTS_PER_PRODUCT) {
          problems.add(
            row.rowNo,
            null,
            `A product has at most ${MAX_VARIANTS_PER_PRODUCT} variants`,
          );
        } else newVariants.push(variantOf(row));
        continue;
      }
      const name = row.variantName ?? row.productName;
      const mrpPaisa = row.mrpPaisa === undefined ? variant.mrpPaisa : row.mrpPaisa;
      if (row.pricePaisa !== variant.pricePaisa && !priceAllowed) {
        problems.add(
          row.rowNo,
          "price",
          "This changes the price, and you may not change prices; leave it as it is",
        );
        continue;
      }
      if (mrpPaisa !== null && row.pricePaisa > mrpPaisa) {
        problems.add(row.rowNo, "price", "The price cannot be above the MRP");
        continue;
      }
      if (mrpPaisa !== null && mrpPaisa !== variant.mrpPaisa) {
        const override =
          (await variantsRepository.overrideAbove(database, variant.id, mrpPaisa)) ??
          (await groupPriceAbove(database, variant.id, mrpPaisa));
        const scheduled = await variantsRepository.scheduledPriceAbove(
          database,
          variant.id,
          mrpPaisa,
        );
        if (override || scheduled) {
          problems.add(
            row.rowNo,
            "mrp",
            override
              ? "A branch or price group price of this SKU is above the new MRP; lower it first"
              : "A scheduled price of this SKU is above the new MRP; cancel or lower it first",
          );
          continue;
        }
      }
      const active = new Set(
        barcodesOfSkus
          .filter((barcode) => barcode.variantId === variant.id && barcode.isActive)
          .map((barcode) => barcode.code),
      );
      const addBarcodes = (row.barcodes ?? []).filter((code) => !active.has(code));
      variantUpdates.push({
        variant,
        name: name !== variant.name ? name : undefined,
        mrpPaisa: mrpPaisa !== variant.mrpPaisa ? mrpPaisa : undefined,
        pricePaisa: row.pricePaisa !== variant.pricePaisa ? row.pricePaisa : undefined,
        addBarcodes,
      });
    }
    updates.push({ product, changes, searchAliases, newVariants, variantUpdates });
  }

  // Only what the writable rows use is created.
  const usedCategories = new Set<string>();
  const markCategory = (id: string) => {
    for (const planned of plannedCategories.values()) {
      if (planned.id !== id) continue;
      usedCategories.add(id);
      if (planned.parentId) markCategory(planned.parentId);
    }
  };
  for (const create of creates) markCategory(create.fields.categoryId);
  for (const update of updates)
    if (update.changes.categoryId) markCategory(update.changes.categoryId);
  const usedBrands = new Set([
    ...creates.map((create) => create.fields.brandId),
    ...updates.map((update) => update.changes.brandId),
  ]);
  const categories = [...plannedCategories.values()]
    .filter((planned) => usedCategories.has(planned.id))
    .sort((a, b) => a.depth - b.depth);
  const brands = [...plannedBrands.values()].filter((brand) => usedBrands.has(brand.id));

  const variantUpdates = updates.flatMap((update) => update.variantUpdates);
  const changedVariants = variantUpdates.filter(
    (update) =>
      update.name !== undefined || update.mrpPaisa !== undefined || update.addBarcodes.length > 0,
  );
  const writable = rows.filter((row) => problems.ok(row.rowNo));
  return {
    errors: problems.errors.sort((a, b) => a.row - b.row),
    validRows: writable.length,
    summary: {
      productsCreated: creates.length,
      productsUpdated: updates.filter(
        (update) => Object.keys(update.changes).length > 0 || update.searchAliases !== undefined,
      ).length,
      variantsCreated:
        creates.reduce((sum, create) => sum + create.variants.length, 0) +
        updates.reduce((sum, update) => sum + update.newVariants.length, 0),
      variantsUpdated: changedVariants.length,
      pricesChanged: variantUpdates.filter((update) => update.pricePaisa !== undefined).length,
      barcodesAdded:
        creates.reduce(
          (sum, create) =>
            sum + create.variants.reduce((inner, variant) => inner + variant.barcodes.length, 0),
          0,
        ) +
        updates.reduce(
          (sum, update) =>
            sum +
            update.variantUpdates.reduce(
              (inner, variant) => inner + variant.addBarcodes.length,
              0,
            ) +
            update.newVariants.reduce((inner, variant) => inner + variant.barcodes.length, 0),
          0,
        ),
      categoriesCreated: categories.length,
      brandsCreated: brands.length,
      rowsUnchanged: variantUpdates.filter(
        (update) =>
          update.name === undefined &&
          update.mrpPaisa === undefined &&
          update.pricePaisa === undefined &&
          update.addBarcodes.length === 0,
      ).length,
    },
    categories,
    brands,
    creates,
    updates,
  };
}

/**
 * Writes a plan inside the caller's transaction (which holds `lockForImport`). Every write is
 * audited like the same change made by hand; price changes go through the price-change service.
 */
export async function applyProductImport(
  tx: Tx,
  context: AuthedContext,
  plan: ProductImportPlan,
  options: { readonly reason: string },
): Promise<void> {
  const now = new Date();
  const stamp = {
    createdAt: now,
    updatedAt: now,
    createdBy: context.actor.id,
    updatedBy: context.actor.id,
  };
  for (const category of plan.categories) {
    if (await categoriesRepository.isSiblingNameTaken(tx, category.parentId, category.name)) {
      throw conflictError(
        CONFLICT_REASONS.DUPLICATE,
        `A category ${category.name} was created meanwhile; preview the file again`,
      );
    }
    const slug = await uniqueSlug(category.name, "category", (candidate) =>
      categoriesRepository.isSlugTaken(tx, candidate),
    );
    const row = await categoriesRepository.insertCategory(tx, {
      id: category.id,
      name: category.name,
      slug,
      parentId: category.parentId,
      depth: category.depth,
      sortOrder: 0,
      imageFileId: null,
      ...stamp,
    });
    await audit.record(tx, context, {
      action: "category.created",
      entityType: "category",
      entityId: row.id,
      branchId: null,
      after: { name: row.name, slug: row.slug, parentId: row.parentId, depth: row.depth },
      reason: options.reason,
    });
  }
  for (const brand of plan.brands) {
    const row = await brandsRepository.insertBrand(tx, {
      id: brand.id,
      name: brand.name,
      ...stamp,
    });
    await audit.record(tx, context, {
      action: "brand.created",
      entityType: "brand",
      entityId: row.id,
      branchId: null,
      after: { name: row.name, isActive: row.isActive },
      reason: options.reason,
    });
  }

  // Generated SKUs: the lock is held (lockForImport); numbers are handed out from memory.
  const given = new Set([
    ...plan.creates.flatMap((create) => create.variants.flatMap((variant) => variant.sku ?? [])),
    ...plan.updates.flatMap((update) => update.newVariants.flatMap((variant) => variant.sku ?? [])),
  ]);
  let next = (await variantsRepository.maxGeneratedSkuNumber(tx)) + 1;
  const withSku = (variant: VariantInput): VariantInput => {
    if (variant.sku !== undefined) return variant;
    while (given.has(generatedSku(next))) next += 1;
    const sku = generatedSku(next);
    next += 1;
    return { ...variant, sku };
  };

  for (const create of plan.creates) {
    const slug = await uniqueSlug(create.name, "product", (candidate) =>
      productsRepository.isSlugTaken(tx, candidate),
    );
    await insertProductTree(tx, context, {
      id: create.id,
      name: create.name,
      slug,
      description: null,
      promotionExcluded: false,
      vatExempt: false,
      trackSerial: false,
      warrantyMonths: null,
      baseUnitId: create.baseUnitId,
      saleType: create.saleType,
      importer: null,
      ingredients: null,
      allergens: null,
      storageInstructions: null,
      ...create.fields,
      searchAliases: create.searchAliases,
      variants: create.variants.map(withSku),
      defaultIndex: 0,
    });
  }

  const priceLines: { id: string; variantId: string; branchId: null; newPricePaisa: number }[] = [];
  const afterPrices: { variant: VariantRow; mrpPaisa: number | null }[] = [];
  for (const update of plan.updates) {
    const productId = update.product.id;
    if (Object.keys(update.changes).length > 0 || update.searchAliases !== undefined) {
      const aliasesBefore = (await productsRepository.aliasesOf(tx, [productId])).get(productId);
      if (update.searchAliases !== undefined) {
        await productsRepository.replaceAliases(
          tx,
          productId,
          update.searchAliases.map((alias) => ({ id: newId(), alias })),
          now,
        );
      }
      const updated = await productsRepository.updateProduct(tx, productId, {
        ...update.changes,
        updatedAt: now,
        updatedBy: context.actor.id,
      });
      await audit.record(tx, context, {
        action: "product.updated",
        entityType: "product",
        entityId: productId,
        branchId: null,
        before: { ...productSnapshot(update.product), searchAliases: aliasesBefore ?? [] },
        after: {
          ...productSnapshot(updated),
          searchAliases: update.searchAliases ?? aliasesBefore ?? [],
        },
        reason: options.reason,
      });
    }
    if (update.newVariants.length > 0) {
      const siblings = await variantsRepository.variantsOfProducts(tx, [productId]);
      const tree = await insertVariantTree(
        tx,
        context,
        update.product,
        update.newVariants.map(withSku),
        {
          pathOf: () => "",
          firstSortOrder: Math.max(-1, ...siblings.map((sibling) => sibling.sortOrder)) + 1,
          defaultIndex: siblings.length === 0 ? 0 : -1,
        },
      );
      for (const created of treeSnapshot(tree)) {
        await audit.record(tx, context, {
          action: "variant.created",
          entityType: "variant",
          entityId: created.id,
          branchId: null,
          after: { productId, ...created },
          reason: options.reason,
        });
      }
    }
    for (const change of update.variantUpdates) {
      const { variant } = change;
      // An MRP that falls below today's price waits until the price has come down.
      const mrpLater =
        change.mrpPaisa !== undefined &&
        change.mrpPaisa !== null &&
        change.mrpPaisa < variant.pricePaisa;
      const values: Partial<VariantRow> = {};
      if (change.name !== undefined) values.name = change.name;
      if (change.mrpPaisa !== undefined && !mrpLater) values.mrpPaisa = change.mrpPaisa;
      if (Object.keys(values).length > 0) await writeVariant(tx, context, variant, values, options);
      if (mrpLater) afterPrices.push({ variant, mrpPaisa: change.mrpPaisa ?? null });
      if (change.addBarcodes.length > 0) {
        await addBarcodes(tx, context, variant, change.addBarcodes, options);
      }
      if (change.pricePaisa !== undefined) {
        priceLines.push({
          id: newId(),
          variantId: variant.id,
          branchId: null,
          newPricePaisa: change.pricePaisa,
        });
      }
    }
  }
  await applyNowInTransaction(tx, context, priceLines, { reason: options.reason, now });
  for (const { variant, mrpPaisa } of afterPrices) {
    const current = await variantsRepository.lockVariant(tx, variant.id);
    if (current) await writeVariant(tx, context, current, { mrpPaisa }, options);
  }
}

function variantSnapshot(row: VariantRow) {
  return { sku: row.sku, name: row.name, mrpPaisa: row.mrpPaisa, pricePaisa: row.pricePaisa };
}

async function writeVariant(
  tx: Tx,
  context: AuthedContext,
  variant: VariantRow,
  values: Partial<VariantRow>,
  options: { readonly reason: string },
): Promise<void> {
  const updated = await variantsRepository.updateVariant(tx, variant.id, {
    ...values,
    updatedAt: new Date(),
    updatedBy: context.actor.id,
  });
  await audit.record(tx, context, {
    action: "variant.updated",
    entityType: "variant",
    entityId: variant.id,
    branchId: null,
    before: variantSnapshot(variant),
    after: variantSnapshot(updated),
    reason: options.reason,
  });
}

async function addBarcodes(
  tx: Tx,
  context: AuthedContext,
  variant: VariantRow,
  codes: readonly string[],
  options: { readonly reason: string },
): Promise<void> {
  const current = (await variantsRepository.barcodesOf(tx, [variant.id])).filter(
    (barcode) => barcode.isActive,
  );
  let hasPrimary = current.some((barcode) => barcode.isPrimary && barcode.packId === null);
  const now = new Date();
  for (const code of codes) {
    const id = newId();
    const isPrimary = !hasPrimary;
    hasPrimary = true;
    const [row] = await variantsRepository.insertBarcodes(tx, [
      {
        id,
        variantId: variant.id,
        code,
        kind: barcodeKindOf(code),
        packQtyMilli: MILLI,
        packId: null,
        isPrimary,
        createdAt: now,
        updatedAt: now,
        createdBy: context.actor.id,
        updatedBy: context.actor.id,
      },
    ]);
    await audit.record(tx, context, {
      action: "barcode.added",
      entityType: "variant",
      entityId: variant.id,
      branchId: null,
      after: { barcodeId: id, code, kind: row?.kind, packQtyMilli: MILLI, packId: null, isPrimary },
      reason: options.reason,
    });
  }
}

export interface StockVariantRef {
  readonly id: string;
  readonly sku: string;
  readonly saleType: SaleType;
  readonly trackExpiry: boolean;
}

/** SKUs by code and by active barcode (with the quantity one scan stands for), for stock imports. */
export async function variantsForStock(
  database: DbOrTx,
  skus: readonly string[],
  codes: readonly string[],
): Promise<{
  bySku: Map<string, StockVariantRef>;
  byBarcode: Map<string, StockVariantRef & { readonly packQtyMilli: number }>;
}> {
  const barcodes = await variantsRepository.activeBarcodesByCode(database, codes);
  const variants = [
    ...(await variantsRepository.variantsBySku(database, skus)),
    ...(await variantsRepository.findVariants(
      database,
      barcodes.map((barcode) => barcode.variantId),
    )),
  ];
  const products = new Map(
    (
      await productsRepository.findProducts(
        database,
        variants.map((variant) => variant.productId),
      )
    ).map((product) => [product.id, product]),
  );
  const refOf = (variant: VariantRow): StockVariantRef | null => {
    const product = products.get(variant.productId);
    return product
      ? {
          id: variant.id,
          sku: variant.sku,
          saleType: product.saleType,
          trackExpiry: product.trackExpiry,
        }
      : null;
  };
  const byId = new Map(variants.map((variant) => [variant.id, variant]));
  const bySku = new Map<string, StockVariantRef>();
  for (const variant of variants) {
    const ref = refOf(variant);
    if (ref) bySku.set(variant.sku, ref);
  }
  const byBarcode = new Map<string, StockVariantRef & { packQtyMilli: number }>();
  for (const barcode of barcodes) {
    const variant = byId.get(barcode.variantId);
    const ref = variant ? refOf(variant) : null;
    if (ref) byBarcode.set(barcode.code, { ...ref, packQtyMilli: barcode.packQtyMilli });
  }
  return { bySku, byBarcode };
}

const yesNoText = (value: boolean) => (value ? "yes" : "no");

/** Effective status: the stricter of the product's and the SKU's (D-048). */
function effectiveStatus(product: ProductRow, variant: VariantRow): ProductRow["status"] {
  if (product.status === "blocked" || variant.status === "blocked") return "blocked";
  if (product.status === "discontinued" || variant.status === "discontinued") return "discontinued";
  return "active";
}

/**
 * Every SKU in the column layout of the product import (CAT-11), so an exported file can be
 * edited and imported again. Only unit barcodes are listed (pack barcodes belong to packs).
 */
export async function exportProductRows(
  database: DbOrTx,
  filters: {
    readonly status: "active" | "discontinued" | "blocked" | "all";
    readonly categoryIds: readonly string[] | null;
  },
): Promise<string[][]> {
  const [allCategories, unitRows] = await Promise.all([
    categoryMap(database),
    unitsRepository.allUnits(database),
  ]);
  const productRows = await productsRepository.allProducts(database, filters.categoryIds);
  const aliases = await productsRepository.aliasesOf(
    database,
    productRows.map((product) => product.id),
  );
  const variantRows = await variantsRepository.variantsOfProducts(
    database,
    productRows.map((product) => product.id),
  );
  const [barcodeRows, brandRows] = await Promise.all([
    variantsRepository.barcodesOf(
      database,
      variantRows.map((variant) => variant.id),
    ),
    brandsRepository.findBrands(
      database,
      productRows.flatMap((product) => (product.brandId ? [product.brandId] : [])),
    ),
  ]);
  const units = new Map(unitRows.map((unit) => [unit.id, unit.code]));
  const brandsById = new Map(brandRows.map((brand) => [brand.id, brand.name]));
  const productsById = new Map(productRows.map((product) => [product.id, product]));
  const pathOf = (categoryId: string) => {
    const names: string[] = [];
    let current = allCategories.get(categoryId);
    for (let guard = 0; current && guard < 10; guard += 1) {
      names.unshift(current.name);
      current = current.parentId ? allCategories.get(current.parentId) : undefined;
    }
    return names.join(" > ");
  };
  const unitBarcodes = new Map<string, string[]>();
  for (const barcode of barcodeRows) {
    if (!barcode.isActive || barcode.packId !== null || barcode.packQtyMilli !== MILLI) continue;
    const list = unitBarcodes.get(barcode.variantId) ?? [];
    list.push(barcode.code);
    unitBarcodes.set(barcode.variantId, list);
  }
  const rows: string[][] = [];
  for (const variant of variantRows) {
    const product = productsById.get(variant.productId);
    if (!product) continue;
    if (filters.status !== "all" && effectiveStatus(product, variant) !== filters.status) continue;
    rows.push([
      variant.sku,
      product.name,
      variant.name,
      pathOf(product.categoryId),
      product.brandId ? (brandsById.get(product.brandId) ?? "") : "",
      units.get(product.baseUnitId) ?? "",
      product.saleType,
      formatPercentBp(product.vatRateBp),
      variant.mrpPaisa === null ? "" : formatTakaPlain(paisa(variant.mrpPaisa)),
      formatTakaPlain(paisa(variant.pricePaisa)),
      (unitBarcodes.get(variant.id) ?? []).join("|"),
      yesNoText(product.trackExpiry),
      product.shelfLifeDays === null ? "" : String(product.shelfLifeDays),
      product.hsCode ?? "",
      yesNoText(product.isOnline),
      product.countryOfOrigin ?? "",
      product.bstiLicenceNo ?? "",
      product.storageCondition ?? "",
      product.bfsaNo ?? "",
      product.bfsaValidUntil ?? "",
      product.restrictedClass ?? "",
      (aliases.get(product.id) ?? []).join("|"),
    ]);
  }
  return rows;
}
