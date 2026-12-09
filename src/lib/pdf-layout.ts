/**
 * A4 document layout shared by the VAT documents (Mushak-6.5 challan, Mushak-6.10 list): a
 * header with the business and the document title, labelled blocks, tables that repeat their
 * head on each page, and a footer with page numbers. Uses the embedded fonts of `lib/pdf.ts`.
 */
import { BRAND_COLOR, BRAND_LOCKUP, BRAND_MARK, BRAND_WORDS } from "@supershop/shared";
import type { BrandPlacement } from "@supershop/shared";
import PDFDocument from "pdfkit";
import { pdfFonts } from "./pdf";

const MARGIN = 40;
const FOOTER = 28;
const PAD = 4;
/** Height of the Howlader Supershop logo in the header, in points (D-249). */
const LOGO_HEIGHT = 22;
export const PDF_COLOR = {
  text: "#111827",
  muted: "#6b7280",
  rule: "#d1d5db",
  band: "#f3f4f6",
} as const;

export interface PdfColumn {
  readonly label: string;
  /** A share of the page width; the shares of a table add up to 1. */
  readonly share: number;
  readonly align: "left" | "right";
}

export interface PdfHeader {
  readonly businessName: string;
  readonly businessLines: readonly (string | null)[];
  readonly title: string;
  readonly subtitleLines: readonly (string | null)[];
}

export class PdfLayout {
  private readonly doc: PDFKit.PDFDocument;
  private readonly done: Promise<Buffer>;
  readonly left = MARGIN;
  readonly width: number;
  readonly right: number;
  private readonly bottom: number;
  private y = MARGIN;

  constructor(
    title: string,
    author: string,
    private readonly landscape = false,
  ) {
    const { regular, bold } = pdfFonts();
    this.doc = new PDFDocument({
      size: "A4",
      layout: landscape ? "landscape" : "portrait",
      margin: MARGIN,
      bufferPages: true,
      font: "",
      info: { Title: title, Author: author },
    });
    this.doc.registerFont("regular", regular);
    this.doc.registerFont("bold", bold);
    this.doc.font("regular").fillColor(PDF_COLOR.text);
    const chunks: Buffer[] = [];
    this.done = new Promise<Buffer>((resolve, reject) => {
      this.doc.on("data", (chunk: Buffer) => chunks.push(chunk));
      this.doc.on("end", () => resolve(Buffer.concat(chunks)));
      this.doc.on("error", reject);
    });
    this.width = this.doc.page.width - MARGIN * 2;
    this.right = this.left + this.width;
    this.bottom = this.doc.page.height - MARGIN - FOOTER;
  }

  header(header: PdfHeader): void {
    const doc = this.doc;
    const top = this.y;
    this.logo(this.left, top, LOGO_HEIGHT);
    doc
      .font("bold")
      .fontSize(11)
      .fillColor(PDF_COLOR.text)
      .text(header.businessName, this.left, top + LOGO_HEIGHT + 8, { width: this.width * 0.55 });
    doc.font("regular").fontSize(9).fillColor(PDF_COLOR.muted);
    for (const line of header.businessLines) if (line) doc.text(line, { width: this.width * 0.55 });
    const afterBusiness = doc.y;
    const metaLeft = this.left + this.width * 0.58;
    const metaWidth = this.right - metaLeft;
    doc.fillColor(PDF_COLOR.text).font("bold").fontSize(13);
    doc.text(header.title, metaLeft, top, { width: metaWidth, align: "right" });
    doc.font("regular").fontSize(9);
    for (const line of header.subtitleLines) {
      if (line) doc.text(line, metaLeft, doc.y + 2, { width: metaWidth, align: "right" });
    }
    this.y = Math.max(afterBusiness, doc.y) + 12;
    this.rule(0.7);
    this.y += 10;
  }

  /**
   * The brand logo (horizontal lockup) from the outlines in `@supershop/shared`, in the
   * colours for white paper. `(x, y)` is its top-left corner.
   */
  private logo(x: number, y: number, height: number): void {
    const doc = this.doc;
    const lockup = BRAND_LOCKUP.horizontal;
    const unit = height / lockup.height;
    const draw = (outline: string, at: BrandPlacement, color: string) => {
      doc
        .save()
        .translate(x + at.x * unit, y + at.y * unit)
        .scale(unit * at.scale)
        .path(outline)
        .fill(color)
        .restore();
    };
    draw(BRAND_MARK.accent, lockup.mark, BRAND_COLOR.light.accent);
    draw(BRAND_MARK.body, lockup.mark, BRAND_COLOR.light.primary);
    draw(BRAND_WORDS.howlader, lockup.howlader, BRAND_COLOR.light.primary);
    draw(BRAND_WORDS.supershop, lockup.supershop, BRAND_COLOR.light.foreground);
    doc.fillColor(PDF_COLOR.text);
  }

  /** Side-by-side labelled blocks (e.g. sender and receiver). */
  blocks(
    blocks: readonly { readonly label: string; readonly lines: readonly (string | null)[] }[],
  ) {
    const doc = this.doc;
    const top = this.y;
    const blockWidth = this.width / blocks.length;
    let lowest = top;
    blocks.forEach((block, index) => {
      const x = this.left + blockWidth * index;
      doc
        .font("bold")
        .fontSize(8)
        .fillColor(PDF_COLOR.muted)
        .text(block.label.toUpperCase(), x, top, { width: blockWidth - 10, characterSpacing: 0.6 });
      doc.font("regular").fontSize(9).fillColor(PDF_COLOR.text);
      block.lines.forEach((line, lineIndex) => {
        if (!line) return;
        doc
          .font(lineIndex === 0 ? "bold" : "regular")
          .text(line, x, doc.y + 2, { width: blockWidth - 10 });
      });
      lowest = Math.max(lowest, doc.y);
    });
    this.y = lowest + 14;
  }

  table(title: string, columns: readonly PdfColumn[], rows: readonly string[][], empty: string) {
    const doc = this.doc;
    if (this.y + 60 > this.bottom) this.newPage();
    doc
      .font("bold")
      .fontSize(8)
      .fillColor(PDF_COLOR.muted)
      .text(title.toUpperCase(), this.left, this.y, { characterSpacing: 0.6 });
    this.y = doc.y + 4;
    const widths = columns.map((column) => column.share * this.width);
    const head = (): void => {
      const height =
        Math.max(
          ...columns.map((column, index) =>
            doc
              .font("bold")
              .fontSize(8)
              .heightOfString(column.label, { width: (widths[index] ?? 0) - PAD * 2 }),
          ),
        ) +
        PAD * 2;
      doc.rect(this.left, this.y, this.width, height).fill(PDF_COLOR.band);
      doc.font("bold").fontSize(8).fillColor(PDF_COLOR.text);
      let x = this.left;
      columns.forEach((column, index) => {
        const columnWidth = widths[index] ?? 0;
        doc.text(column.label, x + PAD, this.y + PAD, {
          width: columnWidth - PAD * 2,
          align: column.align,
        });
        x += columnWidth;
      });
      this.y += height;
    };
    head();
    if (rows.length === 0) {
      doc
        .font("regular")
        .fontSize(9)
        .fillColor(PDF_COLOR.muted)
        .text(empty, this.left + PAD, this.y + PAD);
      this.y = doc.y + PAD;
    }
    for (const values of rows) {
      doc.font("regular").fontSize(8.5);
      const height =
        Math.max(
          ...columns.map((_, index) =>
            doc.heightOfString(values[index] ?? "", { width: (widths[index] ?? 0) - PAD * 2 }),
          ),
        ) +
        PAD * 2;
      if (this.y + height > this.bottom) {
        this.newPage();
        head();
        doc.font("regular").fontSize(8.5);
      }
      doc.fillColor(PDF_COLOR.text);
      let x = this.left;
      columns.forEach((column, index) => {
        const columnWidth = widths[index] ?? 0;
        doc.text(values[index] ?? "", x + PAD, this.y + PAD, {
          width: columnWidth - PAD * 2,
          align: column.align,
        });
        x += columnWidth;
      });
      this.y += height;
      this.rule(0.4);
    }
    this.y += 14;
  }

  /** Label–value pairs, right-aligned values (totals). */
  pairs(pairs: readonly (readonly [string, string])[], strongLast = true): void {
    const doc = this.doc;
    const labelLeft = this.left + this.width * 0.55;
    const labelWidth = this.width * 0.25;
    pairs.forEach(([label, value], index) => {
      const strong = strongLast && index === pairs.length - 1;
      if (this.y + 16 > this.bottom) this.newPage();
      doc.font(strong ? "bold" : "regular").fontSize(strong ? 10 : 9);
      doc.fillColor(PDF_COLOR.muted).text(label, labelLeft, this.y, { width: labelWidth });
      doc.fillColor(PDF_COLOR.text).text(value, labelLeft + labelWidth, this.y, {
        width: this.right - labelLeft - labelWidth,
        align: "right",
      });
      this.y = doc.y + 3;
    });
    this.y += 10;
  }

  paragraph(text: string): void {
    if (this.y + 30 > this.bottom) this.newPage();
    this.doc
      .font("regular")
      .fontSize(8.5)
      .fillColor(PDF_COLOR.muted)
      .text(text, this.left, this.y, { width: this.width });
    this.y = this.doc.y + 10;
  }

  /** Signature lines across the page. */
  signatures(labels: readonly string[]): void {
    const doc = this.doc;
    if (this.y + 60 > this.bottom) this.newPage();
    this.y += 30;
    const slot = this.width / labels.length;
    labels.forEach((label, index) => {
      const x = this.left + slot * index;
      doc
        .moveTo(x + 10, this.y)
        .lineTo(x + slot - 10, this.y)
        .lineWidth(0.5)
        .strokeColor(PDF_COLOR.muted)
        .stroke();
      doc
        .font("regular")
        .fontSize(8)
        .fillColor(PDF_COLOR.muted)
        .text(label, x + 10, this.y + 4, { width: slot - 20, align: "center" });
    });
    this.y += 30;
  }

  finish(footer: string): Promise<Buffer> {
    const doc = this.doc;
    const range = doc.bufferedPageRange();
    for (let index = 0; index < range.count; index += 1) {
      doc.switchToPage(range.start + index);
      const margins = doc.page.margins;
      doc.page.margins = { ...margins, bottom: 0 };
      const footerY = doc.page.height - MARGIN - 10;
      doc.font("regular").fontSize(8).fillColor(PDF_COLOR.muted);
      doc.text(footer, this.left, footerY, { width: this.width * 0.75, lineBreak: false });
      doc.text(`Page ${index + 1} of ${range.count}`, this.left, footerY, {
        width: this.width,
        align: "right",
        lineBreak: false,
      });
      doc.page.margins = margins;
    }
    doc.end();
    return this.done;
  }

  private newPage(): void {
    this.doc.addPage({ size: "A4", layout: this.landscape ? "landscape" : "portrait" });
    this.y = MARGIN;
  }

  private rule(lineWidth: number): void {
    this.doc
      .moveTo(this.left, this.y)
      .lineTo(this.right, this.y)
      .lineWidth(lineWidth)
      .strokeColor(PDF_COLOR.rule)
      .stroke();
  }
}
