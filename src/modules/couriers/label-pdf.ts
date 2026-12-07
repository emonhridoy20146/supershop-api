/**
 * The parcel label (INT-03, ONL-18, D-171): a 100 × 150 mm sticker with the courier, the
 * consignment as a Code 128 barcode, the recipient, the cash to collect and our order number.
 * Money is printed with `formatBDT()`; the courier collects whole taka.
 */
import {
  COURIER_PROVIDER_LABELS,
  formatBDT,
  paisa,
  type CourierBookingDto,
} from "@supershop/shared";
import PDFDocument from "pdfkit";
import { db } from "../../db/client";
import { code128B } from "../../lib/code128";
import { pdfFonts } from "../../lib/pdf";
import { findBusiness } from "../org/business.repository";

const POINTS_PER_INCH = 72;
const MM_PER_INCH = 25.4;
const POINTS_PER_MM = POINTS_PER_INCH / MM_PER_INCH;
const LABEL_WIDTH_MM = 100;
const LABEL_HEIGHT_MM = 150;
const LABEL_MARGIN = 12;
const LABEL = {
  width: LABEL_WIDTH_MM * POINTS_PER_MM,
  height: LABEL_HEIGHT_MM * POINTS_PER_MM,
  margin: LABEL_MARGIN,
} as const;
const BARCODE_HEIGHT = 52;
/** Code 128 wants ten modules of white either side. */
const QUIET_MODULES = 10;
const SIZE_TITLE = 14;
const SIZE_HEADING = 11;
const SIZE_BODY = 9;
const SIZE_SMALL = 7;
const SIZE_COD = 18;
const SIZE = {
  title: SIZE_TITLE,
  heading: SIZE_HEADING,
  body: SIZE_BODY,
  small: SIZE_SMALL,
  cod: SIZE_COD,
} as const;
const GAP_SMALL = 4;
const HALF_GAP = GAP_SMALL / 2;
const SIDES = 2;
const COLOR = { text: "#000000", rule: "#000000" } as const;
const RULE_WIDTH = 0.8;
const GRAMS_PER_KG = 1000;

function weightText(grams: number): string {
  return grams >= GRAMS_PER_KG ? `${(grams / GRAMS_PER_KG).toFixed(1)} kg` : `${grams} g`;
}

export async function renderParcelLabel(booking: CourierBookingDto): Promise<Buffer> {
  const shop = await findBusiness(db);
  const code = booking.consignmentId ?? booking.trackingCode ?? booking.order.number;
  const { regular, bold } = pdfFonts();
  const doc = new PDFDocument({
    size: [LABEL.width, LABEL.height],
    margin: LABEL.margin,
    font: "",
    info: { Title: `Parcel ${code}`, Author: shop?.name ?? "" },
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

  const left = LABEL.margin;
  const width = LABEL.width - LABEL.margin * SIDES;
  let y = LABEL.margin;
  const rule = () => {
    doc
      .moveTo(left, y)
      .lineTo(left + width, y)
      .lineWidth(RULE_WIDTH)
      .strokeColor(COLOR.rule)
      .stroke();
    y += GAP_SMALL;
  };
  const line = (text: string, font: "regular" | "bold", size: number) => {
    doc.font(font).fontSize(size).text(text, left, y, { width });
    y = doc.y + HALF_GAP;
  };

  line(COURIER_PROVIDER_LABELS[booking.courier], "bold", SIZE.title);
  line(`From ${shop?.name ?? ""} · ${booking.branch.name}`, "regular", SIZE.small);
  rule();

  // The consignment as Code 128 B, scaled to the label width with quiet zones.
  const modules = code128B(code);
  const total = modules.reduce((sum, w) => sum + w, 0) + QUIET_MODULES * SIDES;
  const unit = width / total;
  let x = left + QUIET_MODULES * unit;
  modules.forEach((modulesWide, index) => {
    const barWidth = modulesWide * unit;
    // Even positions are bars, odd ones spaces.
    if (index % SIDES === 0) doc.rect(x, y, barWidth, BARCODE_HEIGHT).fill(COLOR.text);
    x += barWidth;
  });
  y += BARCODE_HEIGHT + GAP_SMALL;
  doc.font("bold").fontSize(SIZE.heading).text(code, left, y, { width, align: "center" });
  y = doc.y + GAP_SMALL;
  if (booking.trackingCode && booking.trackingCode !== code) {
    line(`Tracking ${booking.trackingCode}`, "regular", SIZE.body);
  }
  rule();

  line("To", "regular", SIZE.small);
  line(booking.recipient.name, "bold", SIZE.heading);
  line(booking.recipient.phone, "bold", SIZE.heading);
  line(booking.recipient.address, "regular", SIZE.body);
  if (booking.recipient.district) line(booking.recipient.district, "bold", SIZE.body);
  y += GAP_SMALL;
  rule();

  line(booking.codPaisa > 0 ? "Collect cash" : "Paid — collect nothing", "regular", SIZE.small);
  line(formatBDT(paisa(booking.codPaisa)), "bold", SIZE.cod);
  rule();

  line(`Order ${booking.order.number} · ${weightText(booking.weightGrams)}`, "regular", SIZE.body);
  if (booking.instructions) line(booking.instructions, "regular", SIZE.body);

  doc.end();
  return done;
}
