import { describe, expect, it } from "vitest";
import { fromEdifact, fromJson, toEdifact } from "./edi-documents";
import { parseInterchange, seg, valueAt, writeInterchange } from "./edifact";

const partner = { partnerId: "8841234500005", ourId: "8840000000001" };

function interchange(ref: string, ...messages: string[][]): string {
  const body = messages.map((segments, index) => {
    const n = String(index + 1);
    return `UNH+${n}+${segments[0] ?? ""}'${segments.slice(1).join("'")}'UNT+${String(segments.length + 1)}+${n}'`;
  });
  return `UNA:+.? 'UNB+UNOC:3+8841234500005:14+8840000000001:14+261208:1030+${ref}'${body.join("")}UNZ+${String(messages.length)}+${ref}'`;
}

describe("EDIFACT syntax (D-213)", () => {
  it("reads release characters, custom separators and line breaks", () => {
    const { segments } = parseInterchange("FTX+AAI+++Rice ?+ dal?: 10?'s'\r\nQTY+12:5'");
    expect(segments.map((segment) => segment.tag)).toEqual(["FTX", "QTY"]);
    expect(valueAt(segments[0], 4)).toBe("Rice + dal: 10's");
    const custom = parseInterchange("UNA|*,! ~QTY*12|2,5~");
    expect(custom.separators).toMatchObject({ component: "|", element: "*", decimal: "," });
    expect(valueAt(custom.segments[0], 1, 2)).toBe("2,5");
    expect(() => parseInterchange("QTY+12:5")).toThrow("terminator");
  });

  it("writes escaped values and drops empty trailing elements", () => {
    const text = writeInterchange([seg("FTX", ["ZZZ"], [], [], ["50% off? yes: 2+1's"], [])]);
    expect(text).toBe("UNA:+.? 'FTX+ZZZ+++50% off?? yes?: 2?+1?'s'");
    expect(valueAt(parseInterchange(text).segments[0], 4)).toBe("50% off? yes: 2+1's");
  });
});

describe("EDI documents (SRM-12, D-213)", () => {
  it("renders an order as ORDERS with prices, and without them when not shared", () => {
    const document = {
      type: "order" as const,
      ref: "17",
      orderNumber: "PO-DHK-0001",
      orderDate: "2026-12-08",
      expectedDate: "2026-12-10",
      note: "Deliver before noon",
      buyer: { id: "8840000000001", name: "Test Shop", bin: "123456789" },
      supplier: { id: "8841234500005", name: "Acme Foods", code: "SUP-1" },
      deliverTo: { code: "DHK", name: "Dhaka", address: null },
      lines: [
        {
          lineNo: 1,
          sku: "RICE-5",
          gtin: "8901234567890",
          name: "Miniket rice 5 kg",
          unitCode: "pcs",
          pack: null,
          qtyMilli: 24_000,
          costPaisa: 52_050,
          lineTotalPaisa: 1_249_200,
        },
      ],
      totalPaisa: 1_249_200,
    };
    const envelope = {
      senderId: "8840000000001",
      recipientId: "8841234500005",
      controlRef: "17",
      at: new Date("2026-12-08T04:30:00Z"),
    };
    const text = toEdifact(document, envelope, true);
    const { segments } = parseInterchange(text);
    const tags = segments.map((segment) => segment.tag);
    expect(tags[0]).toBe("UNB");
    expect(valueAt(segments[0], 4)).toBe("261208");
    expect(valueAt(segments[0], 4, 2)).toBe("1030");
    expect(text).toContain("BGM+220+PO-DHK-0001+9'");
    expect(text).toContain("LIN+1++8901234567890:SRV'");
    expect(text).toContain("QTY+21:24:PCS'");
    expect(text).toContain("PRI+AAA:520.50'");
    expect(text).toContain("MOA+86:12492.00'");
    const unt = segments.find((segment) => segment.tag === "UNT");
    expect(Number(valueAt(unt, 1))).toBe(tags.indexOf("UNT") - tags.indexOf("UNH") + 1);
    const plain = toEdifact(document, envelope, false);
    expect(plain).not.toContain("PRI+");
    expect(plain).not.toContain("MOA+");
  });

  it("reads ORDRSP, DESADV and INVOIC messages of one interchange", () => {
    const raw = interchange(
      "900",
      [
        "ORDRSP:D:96A:UN:EAN005",
        "BGM+231+RSP-1+4",
        "DTM+2:20261211:102",
        "RFF+ON:PO-DHK-0001",
        "FTX+AAI+++Short on rice",
        "LIN+1",
        "QTY+21:20",
        "PRI+AAA:510.00",
      ],
      [
        "DESADV:D:96A:UN:EAN007",
        "BGM+351+DN-77+9",
        "DTM+132:202612110930:203",
        "RFF+ON:PO-DHK-0001",
        "TDT+20++3+++++:::DHAKA-METRO-KA-1234",
        "LIN+1++8901234567890:SRV",
        "QTY+12:20",
        "GIN+BX+B-55",
        "DTM+361:20270601:102",
      ],
      [
        "INVOIC:D:96A:UN:EAN008",
        "BGM+380+INV-9+9",
        "DTM+137:20261211:102",
        "RFF+ON:PO-DHK-0001",
        "RFF+ALO:GRN-1",
        "FTX+TXD+++M63-0042",
        "UNS+S",
        "MOA+125:10200.00",
        "MOA+124:1530.00",
        "MOA+77:11730.00",
      ],
    );
    const { interchangeRef, messages } = fromEdifact(raw, partner);
    expect(interchangeRef).toBe("900");
    expect(messages.map((message) => [message.controlRef, message.error])).toEqual([
      ["900/1", null],
      ["900/2", null],
      ["900/3", null],
    ]);
    expect(messages[0]?.document).toEqual({
      type: "order_response",
      orderNumber: "PO-DHK-0001",
      response: "changes_proposed",
      note: "Short on rice",
      expectedDate: "2026-12-11",
      lines: [{ lineNo: 1, gtin: null, sku: null, qtyMilli: 20_000, costPaisa: 51_000 }],
    });
    expect(messages[1]?.document).toMatchObject({
      type: "asn",
      despatchNo: "DN-77",
      expectedAt: "2026-12-11T03:30:00.000Z",
      vehicleNo: "DHAKA-METRO-KA-1234",
      lines: [
        {
          lineNo: null,
          gtin: "8901234567890",
          qtyMilli: 20_000,
          batchNo: "B-55",
          expiryDate: "2027-06-01",
        },
      ],
    });
    expect(messages[1]?.partnerDocumentNo).toBe("DN-77");
    expect(messages[2]?.document).toEqual({
      type: "invoice",
      orderNumber: "PO-DHK-0001",
      receiptNumber: "GRN-1",
      invoiceNo: "INV-9",
      invoiceDate: "2026-12-11",
      subtotalPaisa: 1_020_000,
      vatPaisa: 153_000,
      mushakNo: "M63-0042",
      note: null,
    });
  });

  it("refuses a broken envelope as a whole and a broken message on its own", () => {
    const good = [
      "INVOIC:D:96A:UN:EAN008",
      "BGM+380+INV-1+9",
      "DTM+137:20261211:102",
      "RFF+ON:PO-1",
      "UNS+S",
      "MOA+125:100.00",
      "MOA+77:999.00",
    ];
    expect(() =>
      fromEdifact(interchange("1", good), { ...partner, partnerId: "SOMEONE-ELSE" }),
    ).toThrow("sender");
    expect(() =>
      fromEdifact(interchange("1", good).replace("UNZ+1+1'", "UNZ+2+1'"), partner),
    ).toThrow("UNZ counts 2");
    const [wrongTotal, credit, unknown] = fromEdifact(
      interchange(
        "2",
        good,
        ["INVOIC:D:96A:UN:EAN008", "BGM+381+CN-1+9"],
        ["PRICAT:D:96A:UN:EAN008", "BGM+9+P-1+9"],
      ),
      partner,
    ).messages;
    expect(wrongTotal?.error).toContain("MOA+77");
    expect(credit?.error).toContain("Credit notes");
    expect(unknown).toMatchObject({ documentType: null, error: expect.stringContaining("PRICAT") });
    // Amounts are read as text into paisa, never through a float.
    const [tooPrecise] = fromEdifact(
      interchange("3", [
        "INVOIC:D:96A:UN:EAN008",
        "BGM+380+I+9",
        "DTM+137:20261211:102",
        "RFF+ON:PO-1",
        "UNS+S",
        "MOA+125:100.005",
      ]),
      partner,
    ).messages;
    expect(tooPrecise?.error).toContain("up to 2 decimals");
  });

  it("reads a JSON document and says what is wrong with a bad one", () => {
    const ok = fromJson({
      type: "asn",
      ref: "A-1",
      despatchNo: "DN-1",
      orderNumber: "PO-1",
      lines: [{ lineNo: 2, qtyMilli: 6000 }],
    });
    expect(ok).toMatchObject({
      controlRef: "A-1",
      documentType: "asn",
      error: null,
      document: { lines: [{ lineNo: 2, gtin: null, sku: null, qtyMilli: 6000 }] },
    });
    expect(ok.document).not.toHaveProperty("ref");
    const bad = fromJson({ type: "invoice", ref: "I-1", orderNumber: "PO-1", subtotalPaisa: -1 });
    expect(bad).toMatchObject({ controlRef: "I-1", document: null });
    expect(bad.error).toContain("subtotalPaisa");
  });
});
