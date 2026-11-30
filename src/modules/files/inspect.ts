import sharp from "sharp";

export type DetectedType = "jpeg" | "png" | "webp" | "pdf";

/** The real type of the bytes, from their signature; names and browser MIME types are ignored. */
export function detectType(data: Buffer): DetectedType | null {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "jpeg";
  if (
    data.length >= 8 &&
    data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return "png";
  }
  if (
    data.length >= 12 &&
    data.toString("latin1", 0, 4) === "RIFF" &&
    data.toString("latin1", 8, 12) === "WEBP"
  ) {
    return "webp";
  }
  if (data.length >= 5 && data.toString("latin1", 0, 5) === "%PDF-") return "pdf";
  return null;
}

export interface ProcessedFile {
  readonly bytes: Buffer;
  readonly mime: "image/webp" | "application/pdf";
  readonly extension: "webp" | "pdf";
  readonly width: number | null;
  readonly height: number | null;
}

/** Images above this many pixels are refused before decoding (decompression bombs). */
const MAX_INPUT_PIXELS = 40_000_000;

/**
 * Images are decoded, rotated upright, shrunk to fit, and re-encoded to WebP, which drops all
 * metadata. PDFs cannot be re-encoded; they stay private and are always served as downloads.
 */
export async function processFile(
  data: Buffer,
  type: DetectedType,
  limits: { maxWidth: number; maxHeight: number; lossless?: boolean | undefined },
): Promise<ProcessedFile> {
  if (type === "pdf") {
    return { bytes: data, mime: "application/pdf", extension: "pdf", width: null, height: null };
  }
  const { data: bytes, info } = await sharp(data, {
    limitInputPixels: MAX_INPUT_PIXELS,
    failOn: "error",
  })
    .rotate()
    .resize({
      width: limits.maxWidth,
      height: limits.maxHeight,
      fit: "inside",
      withoutEnlargement: true,
    })
    .webp(limits.lossless ? { lossless: true } : { quality: 82 })
    .toBuffer({ resolveWithObject: true });
  return { bytes, mime: "image/webp", extension: "webp", width: info.width, height: info.height };
}
