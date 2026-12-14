/** RPT-07: any report as XLSX (every row) or an A4 landscape PDF, from the same response. */
import {
  formatBDT,
  formatQty,
  formatTakaPlain,
  milliQty,
  paisa,
  type ReportCell,
  type ReportColumnDto,
  type ReportDto,
  formatSignedPercentBp,
} from "@supershop/shared";
import PDFDocument from "pdfkit";
import { pdfFonts } from "../../lib/pdf";
import { writeXlsx } from "../imports/tabular";

/** Excel caps a sheet name at 31 characters. */
const SHEET_NAME_MAX = 31;
/** Characters Excel refuses in a sheet name: [ ] : * ? / \ */
const SHEET_NAME_FORBIDDEN = /[[\]:*?/\\]/g;

function display(cell: ReportCell | undefined, column: ReportColumnDto, plain: boolean): string {
  if (cell === null || cell === undefined) return "";
  if (typeof cell === "string") return cell;
  switch (column.kind) {
    case "money":
      return plain ? formatTakaPlain(paisa(cell)) : formatBDT(paisa(cell));
    case "qty":
      return formatQty(milliQty(cell));
    case "percent_bp":
      // A margin or a variance can be negative ("-4.5").
      return formatSignedPercentBp(cell);
    default:
      return String(cell);
  }
}

function filterLine(report: ReportDto): string {
  const parts: string[] = [];
  const f = report.filters;
  if (f.from && f.to) parts.push(`${f.from} – ${f.to}`);
  if (f.asOf) parts.push(`As of ${f.asOf}`);
  if (f.groupBy) parts.push(`By ${String(f.groupBy)}`);
  if (f.days) parts.push(`${f.days} days`);
  parts.push(f.branchId ? "One branch" : "All my branches");
  return parts.join(" · ");
}

export function exportFileName(report: ReportDto, format: "xlsx" | "pdf"): string {
  const period = report.filters.to ?? report.filters.asOf ?? report.generatedAt.slice(0, 10);
  return `${report.key}-${String(period)}.${format}`;
}

export async function reportXlsx(report: ReportDto): Promise<Buffer> {
  return tableXlsx(report);
}

/** Any titled table as a one-sheet workbook, with a totals row when there are totals. */
export async function tableXlsx(table: {
  readonly title: string;
  readonly columns: readonly ReportColumnDto[];
  readonly rows: readonly { readonly cells: Readonly<Record<string, ReportCell>> }[];
  readonly totals: Readonly<Record<string, ReportCell>> | null;
}): Promise<Buffer> {
  const header = table.columns.map((column) => column.label);
  const rows = table.rows.map((row) =>
    table.columns.map((column) => display(row.cells[column.key], column, true)),
  );
  if (table.totals) {
    rows.push(
      table.columns.map((column, index) =>
        index === 0 && table.totals?.[column.key] === undefined
          ? "Total"
          : display(table.totals?.[column.key], column, true),
      ),
    );
  }
  return writeXlsx([
    { name: table.title.replace(SHEET_NAME_FORBIDDEN, " ").slice(0, SHEET_NAME_MAX), header, rows },
  ]);
}

export function reportPdf(report: ReportDto, shopName: string, printedBy: string): Promise<Buffer> {
  const { regular, bold } = pdfFonts();
  const doc = new PDFDocument({
    size: "A4",
    layout: "landscape",
    margin: 32,
    bufferPages: true,
    font: "",
  });
  doc.registerFont("regular", regular);
  doc.registerFont("bold", bold);
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  const left = 32;
  const width = doc.page.width - 64;
  const bottom = doc.page.height - 32 - 20;
  const pad = 3;
  doc.font("bold").fontSize(14).fillColor("#111827").text(report.title, left, 32);
  doc
    .font("regular")
    .fontSize(9)
    .fillColor("#6b7280")
    .text(`${shopName} · ${filterLine(report)}`);
  let y = doc.y + 8;

  const numeric = (column: ReportColumnDto) =>
    column.kind !== "text" && column.kind !== "date" && column.kind !== "datetime";
  const weights = report.columns.map((column) =>
    numeric(column) ? 1 : column.kind === "date" ? 0.9 : 2,
  );
  const sum = weights.reduce((total, weight) => total + weight, 0);
  const widths = weights.map((weight) => (width * weight) / sum);
  const head = () => {
    doc.rect(left, y, width, 16).fill("#f3f4f6");
    doc.font("bold").fontSize(7.5).fillColor("#111827");
    let x = left;
    report.columns.forEach((column, index) => {
      doc.text(column.label, x + pad, y + 4, {
        width: (widths[index] ?? 0) - pad * 2,
        align: numeric(column) ? "right" : "left",
        lineBreak: false,
      });
      x += widths[index] ?? 0;
    });
    y += 16;
  };
  const line = (values: string[], strong: boolean) => {
    doc.font(strong ? "bold" : "regular").fontSize(8);
    const height =
      Math.max(
        ...values.map((value, index) =>
          doc.heightOfString(value, { width: (widths[index] ?? 0) - pad * 2 }),
        ),
      ) +
      pad * 2;
    if (y + height > bottom) {
      doc.addPage();
      y = 32;
      head();
      doc.font(strong ? "bold" : "regular").fontSize(8);
    }
    let x = left;
    values.forEach((value, index) => {
      const column = report.columns[index];
      doc.fillColor("#111827").text(value, x + pad, y + pad, {
        width: (widths[index] ?? 0) - pad * 2,
        align: column && numeric(column) ? "right" : "left",
      });
      x += widths[index] ?? 0;
    });
    y += height;
    doc
      .moveTo(left, y)
      .lineTo(left + width, y)
      .lineWidth(0.4)
      .strokeColor("#d1d5db")
      .stroke();
  };
  head();
  for (const row of report.rows)
    line(
      report.columns.map((column) => display(row.cells[column.key], column, false)),
      false,
    );
  if (report.totals) {
    line(
      report.columns.map((column, index) =>
        index === 0 && report.totals?.[column.key] === undefined
          ? "Total"
          : display(report.totals?.[column.key], column, false),
      ),
      true,
    );
  }
  if (report.truncated) {
    doc
      .font("regular")
      .fontSize(8)
      .fillColor("#6b7280")
      .text(
        `Showing ${report.rows.length} of ${report.total} rows; the totals cover every row.`,
        left,
        y + 6,
      );
  }
  const range = doc.bufferedPageRange();
  for (let index = 0; index < range.count; index += 1) {
    doc.switchToPage(range.start + index);
    const margins = doc.page.margins;
    doc.page.margins = { ...margins, bottom: 0 };
    const footerY = doc.page.height - 32 - 8;
    doc.font("regular").fontSize(7.5).fillColor("#6b7280");
    doc.text(
      `Printed by ${printedBy} on ${report.generatedAt.slice(0, 16).replace("T", " ")} UTC`,
      left,
      footerY,
      { width: width * 0.7, lineBreak: false },
    );
    doc.text(`Page ${index + 1} of ${range.count}`, left, footerY, {
      width,
      align: "right",
      lineBreak: false,
    });
    doc.page.margins = margins;
  }
  doc.end();
  return done;
}
