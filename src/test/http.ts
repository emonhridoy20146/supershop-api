/** The web app's origin in tests; on the API's allow-list (vitest.config.ts CORS_ORIGINS). */
export const TEST_ORIGIN = "http://localhost:3000";

/** Headers of a browser request with a session cookie (and the Origin the CSRF check needs). */
export function cookieHeaders(token: string, branchId?: string): Record<string, string> {
  return {
    Cookie: `sid=${token}`,
    Origin: TEST_ORIGIN,
    ...(branchId ? { "X-Branch-Id": branchId } : {}),
  };
}

/** Headers of a desktop or mobile request with a bearer token. */
export function bearerHeaders(token: string, branchId?: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    ...(branchId ? { "X-Branch-Id": branchId } : {}),
  };
}
