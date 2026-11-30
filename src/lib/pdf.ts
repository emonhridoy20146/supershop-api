/**
 * Shared PDF plumbing: the embedded fonts (the standard PDF fonts have no ৳ glyph, so documents
 * embed Noto Sans Bengali, SIL OFL 1.1, bundled in `api/assets/fonts`) and the download response.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Response } from "express";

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

export function pdfFonts(): { regular: Buffer; bold: Buffer } {
  if (!fontCache) {
    const directory = fontsDirectory();
    fontCache = {
      regular: readFileSync(path.join(directory, PDF_FONT_FILES.regular)),
      bold: readFileSync(path.join(directory, PDF_FONT_FILES.bold)),
    };
  }
  return fontCache;
}

/** Sends a PDF as a private download (never cached, never run as a page). */
export function sendPdf(res: Response, bytes: Buffer, fileName: string): void {
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Length", String(bytes.length));
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${fileName.replace(/[^A-Za-z0-9._-]/g, "_")}"`,
  );
  res.end(bytes);
}
