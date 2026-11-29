/** Optional members without `undefined` (what `exactOptionalPropertyTypes` expects). */
export type Defined<T> = { [K in keyof T]?: Exclude<T[K], undefined> };

/**
 * The fields a PATCH body actually sets: members that are `undefined` (not sent) are dropped,
 * `null` (clear the value) is kept, and the `ifUnmodifiedSince` concurrency token is removed.
 */
export function changesOf<T extends { ifUnmodifiedSince?: string | undefined }>(
  body: T,
): Defined<Omit<T, "ifUnmodifiedSince">> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (key !== "ifUnmodifiedSince" && value !== undefined) result[key] = value;
  }
  return result as Defined<Omit<T, "ifUnmodifiedSince">>;
}
