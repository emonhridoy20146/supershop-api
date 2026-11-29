import { CONFLICT_REASONS, slugify } from "@supershop/shared";
import { AppError, conflictError } from "../../lib/errors";

/** `400 VALIDATION_FAILED` on one field (a referenced id that does not exist, and the like). */
export function fieldError(path: string, message: string): AppError {
  return new AppError("VALIDATION_FAILED", "Check the highlighted fields", [{ path, message }]);
}

/** `409 STALE` when the row changed after the client last read it (docs/04 §6). */
export function assertFresh(
  row: { readonly updatedAt: Date },
  ifUnmodifiedSince: string | undefined,
  what: string,
): void {
  if (ifUnmodifiedSince && row.updatedAt.getTime() > Date.parse(ifUnmodifiedSince)) {
    throw conflictError(
      CONFLICT_REASONS.STALE,
      `Someone else changed this ${what}. Reload and try again.`,
    );
  }
}

/**
 * A slug nobody uses yet: the slug of `text` (or `fallback` when the text has no Latin letters
 * or digits), with `-2`, `-3` … appended while it is taken.
 */
export async function uniqueSlug(
  text: string,
  fallback: string,
  isTaken: (slug: string) => Promise<boolean>,
): Promise<string> {
  const base = slugify(text) || fallback;
  if (!(await isTaken(base))) return base;
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!(await isTaken(candidate))) return candidate;
  }
  throw new Error(`no free slug for "${base}"`);
}
