/**
 * Reading and writing the tables behind imports and exports (CAT-11, INV-10): CSV (RFC 4180,
 * UTF-8) and XLSX (first worksheet, through `exceljs`). Everything is read as text; the row
 * parsers turn text into paisa, milli-units and dates with the shared parsers, so a number in a
 * spreadsheet is never used as a float.
 */
import { inflateRawSync } from "node:zlib";
import { BUSINESS_RULES, type ImportFormat } from "@supershop/shared";
import ExcelJS from "exceljs";
import { ruleError } from "../../lib/errors";

export interface TableRow {
  /** Row number in the file; the header is row 1. */
  readonly rowNo: number;
  readonly cells: readonly string[];
}

export interface Table {
  readonly header: readonly string[];
  readonly rows: readonly TableRow[];
}

const BYTE_ORDER_MARK = String.fromCharCode(0xfeff);

function rejected(message: string): never {
  throw ruleError(BUSINESS_RULES.FILE_REJECTED, message, { field: "file" });
}

/** XLSX files are ZIP archives; everything else must be UTF-8 text to be read as CSV. */
export function detectFormat(data: Buffer): ImportFormat {
  if (data.length >= 4 && data.readUInt32LE(0) === 0x04034b50) return "xlsx";
  return "csv";
}

// ---------------------------------------------------------------------------------------------
// ZIP guard: an XLSX is unpacked in memory, so a small file must not expand without limit.

/** What a spreadsheet may expand to in memory, all parts together. */
const MAX_UNPACKED_BYTES = 120 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 2000;

/**
 * Walks the ZIP central directory, inflates every part with an output limit of its declared size
 * and refuses ZIP64, encryption, unknown compression, more than `MAX_UNPACKED_BYTES` in total, and
 * any part that inflates to more than it declares (a zip bomb lying about its sizes).
 */
export function assertSafeZip(data: Buffer): void {
  const corrupt = () => rejected("The spreadsheet is damaged or not an XLSX file");
  const searchFrom = Math.max(0, data.length - 22 - 0xffff);
  let eocd = -1;
  for (let at = data.length - 22; at >= searchFrom; at -= 1) {
    if (data.readUInt32LE(at) === 0x06054b50) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) corrupt();
  const entries = data.readUInt16LE(eocd + 10);
  const directoryOffset = data.readUInt32LE(eocd + 16);
  if (entries === 0xffff || directoryOffset === 0xffffffff) {
    rejected("Spreadsheets in ZIP64 format are not supported; save the file again from Excel");
  }
  if (entries > MAX_ZIP_ENTRIES) rejected("The spreadsheet has too many parts");
  let at = directoryOffset;
  let total = 0;
  for (let index = 0; index < entries; index += 1) {
    if (at + 46 > data.length || data.readUInt32LE(at) !== 0x02014b50) corrupt();
    const flags = data.readUInt16LE(at + 8);
    const method = data.readUInt16LE(at + 10);
    const compressed = data.readUInt32LE(at + 20);
    const declared = data.readUInt32LE(at + 24);
    const nameLength = data.readUInt16LE(at + 28);
    const extraLength = data.readUInt16LE(at + 30);
    const commentLength = data.readUInt16LE(at + 32);
    const localOffset = data.readUInt32LE(at + 42);
    if ((flags & 0x1) !== 0) rejected("Password-protected spreadsheets cannot be imported");
    if (compressed === 0xffffffff || declared === 0xffffffff || localOffset === 0xffffffff) {
      rejected("Spreadsheets in ZIP64 format are not supported; save the file again from Excel");
    }
    total += declared;
    if (total > MAX_UNPACKED_BYTES) rejected("The spreadsheet is too large once unpacked");
    if (localOffset + 30 > data.length || data.readUInt32LE(localOffset) !== 0x04034b50) corrupt();
    const start =
      localOffset + 30 + data.readUInt16LE(localOffset + 26) + data.readUInt16LE(localOffset + 28);
    const body = data.subarray(start, start + compressed);
    if (body.length !== compressed) corrupt();
    if (method === 8) {
      let inflated: Buffer;
      try {
        inflated = inflateRawSync(body, { maxOutputLength: Math.max(declared, 1) });
      } catch {
        return rejected("The spreadsheet is damaged or expands beyond its declared size");
      }
      if (inflated.length !== declared) corrupt();
    } else if (method === 0) {
      if (compressed !== declared) corrupt();
    } else {
      rejected("The spreadsheet uses a compression method that is not supported");
    }
    at += 46 + nameLength + extraLength + commentLength;
  }
}

// ---------------------------------------------------------------------------------------------
// Reading

/** A cell exported with a leading `'` against formula injection reads back as its text. */
function unescapeCell(text: string): string {
  const trimmed = text.trim();
  return /^'[=+\-@\t\r]/.test(trimmed) ? trimmed.slice(1) : trimmed;
}

function hasContent(cells: readonly string[]): boolean {
  return cells.some((cell) => cell !== "");
}

/** RFC 4180: quoted fields may hold commas, quotes (doubled) and line breaks. */
export function parseCsv(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  let fieldStarted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"' && !fieldStarted) {
      quoted = true;
      fieldStarted = true;
    } else if (char === ",") {
      record.push(field);
      field = "";
      fieldStarted = false;
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      record.push(field);
      records.push(record);
      record = [];
      field = "";
      fieldStarted = false;
    } else {
      field += char;
      fieldStarted = true;
    }
  }
  if (quoted) rejected("The file ends inside a quoted field");
  if (fieldStarted || field !== "" || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  return records;
}

function csvTable(data: Buffer): string[][] {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return rejected("The file is not UTF-8 text: save it as CSV (UTF-8) or XLSX");
  }
  if (text.includes("\u0000")) rejected("The file is not a CSV text file");
  if (text.startsWith(BYTE_ORDER_MARK)) text = text.slice(1);
  return parseCsv(text);
}

/** Excel shows 15 significant digits; reading the same keeps 3.3 from becoming 3.3000000000000003. */
function numberText(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toPrecision(15)));
}

function cellText(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number") return numberText(value);
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if ("richText" in value) return value.richText.map((part) => part.text).join("");
  if ("formula" in value || "sharedFormula" in value) {
    return value.result === undefined ? "" : cellText(value.result as ExcelJS.CellValue);
  }
  if ("hyperlink" in value) return String(value.text);
  if ("error" in value) return String(value.error);
  return "";
}

async function xlsxTable(data: Buffer): Promise<string[][]> {
  assertSafeZip(data);
  const workbook = new ExcelJS.Workbook();
  try {
    // exceljs' Buffer type predates Node 22's generic Buffer.
    await workbook.xlsx.load(data as unknown as ExcelJS.Buffer);
  } catch {
    return rejected("The spreadsheet could not be read; save it again as XLSX");
  }
  const sheet = workbook.worksheets[0];
  if (!sheet) return [];
  const rows: string[][] = [];
  sheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
    const cells: string[] = [];
    for (let column = 1; column <= row.cellCount; column += 1) {
      cells.push(cellText(row.getCell(column).value));
    }
    rows[rowNumber - 1] = cells;
  });
  for (let index = 0; index < rows.length; index += 1) rows[index] ??= [];
  return rows;
}

/**
 * The header and the non-empty rows of a file, trimmed. `maxRows` counts data rows; a file with
 * more is refused before anything is validated.
 */
export async function readTable(
  data: Buffer,
  format: ImportFormat,
  maxRows: number,
): Promise<Table> {
  const raw = format === "xlsx" ? await xlsxTable(data) : csvTable(data);
  const [headerCells = [], ...body] = raw;
  const header = headerCells.map(unescapeCell);
  const rows: TableRow[] = [];
  body.forEach((cells, index) => {
    const trimmed = cells.map(unescapeCell);
    if (!hasContent(trimmed)) return;
    rows.push({ rowNo: index + 2, cells: trimmed });
  });
  if (!hasContent(header)) rejected("The first row must name the columns");
  if (rows.length > maxRows) rejected(`A file takes at most ${maxRows} rows`);
  return { header, rows };
}

// ---------------------------------------------------------------------------------------------
// Writing

/** Cells that a spreadsheet would run as a formula get a leading `'` (docs/06-security.md §4). */
export function neutralise(text: string): string {
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
}

function csvField(text: string): string {
  const safe = neutralise(text);
  return /[",\r\n]|^\s|\s$/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export function writeCsv(header: readonly string[], rows: readonly (readonly string[])[]): Buffer {
  const lines = [header, ...rows].map((cells) => cells.map(csvField).join(","));
  // The byte-order mark makes Excel open the file as UTF-8.
  return Buffer.from(`${BYTE_ORDER_MARK}${lines.join("\r\n")}\r\n`, "utf8");
}

export interface SheetSpec {
  readonly name: string;
  readonly header: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

/** Every cell is written as text: money and barcodes keep their exact digits. */
export async function writeXlsx(sheets: readonly SheetSpec[]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "SuperShop";
  for (const spec of sheets) {
    const sheet = workbook.addWorksheet(spec.name);
    const header = sheet.addRow([...spec.header]);
    header.font = { bold: true };
    for (const cells of spec.rows) sheet.addRow(cells.map(neutralise));
    sheet.columns.forEach((column, index) => {
      const widest = Math.max(
        spec.header[index]?.length ?? 0,
        ...spec.rows.slice(0, 200).map((cells) => cells[index]?.length ?? 0),
      );
      column.width = Math.min(Math.max(widest + 2, 10), 60);
      column.numFmt = "@";
    });
    sheet.views = [{ state: "frozen", ySplit: 1 }];
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

export const CONTENT_TYPES: Readonly<Record<ImportFormat, string>> = {
  csv: "text/csv; charset=utf-8",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};
