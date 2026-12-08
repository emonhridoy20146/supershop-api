/** CRD-23 (D-199): the monthly consolidated credit invoice as an A4 PDF. */
import { formatBDT, paisa, type CreditMonthInvoiceDto } from "@supershop/shared";
import PDFDocument from "pdfkit";
import { pdfFonts } from "../../lib/pdf";

const MARGIN = 40;
const COLOR = { text: "#111827", muted: "#6b7280", rule: "#d1d5db" } as const;
const BASIS_POINTS_PER_PERCENT = 100;
const SIZE = { title: 15, heading: 11, body: 9, small: 8 } as const;
const GAP = { line: 14, section: 12 } as const;
/** Column x offsets of the sales table, as shares of the page width (in percent). */
const COLUMNS = [
  { label: "Date", at: 0, align: "left" },
  { label: "Tax invoice (Mushak-6.3)", at: 16, align: "left" },
  { label: "Net", at: 46, align: "right" },
  { label: "VAT", at: 61, align: "right" },
  { label: "Total", at: 76, align: "right" },
  { label: "On credit", at: 88, align: "right" },
] as const;
const COLUMN_WIDTH_PERCENT = 12;
const PERCENT = 100;

export function monthInvoiceFileName(invoice: CreditMonthInvoiceDto): string {
  return `monthly-invoice-${invoice.number}.pdf`;
}

export function renderMonthInvoicePdf(
  invoice: CreditMonthInvoiceDto,
  shop: { readonly name: string; readonly address: string | null; readonly bin: string | null },
): Promise<Buffer> {
  const { regular, bold } = pdfFonts();
  const doc = new PDFDocument({ size: "A4", margin: MARGIN, font: "" });
  doc.registerFont("regular", regular);
  doc.registerFont("bold", bold);
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  const width = doc.page.width - MARGIN * 2;
  const x = (percent: number) => MARGIN + (width * percent) / PERCENT;
  const columnWidth = (width * COLUMN_WIDTH_PERCENT) / PERCENT;
  const money = (amount: number) => formatBDT(paisa(amount));

  doc.font("bold").fontSize(SIZE.title).fillColor(COLOR.text).text(shop.name);
  doc.font("regular").fontSize(SIZE.body).fillColor(COLOR.muted);
  [shop.address, shop.bin ? `BIN ${shop.bin}` : null].forEach((line) => {
    if (line) doc.text(line);
  });
  doc.moveDown();
  doc.font("bold").fontSize(SIZE.heading).fillColor(COLOR.text).text("MONTHLY CREDIT INVOICE");
  doc.font("regular").fontSize(SIZE.body);
  doc.text(`No. ${invoice.number} · ${invoice.from} – ${invoice.to}`);
  doc.text(`Issued ${invoice.issuedOn} · Due ${invoice.dueDate}`);
  doc.moveDown();
  doc.font("bold").text(`${invoice.customer.name} (${invoice.customer.code})`);
  doc.font("regular");
  if (invoice.customer.bin) doc.text(`BIN ${invoice.customer.bin}`);
  doc.moveDown();

  const header = doc.y;
  doc.font("bold").fontSize(SIZE.small).fillColor(COLOR.muted);
  COLUMNS.forEach((column) => {
    doc.text(column.label, x(column.at), header, { width: columnWidth * 2, align: "left" });
  });
  doc.font("regular").fontSize(SIZE.body).fillColor(COLOR.text);
  const rowsEnd = invoice.sales.reduce((y, sale) => {
    const cells = [
      sale.businessDate,
      sale.invoiceNo,
      money(sale.netPaisa),
      money(sale.vatPaisa),
      money(sale.totalPaisa),
      money(sale.creditPaisa),
    ];
    const full = y > doc.page.height - MARGIN * 2;
    if (full) doc.addPage();
    const top = full ? MARGIN : y;
    COLUMNS.forEach((column, index) => {
      doc.text(cells[index] ?? "", x(column.at), top, {
        width: column.align === "right" ? columnWidth : columnWidth * 2,
        align: column.align,
      });
    });
    return top + GAP.line;
  }, header + GAP.line);
  doc
    .moveTo(MARGIN, rowsEnd)
    .lineTo(MARGIN + width, rowsEnd)
    .strokeColor(COLOR.rule)
    .stroke();
  doc
    .font("bold")
    .text(
      `Total ${money(invoice.totals.totalPaisa)} (net ${money(invoice.totals.netPaisa)}, VAT ${money(invoice.totals.vatPaisa)}) · On credit ${money(invoice.totals.creditPaisa)}`,
      MARGIN,
      rowsEnd + GAP.section / 2,
    );
  doc.font("regular").moveDown();
  doc.font("bold").text("VAT by rate");
  doc.font("regular");
  invoice.vatByRate.forEach((rate) => {
    doc.text(
      `${rate.vatRateBp / BASIS_POINTS_PER_PERCENT}%: net ${money(rate.netPaisa)}, VAT ${money(rate.vatPaisa)}`,
    );
  });
  doc.moveDown();
  doc.font("bold").text("Account for the month");
  doc.font("regular");
  const account = invoice.account;
  [
    ["Opening balance", account.openingBalancePaisa],
    ["Credit sales", account.salesPaisa],
    ["Returns", account.returnsPaisa],
    ["Payments received", account.paymentsPaisa],
    ["Other entries", account.otherPaisa],
    ["Closing balance", account.closingBalancePaisa],
  ].forEach(([label, amount]) => doc.text(`${String(label)}: ${money(Number(amount))}`));
  doc.moveDown();
  doc
    .fontSize(SIZE.small)
    .fillColor(COLOR.muted)
    .text(
      "Each sale above has its own tax invoice (Mushak-6.3); this document sums them for payment.",
    );
  doc.end();
  return done;
}
