/**
 * The customer statement as an A4 PDF (CRD-09): opening balance, every entry of the period with
 * the running balance, the closing balance, then the bills still open with their age. Money is
 * printed with `formatBDT()`.
 */
import {
  CREDIT_AGEING_BUCKET_LABELS,
  CREDIT_AGEING_BUCKETS,
  formatBDT,
  paisa,
  type CustomerLedgerType,
  type CustomerStatementDto,
} from "@supershop/shared";
import PDFDocument from "pdfkit";
import { pdfFonts } from "../../lib/pdf";

const PAGE = { margin: 40, footer: 28 } as const;
const COLOR = { text: "#111827", muted: "#6b7280", rule: "#d1d5db", band: "#f3f4f6" } as const;

const TYPE_LABELS: Readonly<Record<CustomerLedgerType, string>> = {
  opening: "Opening balance",
  sale: "Credit sale",
  return: "Return",
  payment: "Payment",
  adjustment: "Adjustment",
  void: "Void",
  write_off: "Written off",
};

interface Column {
  readonly label: string;
  readonly width: number;
  readonly align: "left" | "right";
}

export function statementFileName(statement: CustomerStatementDto): string {
  return `statement-${statement.customer.code}-${statement.to}.pdf`;
}

export function renderStatementPdf(statement: CustomerStatementDto): Promise<Buffer> {
  const { regular, bold } = pdfFonts();
  const doc = new PDFDocument({
    size: "A4",
    margin: PAGE.margin,
    bufferPages: true,
    font: "",
    info: {
      Title: `Statement for ${statement.customer.name}`,
      Author: statement.business.name,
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
  const pad = 4;
  let y = PAGE.margin;

  // Header.
  doc
    .font("bold")
    .fontSize(16)
    .text(statement.business.name, left, y, { width: width * 0.56 });
  doc.font("regular").fontSize(9).fillColor(COLOR.muted);
  for (const line of [
    statement.business.address,
    statement.business.phone,
    statement.business.bin ? `BIN ${statement.business.bin}` : null,
  ]) {
    if (line) doc.text(line, { width: width * 0.56 });
  }
  const afterBusiness = doc.y;
  const metaLeft = left + width * 0.6;
  doc.fillColor(COLOR.text).font("bold").fontSize(15);
  doc.text("STATEMENT", metaLeft, y, { width: right - metaLeft, align: "right" });
  doc.font("regular").fontSize(9);
  doc.text(`${statement.from ?? "From the start"} – ${statement.to}`, metaLeft, doc.y + 2, {
    width: right - metaLeft,
    align: "right",
  });
  const metaEnd = doc.y;
  y = Math.max(afterBusiness, metaEnd) + 12;
  doc.moveTo(left, y).lineTo(right, y).lineWidth(0.7).strokeColor(COLOR.rule).stroke();
  y += 10;

  // Customer and summary.
  doc
    .font("bold")
    .fontSize(8)
    .fillColor(COLOR.muted)
    .text("CUSTOMER", left, y, { characterSpacing: 0.6 });
  doc
    .font("bold")
    .fontSize(11)
    .fillColor(COLOR.text)
    .text(statement.customer.name, left, doc.y + 2);
  doc.font("regular").fontSize(9).text(`Customer code ${statement.customer.code}`);
  if (statement.customer.phone) doc.text(statement.customer.phone);
  const customerEnd = doc.y;
  const summary: [string, number][] = [
    ["Opening balance", statement.openingBalancePaisa],
    ["Bought on credit", statement.debitsPaisa],
    ["Paid and credited", statement.creditsPaisa],
    ["Closing balance", statement.closingBalancePaisa],
    ["Credit limit", statement.limitPaisa],
  ];
  let sy = y;
  for (const [label, amount] of summary) {
    const strong = label === "Closing balance";
    doc.font(strong ? "bold" : "regular").fontSize(strong ? 10 : 9);
    doc.fillColor(COLOR.muted).text(label, metaLeft, sy, { width: 110 });
    doc.fillColor(COLOR.text).text(formatBDT(paisa(amount)), metaLeft + 110, sy, {
      width: right - metaLeft - 110,
      align: "right",
    });
    sy = doc.y + 2;
  }
  y = Math.max(customerEnd, sy) + 14;

  const newPage = (): void => {
    doc.addPage();
    y = PAGE.margin;
  };
  const table = (
    title: string,
    columns: readonly Column[],
    rows: readonly string[][],
    empty: string,
  ): void => {
    if (y + 60 > bottom) newPage();
    doc.font("bold").fontSize(8).fillColor(COLOR.muted).text(title.toUpperCase(), left, y, {
      characterSpacing: 0.6,
    });
    y = doc.y + 4;
    const head = (): void => {
      doc.rect(left, y, width, 18).fill(COLOR.band);
      doc.font("bold").fontSize(8).fillColor(COLOR.text);
      let x = left;
      for (const column of columns) {
        doc.text(column.label, x + pad, y + 5, {
          width: column.width - pad * 2,
          align: column.align,
          lineBreak: false,
        });
        x += column.width;
      }
      y += 18;
    };
    head();
    if (rows.length === 0) {
      doc
        .font("regular")
        .fontSize(9)
        .fillColor(COLOR.muted)
        .text(empty, left + pad, y + pad);
      y = doc.y + pad;
    }
    for (const values of rows) {
      doc.font("regular").fontSize(9);
      const height =
        Math.max(
          ...columns.map((column, index) =>
            doc.heightOfString(values[index] ?? "", { width: column.width - pad * 2 }),
          ),
        ) +
        pad * 2;
      if (y + height > bottom) {
        newPage();
        head();
        doc.font("regular").fontSize(9);
      }
      doc.fillColor(COLOR.text);
      let x = left;
      columns.forEach((column, index) => {
        doc.text(values[index] ?? "", x + pad, y + pad, {
          width: column.width - pad * 2,
          align: column.align,
        });
        x += column.width;
      });
      y += height;
      doc.moveTo(left, y).lineTo(right, y).lineWidth(0.4).strokeColor(COLOR.rule).stroke();
    }
    y += 14;
  };

  const fixed = 62 + 80 + 70 + 70 + 78;
  table(
    "Entries",
    [
      { label: "Date", width: 62, align: "left" },
      { label: "Entry", width: 80, align: "left" },
      { label: "Details", width: width - fixed, align: "left" },
      { label: "Debit", width: 70, align: "right" },
      { label: "Credit", width: 70, align: "right" },
      { label: "Balance", width: 78, align: "right" },
    ],
    statement.entries.map((entry) => [
      entry.businessDate,
      TYPE_LABELS[entry.type],
      [entry.note, entry.dueDate ? `due ${entry.dueDate}` : null].filter(Boolean).join(" · "),
      entry.debitPaisa ? formatBDT(paisa(entry.debitPaisa)) : "",
      entry.creditPaisa ? formatBDT(paisa(entry.creditPaisa)) : "",
      formatBDT(paisa(entry.balanceAfterPaisa)),
    ]),
    "No entries in this period.",
  );
  table(
    "Bills still open",
    [
      { label: "Bill", width: width - 62 - 62 - 80 - 80 - 60, align: "left" },
      { label: "Date", width: 62, align: "left" },
      { label: "Due", width: 62, align: "left" },
      { label: "Amount", width: 80, align: "right" },
      { label: "Still owed", width: 80, align: "right" },
      { label: "Days late", width: 60, align: "right" },
    ],
    statement.openItems.map((item) => [
      item.reference,
      item.businessDate,
      item.dueDate,
      formatBDT(paisa(item.amountPaisa)),
      formatBDT(paisa(item.outstandingPaisa)),
      item.daysOverdue > 0 ? String(item.daysOverdue) : "—",
    ]),
    "Nothing is owed.",
  );
  const bucketWidth = width / CREDIT_AGEING_BUCKETS.length;
  table(
    "Age of what is owed",
    CREDIT_AGEING_BUCKETS.map((bucket) => ({
      label: CREDIT_AGEING_BUCKET_LABELS[bucket],
      width: bucketWidth,
      align: "right" as const,
    })),
    [CREDIT_AGEING_BUCKETS.map((bucket) => formatBDT(paisa(statement.ageing[bucket])))],
    "",
  );

  const range = doc.bufferedPageRange();
  for (let index = 0; index < range.count; index += 1) {
    doc.switchToPage(range.start + index);
    const margins = doc.page.margins;
    doc.page.margins = { ...margins, bottom: 0 };
    const footerY = doc.page.height - PAGE.margin - 10;
    doc.font("regular").fontSize(8).fillColor(COLOR.muted);
    doc.text(
      `${statement.business.name} · Statement for ${statement.customer.name} · printed ${statement.generatedAt.slice(0, 10)}`,
      left,
      footerY,
      { width: width * 0.75, lineBreak: false },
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
