/**
 * SRM-12 (D-213): the documents exchanged with a supplier, in both formats. Inbound documents are
 * read into one internal shape whatever their format (lines may name the order line by number,
 * GTIN or SKU; the service matches them to the order); outbound documents are rendered from the
 * canonical JSON shape, as JSON or as EANCOM D.96A messages:
 *
 * - ORDERS (order / cancellation): BGM+220 (function 9 original, 1 cancellation), DTM+137 order
 *   date, DTM+2 delivery date, FTX+ZZZ note, NAD+BY/SU/DP, per line LIN (GTIN:SRV), PIA+5
 *   (SKU:SA), IMD+F description, QTY+21, PRI+AAA (when prices are sent), UNS+S, MOA+86, CNT+2.
 * - RECADV (receipt advice): BGM+632 receipt number, DTM+50 received date, RFF+ON order, per line
 *   LIN, PIA+5, QTY+194 received, RFF+LI order line, GIN+BX batch, DTM+361 expiry.
 * - ORDRSP read: BGM+231 (function 29 accepted, 27 declined, 4 changes proposed), RFF+ON order,
 *   DTM+2 / DTM+69 delivery date, FTX note; per line LIN (its number is the order line), QTY+21,
 *   PRI+AAA.
 * - DESADV read: BGM+351 despatch number, DTM+132 / DTM+17 expected arrival (102 or 203), RFF+ON
 *   order, TDT transport id (vehicle), FTX note; per line LIN (GTIN), PIA (SKU), RFF+LI order
 *   line, QTY+12 despatched, GIN+BX batch, DTM+361 expiry. One batch a LIN.
 * - INVOIC read: BGM+380 invoice number (381 credit notes are refused), DTM+137 / DTM+3 date,
 *   RFF+ON order, RFF+ALO our receipt number, MOA+125 taxable amount, MOA+124 / MOA+176 VAT,
 *   MOA+77 / MOA+86 invoice total (checked when sent), FTX+TXD the Mushak-6.3 number.
 */
import {
  EDIFACT_MESSAGE_TYPES,
  addPaisa,
  ediInboundDocumentSchema,
  formatQty,
  formatTakaPlain,
  milliQty,
  paisa,
  parseQty,
  parseTaka,
  type EdiInboundType,
  type EdiOrderDocumentDto,
  type EdiOutboundDocumentDto,
  type EdiReceiptAdviceDocumentDto,
  type PoSupplierResponse,
} from "@supershop/shared";
import {
  EdifactSyntaxError,
  normalDecimal,
  parseInterchange,
  seg,
  valueAt,
  writeInterchange,
  type Segment,
  type Separators,
} from "./edifact";

export class EdiDocumentError extends Error {}

/** How an inbound line names the order line: any of these, tried in this order. */
export interface LineRef {
  readonly lineNo: number | null;
  readonly gtin: string | null;
  readonly sku: string | null;
}

export interface InboundOrderResponse {
  readonly type: "order_response";
  readonly orderNumber: string;
  readonly response: PoSupplierResponse;
  readonly note: string | null;
  readonly expectedDate: string | null;
  readonly lines: readonly (LineRef & {
    readonly qtyMilli: number | null;
    readonly costPaisa: number | null;
  })[];
}

export interface InboundAsn {
  readonly type: "asn";
  readonly despatchNo: string;
  readonly orderNumber: string;
  readonly expectedAt: string | null;
  readonly vehicleNo: string | null;
  readonly note: string | null;
  readonly lines: readonly (LineRef & {
    readonly qtyMilli: number;
    readonly batchNo: string | null;
    readonly expiryDate: string | null;
  })[];
}

export interface InboundInvoice {
  readonly type: "invoice";
  readonly orderNumber: string;
  readonly receiptNumber: string | null;
  readonly invoiceNo: string;
  readonly invoiceDate: string;
  readonly subtotalPaisa: number;
  readonly vatPaisa: number;
  readonly mushakNo: string | null;
  readonly note: string | null;
}

export type InboundDocument = InboundOrderResponse | InboundAsn | InboundInvoice;

/** One message of an interchange, read or not. */
export interface ParsedMessage {
  readonly controlRef: string;
  readonly documentType: EdiInboundType | null;
  readonly partnerDocumentNo: string | null;
  readonly document: InboundDocument | null;
  readonly error: string | null;
}

// ---------------------------------------------------------------------------------------------
// JSON

const NO_REF = { gtin: null, sku: null } as const;
/** EDIFACT references are at most 35 characters. */
const REF_MAX = 35;
/** Validation problems quoted back to the supplier. */
const ISSUES_SHOWN = 5;

/** The document without its interchange reference (kept on the message instead). */
function withoutRef<T extends { readonly ref: string }>(doc: T): Omit<T, "ref"> {
  return Object.fromEntries(Object.entries(doc).filter(([key]) => key !== "ref")) as Omit<T, "ref">;
}

/** A JSON document: one message, refused as a whole when it does not validate. */
export function fromJson(body: unknown): ParsedMessage {
  const ref =
    typeof body === "object" && body !== null && "ref" in body && typeof body.ref === "string"
      ? body.ref.slice(0, REF_MAX)
      : "";
  const parsed = ediInboundDocumentSchema.safeParse(body);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, ISSUES_SHOWN)
      .map((issue) => `${issue.path.join(".") || "document"}: ${issue.message}`);
    return {
      controlRef: ref,
      documentType: null,
      partnerDocumentNo: null,
      document: null,
      error: `The document is not valid — ${issues.join("; ")}`,
    };
  }
  const doc = parsed.data;
  const base = { controlRef: doc.ref, documentType: doc.type, error: null };
  if (doc.type === "order_response") {
    const rest = withoutRef(doc);
    return {
      ...base,
      partnerDocumentNo: null,
      document: { ...rest, lines: rest.lines.map((line) => ({ ...line, ...NO_REF })) },
    };
  }
  if (doc.type === "asn") {
    const rest = withoutRef(doc);
    return {
      ...base,
      partnerDocumentNo: doc.despatchNo,
      document: { ...rest, lines: rest.lines.map((line) => ({ ...line, ...NO_REF })) },
    };
  }
  return { ...base, partnerDocumentNo: doc.invoiceNo, document: withoutRef(doc) };
}

// ---------------------------------------------------------------------------------------------
// EDIFACT: reading

const INBOUND_BY_MESSAGE: Readonly<Record<string, EdiInboundType>> = {
  ORDRSP: "order_response",
  DESADV: "asn",
  INVOIC: "invoice",
};

const RESPONSE_BY_FUNCTION: Readonly<Record<string, PoSupplierResponse>> = {
  "29": "confirmed",
  "27": "declined",
  "4": "changes_proposed",
};

/*
 * Positions in a segment, counted from 1 as the standard does: element, then component.
 * Composite values such as `DTM+137:20261208:102` hold the qualifier, the value and its format.
 */
const VALUE = 2;
const DTM_FORMAT = 3;
const BGM_NUMBER = 2;
const BGM_FUNCTION = 3;
const LIN_ITEM = 3;
const PIA_ITEM = 2;
const GIN_ID = 2;
const FTX_TEXT_INDEX = 3;
const TDT_MEANS_INDEX = 7;
const TDT_NAME_INDEX = 3;
const UNH_TYPE = 2;
const UNT_REF = 2;
const UNB_SENDER = 2;
const UNB_RECIPIENT = 3;
const UNB_REF = 5;
const UNZ_REF = 2;
const VEHICLE_MAX = 30;
const CENTURY_DATE_LENGTH = 8;
const DATE_TIME_LENGTH = 12;
const YEAR_END = 4;
const MONTH_END = 6;
const DAY_END = 8;
const HOUR_END = 10;

function qualified(segments: readonly Segment[], tag: string, qualifier: string) {
  return segments.find((segment) => segment.tag === tag && valueAt(segment, 1) === qualifier);
}

function firstQualified(segments: readonly Segment[], tag: string, qualifiers: readonly string[]) {
  return qualifiers
    .map((qualifier) => qualified(segments, tag, qualifier))
    .find((segment) => segment !== undefined);
}

/** DTM value in format 102 (CCYYMMDD) or 203 (CCYYMMDDHHMM) as a business date. */
function businessDateOfDtm(segment: Segment | undefined): string | null {
  if (!segment) return null;
  const value = valueAt(segment, 1, VALUE);
  const format = valueAt(segment, 1, DTM_FORMAT) || "102";
  if (!["102", "203"].includes(format) || value.length < CENTURY_DATE_LENGTH) {
    throw new EdiDocumentError(`DTM+${valueAt(segment, 1)}: use format 102 (CCYYMMDD)`);
  }
  const date = `${value.slice(0, YEAR_END)}-${value.slice(YEAR_END, MONTH_END)}-${value.slice(MONTH_END, DAY_END)}`;
  if (Number.isNaN(Date.parse(date))) {
    throw new EdiDocumentError(`DTM+${valueAt(segment, 1)}: "${value}" is not a date`);
  }
  return date;
}

/** DTM 102 / 203 as an instant (Asia/Dhaka time; a bare date is its start). */
function instantOfDtm(segment: Segment | undefined): string | null {
  const date = businessDateOfDtm(segment);
  if (!date || !segment) return null;
  const value = valueAt(segment, 1, VALUE);
  const time =
    value.length >= DATE_TIME_LENGTH
      ? `${value.slice(DAY_END, HOUR_END)}:${value.slice(HOUR_END, DATE_TIME_LENGTH)}`
      : "00:00";
  const instant = new Date(`${date}T${time}:00+06:00`);
  if (Number.isNaN(instant.getTime())) {
    throw new EdiDocumentError(`DTM+${valueAt(segment, 1)}: "${value}" is not a time`);
  }
  return instant.toISOString();
}

function quantityOf(segment: Segment | undefined, separators: Separators, what: string): number {
  const raw = normalDecimal(valueAt(segment, 1, VALUE), separators);
  try {
    return parseQty(raw);
  } catch {
    throw new EdiDocumentError(`${what}: "${raw}" is not a quantity (up to 3 decimals)`);
  }
}

function amountOf(segment: Segment | undefined, separators: Separators, what: string): number {
  const raw = normalDecimal(valueAt(segment, 1, VALUE), separators);
  try {
    return parseTaka(raw);
  } catch {
    throw new EdiDocumentError(`${what}: "${raw}" is not an amount in taka (up to 2 decimals)`);
  }
}

function textOf(segments: readonly Segment[]): string | null {
  const text = segments
    .filter((segment) => segment.tag === "FTX" && valueAt(segment, 1) !== "TXD")
    .map((segment) => (segment.elements[FTX_TEXT_INDEX] ?? []).join(" ").trim())
    .filter(Boolean)
    .join(" ");
  return text === "" ? null : text;
}

function lineGroups(segments: readonly Segment[]): { header: Segment[]; lines: Segment[][] } {
  const summary = segments.findIndex((segment) => segment.tag === "UNS");
  const body = summary === -1 ? segments : segments.slice(0, summary);
  const starts = body.flatMap((segment, index) => (segment.tag === "LIN" ? [index] : []));
  const header = body.slice(0, starts[0] ?? body.length);
  const lines = starts.map((start, index) => body.slice(start, starts[index + 1] ?? body.length));
  return { header, lines };
}

function lineRefOf(line: readonly Segment[], useLinNumber: boolean): LineRef {
  const lin = line[0];
  const orderLine = valueAt(qualified(line, "RFF", "LI"), 1, VALUE);
  const linNumber = useLinNumber ? valueAt(lin, 1) : "";
  const lineNo = Number(orderLine || linNumber);
  const pia = line.find((segment) => segment.tag === "PIA");
  return {
    lineNo: Number.isInteger(lineNo) && lineNo > 0 ? lineNo : null,
    gtin: valueAt(lin, LIN_ITEM) || null,
    sku: valueAt(pia, PIA_ITEM) || null,
  };
}

function orderNumberOf(segments: readonly Segment[]): string {
  const number = valueAt(qualified(segments, "RFF", "ON"), 1, VALUE);
  if (!number) throw new EdiDocumentError("RFF+ON: name the purchase order number");
  return number;
}

function orderResponseOf(
  segments: readonly Segment[],
  separators: Separators,
): InboundOrderResponse {
  const bgm = segments.find((segment) => segment.tag === "BGM");
  const code = valueAt(bgm, BGM_FUNCTION) || "29";
  const response = RESPONSE_BY_FUNCTION[code];
  if (!response) {
    throw new EdiDocumentError(`BGM: message function ${code} is not 29, 27 or 4`);
  }
  const { header, lines } = lineGroups(segments);
  return {
    type: "order_response",
    orderNumber: orderNumberOf(header),
    response,
    note: textOf(header),
    expectedDate: businessDateOfDtm(firstQualified(header, "DTM", ["2", "69"])),
    lines: lines.map((line) => {
      const qty = qualified(line, "QTY", "21");
      const price = qualified(line, "PRI", "AAA");
      return {
        ...lineRefOf(line, true),
        qtyMilli: qty ? quantityOf(qty, separators, "QTY+21") : null,
        costPaisa: price ? amountOf(price, separators, "PRI+AAA") : null,
      };
    }),
  };
}

function transportIdOf(segments: readonly Segment[]): string | null {
  const tdt = segments.find((segment) => segment.tag === "TDT");
  const means = tdt?.elements[TDT_MEANS_INDEX] ?? [];
  const vehicle = (means[TDT_NAME_INDEX] ?? means[0] ?? "").trim();
  return vehicle === "" ? null : vehicle.slice(0, VEHICLE_MAX);
}

function asnOf(segments: readonly Segment[], separators: Separators): InboundAsn {
  const bgm = segments.find((segment) => segment.tag === "BGM");
  const despatchNo = valueAt(bgm, BGM_NUMBER);
  if (!despatchNo) throw new EdiDocumentError("BGM: the despatch advice number is missing");
  const { header, lines } = lineGroups(segments);
  if (lines.length === 0) throw new EdiDocumentError("The despatch advice has no LIN lines");
  return {
    type: "asn",
    despatchNo,
    orderNumber: orderNumberOf(header.concat(lines.flat())),
    expectedAt: instantOfDtm(firstQualified(header, "DTM", ["132", "17"])),
    vehicleNo: transportIdOf(header),
    note: textOf(header),
    lines: lines.map((line, index) => ({
      ...lineRefOf(line, false),
      qtyMilli: quantityOf(
        qualified(line, "QTY", "12"),
        separators,
        `Line ${String(index + 1)} QTY+12`,
      ),
      batchNo: valueAt(qualified(line, "GIN", "BX"), GIN_ID) || null,
      expiryDate: businessDateOfDtm(qualified(line, "DTM", "361")),
    })),
  };
}

function invoiceOf(segments: readonly Segment[], separators: Separators): InboundInvoice {
  const bgm = segments.find((segment) => segment.tag === "BGM");
  const kind = valueAt(bgm, 1);
  if (kind === "381") {
    throw new EdiDocumentError("Credit notes are not taken over EDI: raise a purchase return");
  }
  const invoiceNo = valueAt(bgm, BGM_NUMBER);
  if (!invoiceNo) throw new EdiDocumentError("BGM: the invoice number is missing");
  const { header } = lineGroups(segments);
  const summary = segments.slice(segments.findIndex((segment) => segment.tag === "UNS") + 1);
  const money = summary.length > 0 ? summary : segments;
  const taxable = qualified(money, "MOA", "125");
  const vat = firstQualified(money, "MOA", ["124", "176"]);
  if (!taxable) throw new EdiDocumentError("MOA+125: the taxable amount is missing");
  const subtotalPaisa = amountOf(taxable, separators, "MOA+125");
  const vatPaisa = vat ? amountOf(vat, separators, "MOA+124") : 0;
  const total = firstQualified(money, "MOA", ["77", "86"]);
  if (
    total &&
    amountOf(total, separators, "MOA+77") !== addPaisa(paisa(subtotalPaisa), paisa(vatPaisa))
  ) {
    throw new EdiDocumentError("MOA+77: the invoice total is not the taxable amount plus VAT");
  }
  const invoiceDate = businessDateOfDtm(firstQualified(header, "DTM", ["137", "3"]));
  if (!invoiceDate) throw new EdiDocumentError("DTM+137: the invoice date is missing");
  const mushak = (qualified(header, "FTX", "TXD")?.elements[FTX_TEXT_INDEX] ?? []).join("").trim();
  return {
    type: "invoice",
    orderNumber: orderNumberOf(header),
    receiptNumber: valueAt(qualified(header, "RFF", "ALO"), 1, VALUE) || null,
    invoiceNo,
    invoiceDate,
    subtotalPaisa,
    vatPaisa,
    mushakNo: mushak === "" ? null : mushak,
    note: textOf(header),
  };
}

const READERS: Readonly<
  Record<EdiInboundType, (segments: readonly Segment[], separators: Separators) => InboundDocument>
> = { order_response: orderResponseOf, asn: asnOf, invoice: invoiceOf };

function messageOf(
  segments: readonly Segment[],
  separators: Separators,
  interchangeRef: string,
): ParsedMessage {
  const unh = segments[0];
  const unt = segments.at(-1);
  const controlRef = `${interchangeRef}/${valueAt(unh, 1)}`;
  const messageType = valueAt(unh, UNH_TYPE);
  const documentType = INBOUND_BY_MESSAGE[messageType] ?? null;
  const fail = (error: string): ParsedMessage => ({
    controlRef,
    documentType,
    partnerDocumentNo:
      valueAt(
        segments.find((segment) => segment.tag === "BGM"),
        BGM_NUMBER,
      ) || null,
    document: null,
    error,
  });
  if (unt?.tag !== "UNT") return fail("The message has no UNT trailer");
  if (Number(valueAt(unt, 1)) !== segments.length) {
    return fail(
      `UNT counts ${valueAt(unt, 1)} segments; the message has ${String(segments.length)}`,
    );
  }
  if (valueAt(unt, UNT_REF) !== valueAt(unh, 1)) return fail("UNT does not close this UNH");
  if (!documentType) {
    return fail(`${messageType || "This"} messages are not taken: send ORDRSP, DESADV or INVOIC`);
  }
  try {
    const document = READERS[documentType](segments, separators);
    return { ...fail(""), error: null, document };
  } catch (error) {
    if (error instanceof EdiDocumentError) return fail(error.message);
    throw error;
  }
}

/**
 * Reads an interchange. The envelope (UNB/UNZ) must come from the connection's partner and be
 * addressed to us; a broken envelope refuses the whole interchange (`EdiDocumentError`), while a
 * broken message is refused on its own.
 */
export function fromEdifact(
  raw: string,
  partner: { readonly partnerId: string; readonly ourId: string | null },
): { readonly interchangeRef: string; readonly messages: ParsedMessage[] } {
  let parsed: ReturnType<typeof parseInterchange>;
  try {
    parsed = parseInterchange(raw);
  } catch (error) {
    if (error instanceof EdifactSyntaxError) throw new EdiDocumentError(error.message);
    throw error;
  }
  const { separators, segments } = parsed;
  const unb = segments[0];
  const unz = segments.at(-1);
  if (unb?.tag !== "UNB") throw new EdiDocumentError("The interchange must start with UNB");
  if (unz?.tag !== "UNZ") throw new EdiDocumentError("The interchange must end with UNZ");
  const interchangeRef = valueAt(unb, UNB_REF);
  if (!interchangeRef) throw new EdiDocumentError("UNB: the interchange reference is missing");
  if (valueAt(unz, UNZ_REF) !== interchangeRef) {
    throw new EdiDocumentError("UNZ does not close this interchange");
  }
  if (valueAt(unb, UNB_SENDER) !== partner.partnerId) {
    throw new EdiDocumentError(`UNB: the sender is not ${partner.partnerId}`);
  }
  if (partner.ourId !== null && valueAt(unb, UNB_RECIPIENT) !== partner.ourId) {
    throw new EdiDocumentError(`UNB: the recipient is not ${partner.ourId}`);
  }
  const inner = segments.slice(1, -1);
  const starts = inner.flatMap((segment, index) => (segment.tag === "UNH" ? [index] : []));
  if (starts[0] !== 0) throw new EdiDocumentError("Every segment must be inside a UNH message");
  const messages = starts.map((start, index) =>
    messageOf(inner.slice(start, starts[index + 1] ?? inner.length), separators, interchangeRef),
  );
  if (Number(valueAt(unz, 1)) !== messages.length) {
    throw new EdiDocumentError(
      `UNZ counts ${valueAt(unz, 1)} messages; the interchange has ${String(messages.length)}`,
    );
  }
  return { interchangeRef, messages };
}

// ---------------------------------------------------------------------------------------------
// Writing

export interface Envelope {
  /** Our identifier (UNB sender); the business name stands in when there is none. */
  readonly senderId: string;
  readonly recipientId: string;
  readonly controlRef: string;
  readonly at: Date;
}

/** Asia/Dhaka is UTC+06:00 all year. */
const DHAKA_OFFSET_MS = 21_600_000;
/** Positions in an ISO timestamp ("2026-12-08T10:30:00.000Z"). */
const ISO_DATE_END = 10;
const ISO_TIME_START = 11;
const ISO_TIME_END = 16;
/** UNB dates are YYMMDD (syntax version 3). */
const CENTURY_DIGITS = 2;
/** UNH and UNT around the message body. */
const MESSAGE_ENVELOPE = 2;
const ITEM_NAME_MAX = 70;
const FREE_TEXT_MAX = 350;

function dhakaParts(at: Date): { date: string; time: string } {
  const local = new Date(at.getTime() + DHAKA_OFFSET_MS).toISOString();
  return {
    date: local.slice(0, ISO_DATE_END).replaceAll("-", ""),
    time: local.slice(ISO_TIME_START, ISO_TIME_END).replace(":", ""),
  };
}

const compactDate = (date: string) => date.replaceAll("-", "");

function lineSegments(line: EdiOrderDocumentDto["lines"][number], sendPrices: boolean): Segment[] {
  return [
    seg("LIN", [String(line.lineNo)], [], line.gtin ? [line.gtin, "SRV"] : []),
    seg("PIA", ["5"], [line.sku, "SA"]),
    seg("IMD", ["F"], [], ["", "", "", line.name.slice(0, ITEM_NAME_MAX)]),
    seg("QTY", ["21", formatQty(milliQty(line.qtyMilli)), line.unitCode.toUpperCase()]),
    ...(sendPrices && line.costPaisa !== undefined
      ? [seg("PRI", ["AAA", formatTakaPlain(paisa(line.costPaisa))])]
      : []),
  ];
}

function orderSegments(document: EdiOrderDocumentDto, sendPrices: boolean): Segment[] {
  const cancel = document.type === "order_cancel";
  return [
    seg("BGM", ["220"], [document.orderNumber], [cancel ? "1" : "9"]),
    seg("DTM", ["137", compactDate(document.orderDate), "102"]),
    ...(document.expectedDate
      ? [seg("DTM", ["2", compactDate(document.expectedDate), "102"])]
      : []),
    ...(document.note
      ? [seg("FTX", ["ZZZ"], [], [], [document.note.slice(0, FREE_TEXT_MAX)])]
      : []),
    ...(cancel && document.cancelReason
      ? [seg("FTX", ["AAO"], [], [], [document.cancelReason.slice(0, FREE_TEXT_MAX)])]
      : []),
    seg(
      "NAD",
      ["BY"],
      document.buyer.id ? [document.buyer.id, "", "9"] : [],
      [],
      [document.buyer.name],
    ),
    seg(
      "NAD",
      ["SU"],
      document.supplier.id ? [document.supplier.id, "", "9"] : [],
      [],
      [document.supplier.name],
    ),
    seg("NAD", ["DP"], [document.deliverTo.code, "", "92"], [], [document.deliverTo.name]),
    ...document.lines.flatMap((line) => lineSegments(line, sendPrices)),
    seg("UNS", ["S"]),
    ...(sendPrices && document.totalPaisa !== undefined
      ? [seg("MOA", ["86", formatTakaPlain(paisa(document.totalPaisa))])]
      : []),
    seg("CNT", ["2", String(document.lines.length)]),
  ];
}

function receiptSegments(document: EdiReceiptAdviceDocumentDto): Segment[] {
  return [
    seg("BGM", ["632"], [document.receiptNumber], ["9"]),
    seg("DTM", ["50", compactDate(document.receivedDate), "102"]),
    ...(document.orderNumber ? [seg("RFF", ["ON", document.orderNumber])] : []),
    seg("NAD", ["DP"], [document.deliverTo.code, "", "92"], [], [document.deliverTo.name]),
    ...document.lines.flatMap((line) => [
      seg("LIN", [String(line.lineNo)], [], line.gtin ? [line.gtin, "SRV"] : []),
      seg("PIA", ["5"], [line.sku, "SA"]),
      seg("QTY", ["194", formatQty(milliQty(line.receivedMilli))]),
      ...(line.orderLineNo ? [seg("RFF", ["LI", String(line.orderLineNo)])] : []),
      ...(line.batchNo ? [seg("GIN", ["BX"], [line.batchNo])] : []),
      ...(line.expiryDate ? [seg("DTM", ["361", compactDate(line.expiryDate), "102"])] : []),
    ]),
    seg("UNS", ["S"]),
    seg("CNT", ["2", String(document.lines.length)]),
  ];
}

/** An outbound document as one EDIFACT interchange holding one message. */
export function toEdifact(
  document: EdiOutboundDocumentDto,
  envelope: Envelope,
  sendPrices: boolean,
): string {
  const { date, time } = dhakaParts(envelope.at);
  const body =
    document.type === "receipt_advice"
      ? receiptSegments(document)
      : orderSegments(document, sendPrices);
  const unh = seg("UNH", ["1"], [EDIFACT_MESSAGE_TYPES[document.type], "D", "96A", "UN", "EAN008"]);
  const unt = seg("UNT", [String(body.length + MESSAGE_ENVELOPE)], ["1"]);
  return writeInterchange([
    seg(
      "UNB",
      ["UNOC", "3"],
      [envelope.senderId, "14"],
      [envelope.recipientId, "14"],
      [date.slice(CENTURY_DIGITS), time],
      [envelope.controlRef],
    ),
    unh,
    ...body,
    unt,
    seg("UNZ", ["1"], [envelope.controlRef]),
  ]);
}

/** An outbound document as the connection's format. */
export function render(
  document: EdiOutboundDocumentDto,
  format: "json" | "edifact",
  envelope: Envelope,
  sendPrices: boolean,
): string {
  return format === "json" ? JSON.stringify(document) : toEdifact(document, envelope, sendPrices);
}
