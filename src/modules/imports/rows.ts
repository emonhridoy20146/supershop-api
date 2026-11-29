/**
 * Turns the text of an import file into typed rows (CAT-11, INV-10). Each cell is parsed with
 * the shared parsers and schemas; a problem becomes an error naming the row and the column. The
 * rows here are checked on their own; what needs the database (SKUs, barcodes, categories,
 * locations) is checked when the import is planned.
 *
 * An optional column that is missing from the header is `undefined` (keep what an existing
 * product has); an empty cell in a present column is `null` (clear it, or use the default).
 */
import {
  barcodeCodeSchema,
  businessDateSchema,
  countryCodeSchema,
  hsCodeSchema,
  MAX_BARCODES_PER_VARIANT,
  MAX_CATEGORY_DEPTH,
  nonNegativePaisaSchema,
  OPENING_STOCK_IMPORT_COLUMNS,
  parsePercentBp,
  parseQty,
  parseTaka,
  positiveMilliQtySchema,
  positivePaisaSchema,
  PRODUCT_IMPORT_COLUMNS,
  RESTRICTED_CLASSES,
  SALE_TYPES,
  searchAliasesSchema,
  skuSchema,
  STORAGE_CONDITIONS,
  textSchema,
  unitCodeSchema,
  type ImportColumn,
  type ImportRowError,
  type RestrictedClass,
  type SaleType,
  type StorageCondition,
} from "@supershop/shared";
import type { z } from "zod";
import type { Table, TableRow } from "./tabular";

export interface ProductImportRow {
  readonly rowNo: number;
  readonly sku: string | null;
  readonly productName: string;
  readonly variantName: string | null;
  /** Category names from the top level down. */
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

export interface OpeningImportRow {
  readonly rowNo: number;
  readonly sku: string | null;
  readonly barcode: string | null;
  readonly locationCode: string | null;
  readonly qtyMilli: number;
  readonly unitCostPaisa: number;
  readonly batchNo: string | null;
  readonly expiryDate: string | null;
  readonly mrpPaisa: number | null;
}

export interface ParsedRows<T> {
  readonly rows: T[];
  readonly errors: ImportRowError[];
  /** Data rows in the file, valid or not. */
  readonly rowCount: number;
}

// ---------------------------------------------------------------------------------------------
// Header

function normaliseHeading(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Column positions by key. A heading may be the column's label ("Product name") or its key
 * ("product_name"), in any letter case. Unknown, repeated and missing required columns are
 * errors on row 1: nothing in such a file is imported.
 */
export function mapHeader(
  header: readonly string[],
  columns: readonly ImportColumn[],
): { positions: Map<string, number>; errors: ImportRowError[] } {
  const byHeading = new Map<string, ImportColumn>();
  for (const column of columns) {
    byHeading.set(normaliseHeading(column.key), column);
    byHeading.set(normaliseHeading(column.label), column);
  }
  const positions = new Map<string, number>();
  const errors: ImportRowError[] = [];
  header.forEach((heading, index) => {
    if (heading === "") return;
    const column = byHeading.get(normaliseHeading(heading));
    if (!column) {
      errors.push({ row: 1, column: heading, message: `Unknown column "${heading}"` });
      return;
    }
    if (positions.has(column.key)) {
      errors.push({ row: 1, column: column.key, message: `The column ${column.label} is twice` });
      return;
    }
    positions.set(column.key, index);
  });
  for (const column of columns) {
    if (column.required && !positions.has(column.key)) {
      errors.push({
        row: 1,
        column: column.key,
        message: `The column ${column.label} is missing`,
      });
    }
  }
  return { positions, errors };
}

// ---------------------------------------------------------------------------------------------
// Cells

class RowErrors {
  readonly list: ImportRowError[] = [];
  constructor(readonly rowNo: number) {}
  add(column: string | null, message: string): null {
    this.list.push({ row: this.rowNo, column, message });
    return null;
  }
}

type CellReader = (key: string) => string | undefined;

function readerOf(row: TableRow, positions: ReadonlyMap<string, number>): CellReader {
  return (key) => {
    const position = positions.get(key);
    return position === undefined ? undefined : (row.cells[position] ?? "");
  };
}

function firstIssue(error: z.ZodError): string {
  return error.issues[0]?.message ?? "Invalid value";
}

/** A required text cell. */
function requiredText(
  read: CellReader,
  errors: RowErrors,
  key: string,
  schema: z.ZodType<string>,
): string | null {
  const text = read(key) ?? "";
  if (text === "") return errors.add(key, "Required");
  const parsed = schema.safeParse(text);
  return parsed.success ? parsed.data : errors.add(key, firstIssue(parsed.error));
}

/** An optional cell: `undefined` when the column is absent, `null` when empty. */
function optional<T>(
  read: CellReader,
  errors: RowErrors,
  key: string,
  parse: (text: string) => T,
): T | null | undefined {
  const text = read(key);
  if (text === undefined) return undefined;
  if (text === "") return null;
  try {
    return parse(text);
  } catch (error) {
    errors.add(key, error instanceof Error ? error.message : "Invalid value");
    return undefined;
  }
}

class CellError extends Error {}

function withSchema<T>(schema: z.ZodType<T>): (text: string) => T {
  return (text) => {
    const parsed = schema.safeParse(text);
    if (!parsed.success) throw new CellError(firstIssue(parsed.error));
    return parsed.data;
  };
}

function checked(schema: z.ZodType<number>, value: number): number {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new CellError(firstIssue(parsed.error));
  return parsed.data;
}

function taka(schema: z.ZodType<number>): (text: string) => number {
  return (text) => {
    let value: number;
    try {
      value = parseTaka(text);
    } catch {
      throw new CellError("Write the amount in taka, e.g. 125.50 (at most two decimals)");
    }
    return checked(schema, value);
  };
}

function yesNo(text: string): boolean {
  const value = text.toLowerCase();
  if (["yes", "y", "true", "1"].includes(value)) return true;
  if (["no", "n", "false", "0"].includes(value)) return false;
  throw new CellError("Write yes or no");
}

function percent(text: string): number {
  try {
    return parsePercentBp(text);
  } catch {
    throw new CellError("Write the rate in percent, e.g. 15 or 7.5");
  }
}

function wholeDays(text: string): number {
  if (!/^\d{1,4}$/.test(text)) throw new CellError("Write whole days");
  const value = Number(text);
  if (value < 1 || value > 3650) throw new CellError("Use 1 to 3650 days");
  return value;
}

function oneOf<T extends string>(values: readonly T[]): (text: string) => T {
  return (text) => {
    const value = text.toLowerCase().replace(/[\s-]+/g, "_");
    const found = values.find((candidate) => candidate === value);
    if (!found) throw new CellError(`Use one of: ${values.join(", ")}`);
    return found;
  };
}

const categoryNameSchema = textSchema(80);

function categoryPath(text: string): string[] {
  const parts = text.split(">").map((part) => part.trim());
  if (parts.some((part) => part === "")) {
    throw new CellError("Write the path as Top > Sub > Leaf without empty levels");
  }
  if (parts.length > MAX_CATEGORY_DEPTH) {
    throw new CellError(`Categories nest at most ${MAX_CATEGORY_DEPTH} levels deep`);
  }
  return parts.map(withSchema(categoryNameSchema));
}

function barcodeList(text: string): string[] {
  const codes = text
    .split("|")
    .map((code) => code.trim())
    .filter((code) => code !== "");
  if (codes.length > MAX_BARCODES_PER_VARIANT) {
    throw new CellError(`A SKU has at most ${MAX_BARCODES_PER_VARIANT} barcodes`);
  }
  const parsed = codes.map(withSchema(barcodeCodeSchema));
  if (new Set(parsed).size !== parsed.length) throw new CellError("A barcode is listed twice");
  return parsed;
}

function isoDate(text: string): string {
  const parsed = businessDateSchema.safeParse(text);
  if (!parsed.success) throw new CellError("Write the date as YYYY-MM-DD");
  return parsed.data;
}

function aliasList(text: string): string[] {
  const aliases = text
    .split("|")
    .map((alias) => alias.trim())
    .filter((alias) => alias !== "");
  const parsed = searchAliasesSchema.safeParse(aliases);
  if (!parsed.success) throw new CellError(firstIssue(parsed.error));
  return parsed.data;
}

function quantity(text: string): number {
  let value: number;
  try {
    value = parseQty(text);
  } catch {
    throw new CellError("Write the quantity in units, e.g. 12 or 2.5 (at most three decimals)");
  }
  return checked(positiveMilliQtySchema, value);
}

// ---------------------------------------------------------------------------------------------
// Product rows

function productRow(row: TableRow, positions: ReadonlyMap<string, number>) {
  const read = readerOf(row, positions);
  const errors = new RowErrors(row.rowNo);
  const sku = optional(read, errors, "sku", withSchema(skuSchema)) ?? null;
  const productName = requiredText(read, errors, "product_name", textSchema(160));
  const variantName = optional(read, errors, "variant_name", withSchema(textSchema(120))) ?? null;
  const categoryText = read("category") ?? "";
  let path: string[] | null = null;
  if (categoryText === "") errors.add("category", "Required");
  else {
    try {
      path = categoryPath(categoryText);
    } catch (error) {
      errors.add("category", error instanceof Error ? error.message : "Invalid value");
    }
  }
  const brand = optional(read, errors, "brand", withSchema(textSchema(80)));
  const unitCode = requiredText(read, errors, "unit", unitCodeSchema);
  const saleType = optional(read, errors, "sale_type", oneOf(SALE_TYPES));
  const vatRateBp = optional(read, errors, "vat_rate", percent);
  const mrpPaisa = optional(read, errors, "mrp", taka(positivePaisaSchema));
  const priceText = read("price") ?? "";
  let pricePaisa: number | null = null;
  if (priceText === "") errors.add("price", "Required");
  else {
    try {
      pricePaisa = taka(nonNegativePaisaSchema)(priceText);
    } catch (error) {
      errors.add("price", error instanceof Error ? error.message : "Invalid value");
    }
  }
  if (pricePaisa !== null && typeof mrpPaisa === "number" && pricePaisa > mrpPaisa) {
    errors.add("price", "The price cannot be above the MRP");
  }
  const barcodes = optional(read, errors, "barcodes", barcodeList);
  const trackExpiry = optional(read, errors, "track_expiry", yesNo);
  const shelfLifeDays = optional(read, errors, "shelf_life_days", wholeDays);
  const hsCode = optional(read, errors, "hs_code", withSchema(hsCodeSchema));
  const isOnline = optional(read, errors, "online", yesNo);
  const countryOfOrigin = optional(
    read,
    errors,
    "country_of_origin",
    withSchema(countryCodeSchema),
  );
  const bstiLicenceNo = optional(read, errors, "bsti_licence_no", withSchema(textSchema(60)));
  const storageCondition = optional(read, errors, "storage_condition", oneOf(STORAGE_CONDITIONS));
  const bfsaNo = optional(read, errors, "bfsa_no", withSchema(textSchema(60)));
  const bfsaValidUntil = optional(read, errors, "bfsa_valid_until", isoDate);
  const restrictedClass = optional(read, errors, "restricted_class", oneOf(RESTRICTED_CLASSES));
  const searchAliases = optional(read, errors, "search_aliases", aliasList);
  if (errors.list.length > 0 || productName === null || path === null || unitCode === null) {
    return { row: null, errors: errors.list };
  }
  if (pricePaisa === null) return { row: null, errors: errors.list };
  const parsed: ProductImportRow = {
    rowNo: row.rowNo,
    sku,
    productName,
    variantName,
    categoryPath: path,
    unitCode,
    pricePaisa,
    ...(brand !== undefined ? { brand } : {}),
    ...(saleType !== undefined ? { saleType } : {}),
    ...(vatRateBp !== undefined ? { vatRateBp } : {}),
    ...(mrpPaisa !== undefined ? { mrpPaisa } : {}),
    ...(barcodes !== undefined ? { barcodes: barcodes ?? [] } : {}),
    ...(trackExpiry !== undefined ? { trackExpiry } : {}),
    ...(shelfLifeDays !== undefined ? { shelfLifeDays } : {}),
    ...(hsCode !== undefined ? { hsCode } : {}),
    ...(isOnline !== undefined ? { isOnline } : {}),
    ...(countryOfOrigin !== undefined ? { countryOfOrigin } : {}),
    ...(bstiLicenceNo !== undefined ? { bstiLicenceNo } : {}),
    ...(storageCondition !== undefined ? { storageCondition } : {}),
    ...(bfsaNo !== undefined ? { bfsaNo } : {}),
    ...(bfsaValidUntil !== undefined ? { bfsaValidUntil } : {}),
    ...(restrictedClass !== undefined ? { restrictedClass } : {}),
    ...(searchAliases !== undefined ? { searchAliases: searchAliases ?? [] } : {}),
  };
  return { row: parsed, errors: errors.list };
}

export function parseProductRows(table: Table): ParsedRows<ProductImportRow> {
  return parseRows(table, PRODUCT_IMPORT_COLUMNS, productRow);
}

// ---------------------------------------------------------------------------------------------
// Opening-stock rows

function openingRow(row: TableRow, positions: ReadonlyMap<string, number>) {
  const read = readerOf(row, positions);
  const errors = new RowErrors(row.rowNo);
  const sku = optional(read, errors, "sku", withSchema(skuSchema)) ?? null;
  const barcode = optional(read, errors, "barcode", withSchema(barcodeCodeSchema)) ?? null;
  if (sku === null && barcode === null && errors.list.length === 0) {
    errors.add("sku", "Give the SKU or the barcode");
  }
  const locationCode =
    optional(read, errors, "location", (text) => text.trim().toUpperCase()) ?? null;
  const qtyText = read("qty") ?? "";
  let qtyMilli: number | null = null;
  if (qtyText === "") errors.add("qty", "Required");
  else {
    try {
      qtyMilli = quantity(qtyText);
    } catch (error) {
      errors.add("qty", error instanceof Error ? error.message : "Invalid value");
    }
  }
  const costText = read("unit_cost") ?? "";
  let unitCostPaisa: number | null = null;
  if (costText === "") errors.add("unit_cost", "Required");
  else {
    try {
      unitCostPaisa = taka(nonNegativePaisaSchema)(costText);
    } catch (error) {
      errors.add("unit_cost", error instanceof Error ? error.message : "Invalid value");
    }
  }
  const batchNo = optional(read, errors, "batch_no", withSchema(textSchema(40))) ?? null;
  const expiryDate = optional(read, errors, "expiry_date", isoDate) ?? null;
  const mrpPaisa = optional(read, errors, "mrp", taka(positivePaisaSchema)) ?? null;
  if (errors.list.length > 0 || qtyMilli === null || unitCostPaisa === null) {
    return { row: null, errors: errors.list };
  }
  const parsed: OpeningImportRow = {
    rowNo: row.rowNo,
    sku,
    barcode,
    locationCode,
    qtyMilli,
    unitCostPaisa,
    batchNo,
    expiryDate,
    mrpPaisa,
  };
  return { row: parsed, errors: errors.list };
}

export function parseOpeningRows(table: Table): ParsedRows<OpeningImportRow> {
  return parseRows(table, OPENING_STOCK_IMPORT_COLUMNS, openingRow);
}

function parseRows<T>(
  table: Table,
  columns: readonly ImportColumn[],
  parseRow: (
    row: TableRow,
    positions: ReadonlyMap<string, number>,
  ) => { row: T | null; errors: ImportRowError[] },
): ParsedRows<T> {
  const { positions, errors } = mapHeader(table.header, columns);
  if (errors.length > 0) return { rows: [], errors, rowCount: table.rows.length };
  const rows: T[] = [];
  const rowErrors: ImportRowError[] = [];
  for (const row of table.rows) {
    const result = parseRow(row, positions);
    if (result.row) rows.push(result.row);
    rowErrors.push(...result.errors);
  }
  return { rows, errors: rowErrors, rowCount: table.rows.length };
}
