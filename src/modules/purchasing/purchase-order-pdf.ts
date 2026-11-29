/**
 * The purchase order as an A4 PDF (PUR-03). Pure rendering: the caller supplies everything that
 * is printed. Money is printed with `formatBDT()`; the standard PDF fonts have no ৳ glyph, so the
 * document embeds Noto Sans Bengali (SIL OFL 1.1), bundled in `api/assets/fonts`.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatBDT,
  formatQty,
  MILLI,
  milliQty,
  paisa,
  type PurchaseOrderStatus,
} from "@supershop/shared";
import PDFDocument from "pdfkit";

export interface PurchaseOrderDocumentLine {
  readonly lineNo: number;
  readonly sku: string;
  readonly name: string;
  readonly productName: string;
  readonly unitCode: string;
  readonly pack: { readonly unitCode: string; readonly factorMilli: number } | null;
  readonly qtyMilli: number;
  readonly costPaisa?: number;
  readonly lineTotalPaisa?: number;
}

/** What the supplier sees of an order: no user names, no internal fields. */
export interface PurchaseOrderDocument {
  readonly number: string | null;
  readonly status: PurchaseOrderStatus;
  readonly orderDate: string;
  readonly expectedDate: string | null;
  readonly notes: string | null;
  readonly business: {
    readonly name: string;
    readonly legalName: string | null;
    readonly address: string | null;
    readonly phone: string | null;
    readonly email: string | null;
    readonly bin: string | null;
  };
  readonly branch: {
    readonly code: string;
    readonly name: string;
    readonly address: string | null;
    readonly phone: string | null;
  };
  readonly supplier: {
    readonly code: string;
    readonly name: string;
    readonly contactPerson: string | null;
    readonly address: string | null;
    readonly phone: string | null;
  };
  readonly lines: readonly PurchaseOrderDocumentLine[];
  /** Left out (with the line costs) for callers without `cost.view`. */
  readonly subtotalPaisa?: number;
  readonly totalPaisa?: number;
}

export const PDF_FONT_FILES = {
  regular: "NotoSansBengali-Regular.ttf",
  bold: "NotoSansBengali-Bold.ttf",
} as const;

let fontCache: { regular: Buffer; bold: Buffer } | undefined;

/** `api/assets/fonts`, found by walking up from this module (works from `src` and from `dist`). */
function fontsDirectory(): string {
  let directory = path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = path.join(directory, "assets", "fonts");
    if (existsSync(path.join(candidate, PDF_FONT_FILES.regular))) return candidate;
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  throw new Error("PDF fonts are missing: deploy api/assets/fonts next to the server bundle");
}

function fonts(): { regular: Buffer; bold: Buffer } {
  if (!fontCache) {
    const directory = fontsDirectory();
    fontCache = {
      regular: readFileSync(path.join(directory, PDF_FONT_FILES.regular)),
      bold: readFileSync(path.join(directory, PDF_FONT_FILES.bold)),
    };
  }
  return fontCache;
}

const STATUS_LABELS: Readonly<Record<PurchaseOrderStatus, string>> = {
  draft: "Draft",
  approved: "Approved",
  partial: "Partly received",
  received: "Received",
  closed: "Closed",
  cancelled: "Cancelled",
};

const PAGE = { margin: 40, footer: 28 } as const;
const COLOR = { text: "#111827", muted: "#6b7280", rule: "#d1d5db", band: "#f3f4f6" } as const;

function packText(line: PurchaseOrderDocumentLine): string {
  if (!line.pack) return "—";
  const whole = (line.qtyMilli * MILLI) % line.pack.factorMilli === 0;
  const size = `${line.pack.unitCode} of ${formatQty(milliQty(line.pack.factorMilli))}`;
  if (!whole) return size;
  const packs = milliQty((line.qtyMilli * MILLI) / line.pack.factorMilli);
  return `${formatQty(packs)} × ${size}`;
}

interface Column {
  readonly key: "no" | "sku" | "item" | "pack" | "qty" | "cost" | "total";
  readonly label: string;
  readonly width: number;
  readonly align: "left" | "right";
}

function columns(width: number, withCosts: boolean): Column[] {
  const fixed: Column[] = [
    { key: "no", label: "#", width: 24, align: "left" },
    { key: "sku", label: "SKU", width: 72, align: "left" },
    { key: "item", label: "Item", width: 0, align: "left" },
    { key: "pack", label: "Pack", width: 78, align: "left" },
    { key: "qty", label: "Quantity", width: 64, align: "right" },
    ...(withCosts
      ? ([
          { key: "cost", label: "Unit cost", width: 68, align: "right" },
          { key: "total", label: "Line total", width: 76, align: "right" },
        ] satisfies Column[])
      : []),
  ];
  const used = fixed.reduce((sum, column) => sum + column.width, 0);
  return fixed.map((column) =>
    column.key === "item" ? { ...column, width: width - used } : column,
  );
}

function cells(line: PurchaseOrderDocumentLine): Record<Column["key"], string> {
  return {
    no: String(line.lineNo),
    sku: line.sku,
    item: line.name === "Standard" ? line.productName : `${line.productName} — ${line.name}`,
    pack: packText(line),
    qty: `${formatQty(milliQty(line.qtyMilli))} ${line.unitCode}`,
    cost: line.costPaisa === undefined ? "" : formatBDT(paisa(line.costPaisa)),
    total: line.lineTotalPaisa === undefined ? "" : formatBDT(paisa(line.lineTotalPaisa)),
  };
}

/** Renders the order. Drafts carry a "DRAFT" watermark on every page. */
export function renderPurchaseOrderPdf(order: PurchaseOrderDocument): Promise<Buffer> {
  const { regular, bold } = fonts();
  const doc = new PDFDocument({
    size: "A4",
    margin: PAGE.margin,
    bufferPages: true,
    font: "",
    info: {
      Title: `Purchase order ${order.number ?? "(draft)"}`,
      Author: order.business.name,
      Subject: `Purchase order for ${order.supplier.name}`,
    },
  });
  doc.registerFont("regular", regular);
  doc.registerFont("bold", bold);
  doc.font("regular").fillColor(COLOR.text);

  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  const left = PAGE.margin;
  const width = doc.page.width - PAGE.margin * 2;
  const right = left + width;
  const bottom = doc.page.height - PAGE.margin - PAGE.footer;
  const withCosts = order.totalPaisa !== undefined;
  const table = columns(width, withCosts);

  // --- Header: the business on the left, the document on the right.
  const headWidth = width * 0.56;
  doc.font("bold").fontSize(16).text(order.business.name, left, PAGE.margin, { width: headWidth });
  doc.font("regular").fontSize(9).fillColor(COLOR.muted);
  const businessLines = [
    order.business.legalName && order.business.legalName !== order.business.name
      ? order.business.legalName
      : null,
    order.business.address,
    [order.business.phone, order.business.email].filter(Boolean).join(" · ") || null,
    order.business.bin ? `BIN ${order.business.bin}` : null,
  ].filter((line): line is string => Boolean(line));
  for (const line of businessLines) doc.text(line, { width: headWidth });
  const afterBusiness = doc.y;

  const metaLeft = left + width * 0.6;
  const metaWidth = right - metaLeft;
  doc.fillColor(COLOR.text).font("bold").fontSize(15);
  doc.text("PURCHASE ORDER", metaLeft, PAGE.margin, { width: metaWidth, align: "right" });
  doc.font("regular").fontSize(9);
  const meta: [string, string][] = [
    ["Number", order.number ?? "Draft — not yet numbered"],
    ["Order date", order.orderDate],
    ["Expected", order.expectedDate ?? "—"],
    ["Status", STATUS_LABELS[order.status]],
  ];
  let metaY = doc.y + 4;
  for (const [label, value] of meta) {
    doc.fillColor(COLOR.muted).text(label, metaLeft, metaY, { width: 60 });
    doc
      .fillColor(COLOR.text)
      .text(value, metaLeft + 60, metaY, { width: metaWidth - 60, align: "right" });
    metaY = doc.y + 2;
  }

  let y = Math.max(afterBusiness, metaY) + 12;
  doc.moveTo(left, y).lineTo(right, y).lineWidth(0.7).strokeColor(COLOR.rule).stroke();
  y += 10;

  // --- Parties.
  const half = (width - 20) / 2;
  const party = (title: string, x: number, lines: (string | null)[]): number => {
    doc.font("bold").fontSize(8).fillColor(COLOR.muted).text(title.toUpperCase(), x, y, {
      width: half,
      characterSpacing: 0.6,
    });
    doc.font("bold").fontSize(11).fillColor(COLOR.text);
    const [name, ...rest] = lines;
    doc.text(name ?? "", x, doc.y + 2, { width: half });
    doc.font("regular").fontSize(9);
    for (const line of rest) if (line) doc.text(line, x, doc.y, { width: half });
    return doc.y;
  };
  const supplierEnd = party("Supplier", left, [
    order.supplier.name,
    `Supplier code ${order.supplier.code}`,
    order.supplier.contactPerson ? `Attn. ${order.supplier.contactPerson}` : null,
    order.supplier.address,
    order.supplier.phone,
  ]);
  const branchEnd = party("Deliver to", left + half + 20, [
    `${order.branch.name} (${order.branch.code})`,
    order.branch.address,
    order.branch.phone,
  ]);
  y = Math.max(supplierEnd, branchEnd) + 14;

  // --- Line table.
  const pad = 4;
  const drawHead = (): void => {
    doc.rect(left, y, width, 18).fill(COLOR.band);
    doc.font("bold").fontSize(8).fillColor(COLOR.text);
    let x = left;
    for (const column of table) {
      doc.text(column.label, x + pad, y + 5, {
        width: column.width - pad * 2,
        align: column.align,
        lineBreak: false,
      });
      x += column.width;
    }
    y += 18;
  };
  const newPage = (): void => {
    doc.addPage();
    y = PAGE.margin;
  };
  drawHead();
  for (const line of order.lines) {
    const values = cells(line);
    doc.font("regular").fontSize(9);
    const height =
      Math.max(
        ...table.map((column) =>
          doc.heightOfString(values[column.key], { width: column.width - pad * 2 }),
        ),
      ) +
      pad * 2;
    if (y + height > bottom) {
      newPage();
      drawHead();
      doc.font("regular").fontSize(9);
    }
    doc.fillColor(COLOR.text);
    let x = left;
    for (const column of table) {
      doc.text(values[column.key], x + pad, y + pad, {
        width: column.width - pad * 2,
        align: column.align,
      });
      x += column.width;
    }
    y += height;
    doc.moveTo(left, y).lineTo(right, y).lineWidth(0.4).strokeColor(COLOR.rule).stroke();
  }

  // --- Totals.
  if (order.subtotalPaisa !== undefined && order.totalPaisa !== undefined) {
    if (y + 52 > bottom) newPage();
    y += 10;
    const labelX = right - 230;
    const row = (label: string, amount: number, strong: boolean): void => {
      doc.font(strong ? "bold" : "regular").fontSize(strong ? 11 : 9);
      doc.fillColor(strong ? COLOR.text : COLOR.muted).text(label, labelX, y, { width: 110 });
      doc.fillColor(COLOR.text).text(formatBDT(paisa(amount)), labelX + 110, y, {
        width: 120 - pad,
        align: "right",
      });
      y = doc.y + 4;
    };
    row("Subtotal", order.subtotalPaisa, false);
    doc.moveTo(labelX, y).lineTo(right, y).lineWidth(0.7).strokeColor(COLOR.rule).stroke();
    y += 5;
    row("Order total", order.totalPaisa, true);
  }

  // --- Notes.
  if (order.notes) {
    doc.font("regular").fontSize(9);
    const height = doc.heightOfString(order.notes, { width }) + 22;
    if (y + Math.min(height, 120) > bottom) newPage();
    y += 12;
    doc.font("bold").fontSize(8).fillColor(COLOR.muted).text("NOTES", left, y, {
      characterSpacing: 0.6,
    });
    doc
      .font("regular")
      .fontSize(9)
      .fillColor(COLOR.text)
      .text(order.notes, left, doc.y + 2, { width });
  }

  // --- Watermark and footer on every page.
  const range = doc.bufferedPageRange();
  for (let index = 0; index < range.count; index += 1) {
    doc.switchToPage(range.start + index);
    if (order.status === "draft") {
      doc.save();
      doc.rotate(-35, { origin: [doc.page.width / 2, doc.page.height / 2] });
      doc.font("bold").fontSize(120).fillColor("#9ca3af").opacity(0.18);
      doc.text("DRAFT", 0, doc.page.height / 2 - 75, {
        width: doc.page.width,
        align: "center",
        lineBreak: false,
      });
      doc.restore();
    }
    // Text below the bottom margin would start a new page; lift the margin while writing it.
    const margins = doc.page.margins;
    doc.page.margins = { ...margins, bottom: 0 };
    const footerY = doc.page.height - PAGE.margin - 10;
    doc.font("regular").fontSize(8).fillColor(COLOR.muted).opacity(1);
    doc.text(
      `${order.business.name} · Purchase order ${order.number ?? "(draft)"}`,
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
