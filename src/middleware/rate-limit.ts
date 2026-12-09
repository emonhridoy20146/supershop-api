import { createHash } from "node:crypto";
import { withMeta } from "../lib/route-meta";
import { normalizeBdPhone } from "@supershop/shared";
import type { Request, RequestHandler, Response } from "express";
import {
  ipKeyGenerator,
  MemoryStore,
  rateLimit,
  type Options,
  type RateLimitRequestHandler,
  type Store,
} from "express-rate-limit";
import { env } from "../config/env";
import { AppError } from "../lib/errors";
import { postgresRateLimitStore } from "./pg-rate-store";

/**
 * Rate limits (docs/06-security.md §6). Counters live in PostgreSQL (8.5, D-242), so every API
 * instance counts against the same limit; `RATE_LIMIT_STORE=memory` keeps them in this process,
 * for tests and a single-process development server only (refused with several workers).
 */
const MINUTE = 60_000;
const stores: Store[] = [];

function limiter(
  options: Pick<Options, "windowMs" | "limit" | "keyGenerator"> &
    Partial<Pick<Options, "skipSuccessfulRequests" | "skip">> & { message: string },
): RateLimitRequestHandler {
  const store = env.RATE_LIMIT_STORE === "memory" ? new MemoryStore() : postgresRateLimitStore();
  stores.push(store);
  const handler = rateLimit({
    store,
    windowMs: options.windowMs,
    limit: options.limit,
    keyGenerator: options.keyGenerator,
    skipSuccessfulRequests: options.skipSuccessfulRequests ?? false,
    ...(options.skip ? { skip: options.skip } : {}),
    standardHeaders: "draft-8",
    legacyHeaders: false,
    // The key generators below already handle IPv6 subnets themselves.
    validate: { keyGeneratorIpFallback: false },
    handler: (_req, _res, next) => {
      next(new AppError("RATE_LIMITED", options.message));
    },
  });
  return typeof options.limit === "number" && typeof options.windowMs === "number"
    ? withMeta(handler, { rateLimit: { limit: options.limit, windowMs: options.windowMs } })
    : handler;
}

/** The caller's network address, IPv6 grouped by /56 as the limiters count it. */
export function clientIp(req: Request): string {
  return ipKeyGenerator(req.ip ?? "unknown");
}

/** Normalises the login identifier so `+880 1712…` and `01712…` share one counter. */
export function loginIdentifierKey(value: unknown): string {
  if (typeof value !== "string") return "missing";
  const trimmed = value.trim().toLowerCase().slice(0, 100);
  return normalizeBdPhone(trimmed) ?? trimmed;
}

/** 10 failed sign-ins per 15 minutes per network address. */
export const loginIpLimiter = limiter({
  windowMs: 15 * MINUTE,
  limit: 10,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `login-ip:${clientIp(req)}`,
  message: "Too many failed sign-in attempts from this network. Try again in 15 minutes.",
});

/** 5 failed sign-ins per 15 minutes per account (whether or not it exists). */
export const loginAccountLimiter = limiter({
  windowMs: 15 * MINUTE,
  limit: 5,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => {
    const body: unknown = req.body;
    const identifier =
      typeof body === "object" && body !== null && "identifier" in body
        ? body.identifier
        : undefined;
    return `login-account:${loginIdentifierKey(identifier)}`;
  },
  message: "Too many failed sign-in attempts for this account. Try again in 15 minutes.",
});

/** 600 requests per minute per session for authenticated API calls. */
export const sessionLimiter = limiter({
  windowMs: MINUTE,
  limit: 600,
  keyGenerator: (req) => `session:${req.auth?.sessionId ?? clientIp(req)}`,
  message: "Too many requests. Slow down and try again in a minute.",
});

/** 5 wrong current passwords per 15 minutes per user when changing a password or PIN. */
export const credentialCheckLimiter = limiter({
  windowMs: 15 * MINUTE,
  limit: 5,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `credential:${req.auth?.actor.id ?? clientIp(req)}`,
  message: "Too many attempts. Wait 15 minutes and try again.",
});

/** 5 PIN checks per 5 minutes per user; after that a full sign-in is needed (docs/06 §6). */
export const pinLimiter = limiter({
  windowMs: 5 * MINUTE,
  limit: 5,
  keyGenerator: (req) => `pin:${req.auth?.actor.id ?? clientIp(req)}`,
  message: "Too many PIN attempts. Sign in again with your password.",
});

/**
 * 5 approval attempts per 5 minutes per approver (docs/06 §6): a manager's PIN cannot be guessed
 * from several counters at once. Successful approvals do not count.
 */
export const overridePinLimiter = limiter({
  windowMs: 5 * MINUTE,
  limit: 5,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => {
    const body: unknown = req.body;
    // AUTH-17: a swiped card names nobody, so swipes count per person asking for the approval.
    if (typeof body === "object" && body !== null && "cardCode" in body)
      return `override-card:${req.auth?.actor.id ?? clientIp(req)}`;
    const approver =
      typeof body === "object" && body !== null && "approverId" in body
        ? String(body.approverId)
        : clientIp(req);
    return `override:${approver}`;
  },
  message: "Too many PIN attempts for this approver. Wait 5 minutes.",
});

/**
 * 30 customer lookups and list searches per 5 minutes per user (AUTH-15): enough for a busy
 * counter, too few to walk through phone numbers.
 */
export const customerSearchLimiter = limiter({
  windowMs: 5 * MINUTE,
  limit: 30,
  keyGenerator: (req) => `customer-search:${req.auth?.actor.id ?? clientIp(req)}`,
  // Paging and filtering the list without a search term is not a search.
  skip: (req) => ["q", "phone", "code"].every((key) => req.query[key] === undefined),
  message: "Too many customer searches. Wait a few minutes and try again.",
});

/**
 * D-254: 30 gift card checks and holds per 5 minutes per desktop counter: enough for a queue of
 * card payers, too few to walk through card numbers.
 */
export const deviceStoredValueLimiter = limiter({
  windowMs: 5 * MINUTE,
  limit: 30,
  keyGenerator: (req) => `device-stored-value:${req.device?.terminalId ?? clientIp(req)}`,
  message: "Too many gift card checks from this counter. Wait a few minutes and try again.",
});

/** 60 requests per minute per network address on the public purchase-order share links. */
export const shareLinkLimiter = limiter({
  windowMs: MINUTE,
  limit: 60,
  keyGenerator: (req) => `share-link:${clientIp(req)}`,
  message: "Too many requests. Try again in a minute.",
});

/** Runs a limiter inside another middleware (used by `requireAuth()` once the session is known). */
export function applyLimiter(handler: RequestHandler, req: Request, res: Response): Promise<void> {
  return new Promise((resolve, reject) => {
    void handler(req, res, (error?: unknown) => (error ? reject(error) : resolve()));
  });
}

/** Clears every counter. Tests only. */
export function resetRateLimits(): void {
  stores.forEach((store) => void store.resetAll?.());
}

/** The phone in an OTP request body, normalised so every spelling shares one counter. */
function otpPhoneKey(req: Request): string {
  const body: unknown = req.body;
  const phone =
    typeof body === "object" && body !== null && "phone" in body ? body.phone : undefined;
  return loginIdentifierKey(phone);
}

/** AUTH-04 (docs/06 §6): 3 sign-in codes per 10 minutes per phone. */
export const otpPhoneLimiter = limiter({
  windowMs: 10 * MINUTE,
  limit: 3,
  keyGenerator: (req) => `otp-phone:${otpPhoneKey(req)}`,
  message: "Too many codes asked for this number. Wait 10 minutes and try again.",
});

/** AUTH-04: at most 10 sign-in codes a day per phone (the daily cap). */
export const otpDailyLimiter = limiter({
  windowMs: 24 * 60 * MINUTE,
  limit: 10,
  keyGenerator: (req) => `otp-day:${otpPhoneKey(req)}`,
  message: "Too many codes asked for this number today. Try again tomorrow.",
});

/** AUTH-04: the sign-in codes a network address may ask for in an hour. */
export const OTP_IP_HOURLY_LIMIT = 10;

/**
 * AUTH-04: 10 sign-in codes an hour per network address. `OTP_IP_HOURLY_LIMIT` may change it for
 * end-to-end runs only; the server refuses to start with it in production (D-227).
 */
export const otpIpLimiter = limiter({
  windowMs: 60 * MINUTE,
  limit: env.OTP_IP_HOURLY_LIMIT ?? OTP_IP_HOURLY_LIMIT,
  keyGenerator: (req) => `otp-ip:${clientIp(req)}`,
  message: "Too many codes asked from this network. Try again in an hour.",
});

/**
 * AUTH-04: wrong codes per network address (each code also allows only 5 attempts); stops one
 * address from trying codes for many numbers.
 */
export const otpVerifyIpLimiter = limiter({
  windowMs: 15 * MINUTE,
  limit: 20,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `otp-verify-ip:${clientIp(req)}`,
  message: "Too many wrong codes from this network. Try again in 15 minutes.",
});

/** Public storefront (docs/06 §6): 120 requests a minute per network address. */
export const storefrontLimiter = limiter({
  windowMs: MINUTE,
  limit: 120,
  keyGenerator: (req) => `store:${clientIp(req)}`,
  message: "Too many requests. Slow down and try again in a minute.",
});

/** INT-04 (D-166): test messages cost money and reach real people — 10 per hour per user. */
export const testMessageLimiter = limiter({
  windowMs: 60 * MINUTE,
  limit: 10,
  keyGenerator: (req) => `test-message:${req.auth?.actor.id ?? clientIp(req)}`,
  message: "Too many test messages. Try again later.",
});

/**
 * Statement links sent by staff (D-203) cost an SMS and reach the customer: 5 an hour per credit
 * account, and 60 an hour per member of staff.
 */
export const statementSendAccountLimiter = limiter({
  windowMs: 60 * MINUTE,
  limit: 5,
  keyGenerator: (req) => `statement-send:account:${String(req.params.id)}`,
  message: "This customer was sent their statement several times already. Try again later.",
});
export const statementSendUserLimiter = limiter({
  windowMs: 60 * MINUTE,
  limit: 60,
  keyGenerator: (req) => `statement-send:user:${req.auth?.actor.id ?? clientIp(req)}`,
  message: "Too many statements sent. Try again later.",
});

/** ADM-03 (D-230): master data exports are heavy — 10 an hour per user. */
export const dataExportLimiter = limiter({
  windowMs: 60 * MINUTE,
  limit: 10,
  keyGenerator: (req) => `data-export:user:${req.auth?.actor.id ?? clientIp(req)}`,
  message: "Too many exports. Try again later.",
});

/** OPS-02 (D-233): `GET /metrics` — a scrape every few seconds is plenty; 120 a minute per IP. */
export const metricsLimiter = limiter({
  windowMs: MINUTE,
  limit: 120,
  keyGenerator: (req) => `metrics:ip:${clientIp(req)}`,
  message: "Too many metrics requests.",
});

/** CRD-08 (D-228): due reminders sent by staff — 3 a day per customer, 60 an hour per user. */
export const dueReminderAccountLimiter = limiter({
  windowMs: 24 * 60 * MINUTE,
  limit: 3,
  keyGenerator: (req) => `due-reminder:account:${String(req.params.id)}`,
  message: "This customer was reminded several times today already. Try again tomorrow.",
});
export const dueReminderUserLimiter = limiter({
  windowMs: 60 * MINUTE,
  limit: 60,
  keyGenerator: (req) => `due-reminder:user:${req.auth?.actor.id ?? clientIp(req)}`,
  message: "Too many reminders sent. Try again later.",
});

/** PAY-12 (D-204): an order's pay link sent by staff — 5 an hour per order, 60 per user. */
export const payLinkOrderLimiter = limiter({
  windowMs: 60 * MINUTE,
  limit: 5,
  keyGenerator: (req) => `pay-link:order:${String(req.params.id)}`,
  message: "This order's payment link was sent several times already. Try again later.",
});
export const payLinkUserLimiter = limiter({
  windowMs: 60 * MINUTE,
  limit: 60,
  keyGenerator: (req) => `pay-link:user:${req.auth?.actor.id ?? clientIp(req)}`,
  message: "Too many payment links sent. Try again later.",
});

/** AIA-01 (D-226): questions to the staff assistant — 10 a minute per user. */
export const assistantAskLimiter = limiter({
  windowMs: MINUTE,
  limit: 10,
  keyGenerator: (req) => `assistant:user:${req.auth?.actor.id ?? clientIp(req)}`,
  message: "Too many questions at once. Wait a minute and ask again.",
});

/** Provider webhooks (WhatsApp delivery reports and replies): 600 a minute per address. */
export const webhookLimiter = limiter({
  windowMs: MINUTE,
  limit: 600,
  keyGenerator: (req) => `webhook:${clientIp(req)}`,
  message: "Too many requests.",
});

/** D-167: the colleague directory — 120 lookups a minute per user (pickers search as you type). */
export const directoryLimiter = limiter({
  windowMs: MINUTE,
  limit: 120,
  keyGenerator: (req) => `directory:${req.auth?.actor.id ?? clientIp(req)}`,
  message: "Too many searches. Wait a minute and try again.",
});

/** ONL-15 (D-172): the rider app reports its position — 12 a minute per rider is plenty. */
export const riderLocationLimiter = limiter({
  windowMs: MINUTE,
  limit: 12,
  keyGenerator: (req) => `rider-location:${req.auth?.actor.id ?? clientIp(req)}`,
  message: "Too many position updates. Slow down.",
});

/** ONL-16 (D-172): a fresh door code costs an SMS — 5 resends per 15 minutes per user. */
export const deliveryCodeLimiter = limiter({
  windowMs: 15 * MINUTE,
  limit: 5,
  keyGenerator: (req) => `delivery-code:${req.auth?.actor.id ?? clientIp(req)}`,
  message: "Too many codes sent. Wait a few minutes and try again.",
});

/** docs/08 §2 (D-252): 10 registration attempts per 15 minutes per network address. */
export const registrationLimiter = limiter({
  windowMs: 15 * MINUTE,
  limit: 10,
  keyGenerator: (req) => `sync-register:${clientIp(req)}`,
  message: "Too many registration attempts from this network. Try again in 15 minutes.",
});

/** D-252: a desktop counter's sync calls, 240 a minute per device key (pull pages + pushes). */
export const deviceLimiter = limiter({
  windowMs: MINUTE,
  limit: 240,
  keyGenerator: (req) => {
    // Counted per key without storing any of it: a short hash names the counter.
    const key = createHash("sha256")
      .update(req.get("x-device-key") ?? "")
      .digest("hex")
      .slice(0, 16);
    return `device:${key}`;
  },
  message: "Too many sync requests from this counter. Slow down.",
});
