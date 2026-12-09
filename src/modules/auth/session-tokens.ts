import { createHash, randomBytes } from "node:crypto";
import type { CookieOptions } from "express";
import { env } from "../../config/env";

/**
 * Opaque session tokens (docs/06-security.md §2): 32 random bytes, base64url. Only the SHA-256
 * of a token is stored, so a database leak does not reveal usable tokens.
 */
export const SESSION_COOKIE = "sid";
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function newSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function isWellFormedToken(token: string): boolean {
  return TOKEN_PATTERN.test(token);
}

type Principal = "staff" | "supplier" | "customer" | "investor";

/**
 * Session lifetimes per principal: staff 12 h idle / 7 days absolute, suppliers 2 h idle,
 * customers 30 days idle (docs/06 §2). The absolute limits for suppliers (7 days) and customers
 * (90 days) are not in the document and were chosen to match the staff rule's intent.
 */
export const SESSION_LIFETIMES: Readonly<
  Record<Principal, { readonly idleMinutes: number; readonly absoluteMinutes: number }>
> = {
  staff: { idleMinutes: 12 * 60, absoluteMinutes: 7 * 24 * 60 },
  supplier: { idleMinutes: 2 * 60, absoluteMinutes: 7 * 24 * 60 },
  /** FRN-05: investors as suppliers — an external party seeing money (D-222). */
  investor: { idleMinutes: 2 * 60, absoluteMinutes: 7 * 24 * 60 },
  customer: { idleMinutes: 30 * 24 * 60, absoluteMinutes: 90 * 24 * 60 },
};

/** `last_seen_at` is written at most this often per session, not on every request. */
export const SESSION_TOUCH_INTERVAL_MS = 60_000;

/** AUTH-03 (D-228): the browser's remembered-device token, sent only to the sign-in routes. */
export const TRUSTED_DEVICE_COOKIE = "tdv";
export const TRUSTED_DEVICE_COOKIE_PATH = "/api/v1/auth";

export function trustedDeviceCookieOptions(expiresAt: Date): CookieOptions {
  return {
    httpOnly: true,
    secure: env.NODE_ENV === "production",
    sameSite: "strict",
    path: TRUSTED_DEVICE_COOKIE_PATH,
    expires: expiresAt,
  };
}

export function sessionCookieOptions(expiresAt: Date): CookieOptions {
  return {
    httpOnly: true,
    secure: env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    expires: expiresAt,
  };
}
