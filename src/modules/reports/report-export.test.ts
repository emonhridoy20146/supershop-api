import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { tableXlsx } from "./report-export";

describe("report export", () => {
  it("writes a negative percentage (a loss-making margin) instead of failing", async () => {
    const file = await tableXlsx({
      title: "Margins",
      columns: [
        { key: "sku", label: "SKU", kind: "text" },
        { key: "margin", label: "Margin %", kind: "percent_bp" },
      ],
      rows: [{ cells: { sku: "A", margin: -450 } }, { cells: { sku: "B", margin: 1250 } }],
      totals: null,
    });
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(file as unknown as ExcelJS.Buffer);
    const sheet = book.worksheets[0];
    // A leading "-" gets the formula guard's "'", as negative money does (docs/06 §4).
    expect(sheet?.getRow(2).getCell(2).value).toBe("'-4.5");
    expect(sheet?.getRow(3).getCell(2).value).toBe("12.5");
  });
});
