/** One CSV cell, safe to open in a spreadsheet. */

/**
 * Formula injection: a cell starting with =, +, - or @ runs as a formula in a spreadsheet, so it
 * gets a leading apostrophe. Matches "=SUM(A1)", "-5", "@x"; leaves "Rice 5kg" alone.
 */
const FORMULA_START = /^[=+\-@]/;
/** A comma, a double quote or a line break needs quoting: matches "a,b" and "say \"hi\""; not "abc". */
const NEEDS_QUOTES = /[",\n]/;
/** Every double quote, doubled inside a quoted cell: "say \"hi\"" becomes "say \"\"hi\"\"". */
const QUOTE = /"/g;

export function csvCell(value: string): string {
  const safe = FORMULA_START.test(value) ? `'${value}` : value;
  return NEEDS_QUOTES.test(safe) ? `"${safe.replace(QUOTE, '""')}"` : safe;
}

export function csvBytes(rows: readonly (readonly string[])[]): Buffer {
  const text = rows.map((row) => row.map(csvCell).join(",")).join("\r\n");
  return Buffer.from(`\uFEFF${text}\r\n`, "utf8");
}
