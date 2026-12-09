import type { Response } from "express";

/** Sends a stored private file inline, sandboxed so it cannot run script (docs/06 §7). */
export function sendStoredFile(
  res: Response,
  file: { readonly mime: string },
  bytes: Buffer,
): void {
  res.setHeader("Content-Type", file.mime);
  res.setHeader("Content-Length", String(bytes.length));
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Content-Security-Policy", "default-src 'none'; img-src 'self'; sandbox");
  res.setHeader("Content-Disposition", "inline");
  res.end(bytes);
}

/** Sends a generated download (an export the user asked for), never cached. */
export function sendDownload(
  res: Response,
  file: { readonly fileName: string; readonly contentType: string; readonly bytes: Buffer },
): void {
  res.setHeader("Content-Type", file.contentType);
  res.setHeader("Content-Length", String(file.bytes.length));
  res.setHeader("Content-Disposition", `attachment; filename="${file.fileName}"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.end(file.bytes);
}
