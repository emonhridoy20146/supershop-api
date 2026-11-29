/**
 * Request URLs as they are written to the logs. Share-link tokens are credentials carried in the
 * path, so they never reach the logs (docs/06-security.md §9).
 */
const SHARE_LINK = /^(\/api\/v1\/public\/purchase-orders\/)[^/?#]+/;

export function loggedUrl(url: string): string {
  return url.replace(SHARE_LINK, "$1[redacted]");
}
