/**
 * UN/EDIFACT syntax (ISO 9735, syntax level C, UNOC) for SRM-12 (D-213): reading an interchange
 * into segments and writing segments back. Separators come from the optional UNA service string
 * (default `:+.? '`); the release character escapes a separator inside a value. Line breaks
 * between segments are ignored when reading and never written.
 */

export interface Separators {
  readonly component: string;
  readonly element: string;
  readonly decimal: string;
  readonly release: string;
  readonly segment: string;
}

export const DEFAULT_SEPARATORS: Separators = {
  component: ":",
  element: "+",
  decimal: ".",
  release: "?",
  segment: "'",
};

/** One segment: its tag and its elements, each a list of components (unescaped). */
export interface Segment {
  readonly tag: string;
  readonly elements: readonly (readonly string[])[];
}

const UNA_TAG = "UNA";
/** "UNA" + six service characters. */
const UNA_LENGTH = 9;
const UNA_COMPONENT = 3;
const UNA_ELEMENT = 4;
const UNA_DECIMAL = 5;
const UNA_RELEASE = 6;
const UNA_SEGMENT = 8;

export class EdifactSyntaxError extends Error {}

function separatorsOf(text: string): { separators: Separators; body: string } {
  if (!text.startsWith(UNA_TAG)) return { separators: DEFAULT_SEPARATORS, body: text };
  const service = text.slice(0, UNA_LENGTH);
  if (service.length < UNA_LENGTH)
    throw new EdifactSyntaxError("The UNA service string is cut short");
  const at = (index: number) => service.charAt(index);
  return {
    separators: {
      component: at(UNA_COMPONENT),
      element: at(UNA_ELEMENT),
      decimal: at(UNA_DECIMAL),
      release: at(UNA_RELEASE),
      segment: at(UNA_SEGMENT),
    },
    body: text.slice(UNA_LENGTH),
  };
}

/** Stand-ins for unescaped separators while splitting (never valid in UNOC text). */
const COMPONENT_MARK = "\u0001";
const ELEMENT_MARK = "\u0002";
const SEGMENT_MARK = "\u0003";

function escapeForRegex(char: string): string {
  // Any regex metacharacter gets a backslash: "?" becomes "\?", "a" stays "a".
  // https://regex101.com/?regex=%5B.*%2B%3F%5E%24%7B%7D()%7C%5B%5C%5D%5C%5C%5D&testString=%3F
  return char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Splits an interchange into segments. Throws `EdifactSyntaxError` on a dangling release
 * character or a missing final terminator.
 */
export function parseInterchange(raw: string): { separators: Separators; segments: Segment[] } {
  const { separators, body } = separatorsOf(raw.trim());
  // A release character with the character it escapes, else any single character:
  // with "?" as release, "?+" is one token and "+" another.
  // https://regex101.com/?regex=%5C%3F%5B%5Cs%5CS%5D%7C%5B%5Cs%5CS%5D&testString=A%3F%2BB%2BC
  const tokenizer = new RegExp(`${escapeForRegex(separators.release)}[\\s\\S]|[\\s\\S]`, "gu");
  const tokens = body.match(tokenizer) ?? [];
  if (tokens.at(-1) === separators.release) {
    throw new EdifactSyntaxError("The interchange ends with a release character");
  }
  const marks: Readonly<Record<string, string>> = {
    [separators.component]: COMPONENT_MARK,
    [separators.element]: ELEMENT_MARK,
    [separators.segment]: SEGMENT_MARK,
  };
  const marked = tokens
    .map((token) => (token.length > 1 ? token.slice(-1) : (marks[token] ?? token)))
    .join("");
  const pieces = marked.split(SEGMENT_MARK);
  if ((pieces.at(-1) ?? "").trim() !== "") {
    throw new EdifactSyntaxError("The last segment has no terminator");
  }
  const segments = pieces
    // Line breaks between segments are layout, not data: "\r\nLIN+1" becomes "LIN+1".
    // https://regex101.com/?regex=%5E%5B%5Cr%5Cn%5D%2B&testString=%0ALIN%2B1
    .map((piece) => piece.replace(/^[\r\n]+/u, ""))
    .filter((piece) => piece !== "")
    .map((piece) => {
      const [tag = [], ...elements] = piece
        .split(ELEMENT_MARK)
        .map((element) => element.split(COMPONENT_MARK));
      return { tag: tag.join("").trim(), elements };
    });
  return { separators, segments };
}

/** A component of an element (both 1-based, as the standard counts them), or "". */
export function valueAt(segment: Segment | undefined, element: number, component = 1): string {
  return segment?.elements[element - 1]?.[component - 1]?.trim() ?? "";
}

function escape(value: string, separators: Separators): string {
  const special = new Set([
    separators.release,
    separators.component,
    separators.element,
    separators.segment,
  ]);
  return Array.from(value)
    .map((char) => (special.has(char) ? `${separators.release}${char}` : char))
    .join("");
}

/** Writes segments with the default separators, preceded by the UNA service string. */
export function writeInterchange(segments: readonly Segment[]): string {
  const separators = DEFAULT_SEPARATORS;
  const una = `${UNA_TAG}${separators.component}${separators.element}${separators.decimal}${separators.release} ${separators.segment}`;
  const written = segments.map((segment) => {
    const elements = segment.elements.map((element) =>
      element.map((component) => escape(component, separators)).join(separators.component),
    );
    // Trailing empty elements are dropped, as the standard asks.
    const trimmed = elements.reduceRight<string[]>(
      (kept, element) =>
        kept.length === 0 && element.replaceAll(separators.component, "") === ""
          ? kept
          : [element, ...kept],
      [],
    );
    return [segment.tag, ...trimmed].join(separators.element) + separators.segment;
  });
  return una + written.join("");
}

/** A segment from plain values: `seg("QTY", ["21", "12"])` → `QTY+21:12'`. */
export function seg(tag: string, ...elements: readonly (readonly string[])[]): Segment {
  return { tag, elements };
}

/** A decimal as written with this interchange's decimal mark, read back with ".". */
export function normalDecimal(value: string, separators: Separators): string {
  return separators.decimal === "." ? value : value.replace(separators.decimal, ".");
}
