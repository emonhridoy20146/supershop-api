import type { ListMeta } from "@supershop/shared";

/** LIMIT/OFFSET for the standard `page`/`pageSize` query (docs/04-api-conventions.md §5). */
export function pageWindow(query: { readonly page: number; readonly pageSize: number }) {
  return { limit: query.pageSize, offset: (query.page - 1) * query.pageSize };
}

export function listMeta(
  query: { readonly page: number; readonly pageSize: number },
  total: number,
): ListMeta {
  return { page: query.page, pageSize: query.pageSize, total };
}

/** Escapes `%`, `_` and `\` so user text is matched literally inside ILIKE patterns. */
export function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}
