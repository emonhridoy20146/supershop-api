/**
 * ADM-03 (task 8.2, D-230): every master table as a workbook (one sheet a table) or one table as
 * CSV, for a backup the business holds itself or a move to another system. Values are exactly as
 * stored: money in paisa, quantities in milli-units, times in ISO 8601. Password, PIN, key and
 * hash columns are never written. Sealed personal columns (D-232, D-244) are opened under their
 * plain name; identity, bank and mobile numbers are masked unless asked for. Sealed salary
 * amounts and clock positions stay out (D-232).
 */
import {
  BUSINESS_RULES,
  MASTER_DATA_TABLES,
  businessDateOf,
  maskTail,
  type MasterDataExportQuery,
  type MasterDataTable,
  type MasterDataTableDto,
} from "@supershop/shared";
import { db } from "../../db/client";
import { forbidden, ruleError } from "../../lib/errors";
import type { AuthedContext } from "../../lib/request-context";
import * as audit from "../audit/audit.service";
import { CONTENT_TYPES, writeCsv, writeXlsx, type SheetSpec } from "../imports/tabular";
import * as repository from "./system.repository";
import { unseal } from "../../lib/secret-box";
import { CUSTOMER_SEAL_PURPOSES } from "../customers/sealed";
import { SEAL_PURPOSES } from "../hr/sensitive";

/** One sheet holds 1,048,576 rows; the header takes one. */
const SHEET_ROW_LIMIT = 1_048_575;
const SECRET_SUFFIXES = ["_hash", "_enc"] as const;
/** Blind indexes without the `_hash` suffix (CUS-12). */
const SECRET_COLUMNS: ReadonlySet<string> = new Set(["phone_tail"]);

const exportable = (column: string): boolean =>
  !SECRET_COLUMNS.has(column) && !SECRET_SUFFIXES.some((suffix) => column.endsWith(suffix));
const PERSONAL_COLUMNS: ReadonlySet<string> = new Set([
  "nid_no",
  "bank_account_no",
  "mfs_number",
  "account_no",
  "phone",
]);

interface OpenedColumn {
  readonly purpose: string;
  /** The plain name the opened value is written under. */
  readonly as: string;
  /** Plain columns from before sealing that it stands in for (left out). */
  readonly replaces: readonly string[];
}

/** Sealed columns the export opens, by `table.column`. */
const OPENED_COLUMNS: Readonly<Record<string, OpenedColumn>> = {
  "customers.phone_enc": {
    purpose: CUSTOMER_SEAL_PURPOSES.phone,
    as: "phone",
    replaces: ["phone"],
  },
  "customer_addresses.line_enc": {
    purpose: CUSTOMER_SEAL_PURPOSES.addressLine,
    as: "line",
    replaces: ["line"],
  },
  "customer_addresses.area_enc": {
    purpose: CUSTOMER_SEAL_PURPOSES.addressArea,
    as: "area",
    replaces: ["area"],
  },
  "customer_addresses.location_enc": {
    purpose: CUSTOMER_SEAL_PURPOSES.addressLocation,
    as: "location",
    replaces: ["lat", "lng"],
  },
  "employees.bank_account_no_enc": {
    purpose: SEAL_PURPOSES.bankAccount,
    as: "bank_account_no",
    replaces: ["bank_account_no"],
  },
  "employees.mfs_number_enc": {
    purpose: SEAL_PURPOSES.mfsNumber,
    as: "mfs_number",
    replaces: ["mfs_number"],
  },
};

interface ExportColumn {
  readonly read: string;
  readonly header: string;
  readonly opened: OpenedColumn | undefined;
}

/** What a table's sheet reads and how each column is headed. */
function exportColumns(table: string, columns: readonly string[]): ExportColumn[] {
  const opened = columns.flatMap((column) => {
    const spec = OPENED_COLUMNS[`${table}.${column}`];
    return spec ? [{ column, spec }] : [];
  });
  const replaced = new Set(opened.flatMap(({ spec }) => spec.replaces));
  return columns.flatMap((column): ExportColumn[] => {
    const spec = OPENED_COLUMNS[`${table}.${column}`];
    if (spec) return [{ read: column, header: spec.as, opened: spec }];
    if (replaced.has(column) || !exportable(column)) return [];
    return [{ read: column, header: column, opened: undefined }];
  });
}

function requireWholeBusiness(context: AuthedContext): void {
  if (context.actor.branchIds !== "all") {
    throw forbidden("Exporting all master data needs access to every branch");
  }
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function cellFor(column: ExportColumn, value: unknown, masked: boolean): string {
  const stored = cellText(value);
  const text = column.opened && stored !== "" ? unseal(column.opened.purpose, stored) : stored;
  if (!masked || !PERSONAL_COLUMNS.has(column.header) || text === "") return text;
  return maskTail(text) ?? "";
}

/** ADM-03: the tables the export covers, with how many rows each holds now. */
export async function masterDataTables(context: AuthedContext): Promise<MasterDataTableDto[]> {
  requireWholeBusiness(context);
  const counts = await repository.tableRowCounts(
    db,
    MASTER_DATA_TABLES.map((table) => table.key),
  );
  return MASTER_DATA_TABLES.map((table) => ({ ...table, rows: counts.get(table.key) ?? 0 }));
}

interface TableSheet {
  readonly key: MasterDataTable;
  readonly header: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

async function readTables(
  keys: readonly MasterDataTable[],
  masked: boolean,
): Promise<TableSheet[]> {
  const shapes = await repository.tableShapes(db, keys);
  return db.transaction(
    async (tx) =>
      Promise.all(
        keys.map(async (key) => {
          const shape = shapes.get(key);
          if (!shape) throw new Error(`master table ${key} is missing`);
          const columns = exportColumns(key, shape.columns);
          const rows = await repository.tableRows(tx, key, {
            columns: columns.map((column) => column.read),
            key: shape.key,
          });
          return {
            key,
            header: columns.map((column) => column.header),
            rows: rows.map((row) =>
              columns.map((column) => cellFor(column, row[column.read], masked)),
            ),
          };
        }),
      ),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

function aboutSheet(
  context: AuthedContext,
  query: MasterDataExportQuery,
  sheets: readonly TableSheet[],
  now: Date,
): SheetSpec {
  const label = new Map<string, string>(
    MASTER_DATA_TABLES.map((table) => [table.key, table.label]),
  );
  return {
    name: "About",
    header: ["Item", "Value"],
    rows: [
      ["Exported at", now.toISOString()],
      ["Exported by", context.actor.name],
      ["Money", "Columns ending _paisa are whole paisa (100 paisa = 1 taka)"],
      ["Quantity", "Columns ending _milli are thousandths of the unit (1000 = 1 unit)"],
      ["Times", "ISO 8601 in UTC; business dates are YYYY-MM-DD in Bangladesh time"],
      [
        "Identity, bank and mobile numbers",
        query.personal === "full" ? "Written in full" : "Masked to the last four characters",
      ],
      [
        "Left out",
        "Password, PIN, key and hash columns, sealed salary amounts and clock positions are never exported",
      ],
      [
        "Sealed columns",
        "Mobile numbers, addresses and bank numbers are opened under their usual name",
      ],
      ...sheets.map((sheet) => [
        `${sheet.key}`,
        `${label.get(sheet.key) ?? sheet.key}: ${sheet.rows.length} rows`,
      ]),
    ],
  };
}

/** ADM-03: the export file; audited with what was taken and whether numbers were in full. */
export async function exportMasterData(
  context: AuthedContext,
  query: MasterDataExportQuery,
  now = new Date(),
): Promise<{ fileName: string; contentType: string; bytes: Buffer }> {
  requireWholeBusiness(context);
  const keys = query.tables ?? MASTER_DATA_TABLES.map((table) => table.key);
  const sheets = await readTables(keys, query.personal === "masked");
  const date = businessDateOf(now);
  const [first] = sheets;
  const tooLarge = sheets.find((sheet) => sheet.rows.length > SHEET_ROW_LIMIT);
  if (query.format === "xlsx" && tooLarge) {
    throw ruleError(
      BUSINESS_RULES.EXPORT_TOO_LARGE,
      `${tooLarge.key} has more rows than a sheet holds; export it alone as CSV`,
      { table: tooLarge.key },
    );
  }
  const bytes =
    query.format === "csv" && first
      ? writeCsv(first.header, first.rows)
      : await writeXlsx([aboutSheet(context, query, sheets, now), ...sheets.map(toSheet)]);
  await db.transaction((tx) =>
    audit.record(tx, context, {
      action: "data.exported",
      entityType: "export",
      entityId: null,
      branchId: null,
      after: {
        what: "master_data",
        format: query.format,
        personal: query.personal,
        tables: keys,
        rows: sheets.reduce((total, sheet) => total + sheet.rows.length, 0),
      },
    }),
  );
  const name = query.format === "csv" && first ? first.key : "master-data";
  return {
    fileName: `${name}-${date}.${query.format}`,
    contentType: CONTENT_TYPES[query.format],
    bytes,
  };
}

function toSheet(sheet: TableSheet): SheetSpec {
  return { name: sheet.key, header: sheet.header, rows: sheet.rows };
}
