/**
 * Sends one webhook delivery (INT-05; task 7.16, D-183): a JSON POST signed with HMAC-SHA256 over
 * `<timestamp>.<body>` (header `v1=<hex>`, a second `v1=` while a rotated secret still lapses),
 * 10-second timeout, redirects not followed. Unless WEBHOOK_ALLOW_PRIVATE_HOSTS, only https to
 * public addresses: the host is resolved first and loopback, private and link-local addresses
 * are refused (no requests into the shop's own network).
 */
import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import {
  WEBHOOK_DELIVERY_HEADER,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
} from "@supershop/shared";
import { env } from "../../config/env";

const TIMEOUT_MS = 10_000;
const MS_PER_SECOND = 1000;
const MAX_ERROR = 300;
const HTTP_SUCCESS_MIN = 200;
const HTTP_SUCCESS_MAX = 299;
const USER_AGENT = "SuperShop-Webhooks/1";

/** Networks a webhook may never reach (RFC 1918, loopback, link-local, CGNAT, ULA, …). */
const BLOCKED = new BlockList();
const BLOCKED_V4: readonly [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];
const BLOCKED_V6: readonly [string, number][] = [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
];
BLOCKED_V4.forEach(([network, prefix]) => {
  BLOCKED.addSubnet(network, prefix, "ipv4");
});
BLOCKED_V6.forEach(([network, prefix]) => {
  BLOCKED.addSubnet(network, prefix, "ipv6");
});

/** `::ffff:10.0.0.1` is checked as the IPv4 address it maps. */
const MAPPED_V4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i;

export function isBlockedAddress(address: string): boolean {
  const mapped = MAPPED_V4.exec(address)?.[1];
  if (mapped) return BLOCKED.check(mapped, "ipv4");
  const family = isIP(address);
  if (family === 0) return true;
  return BLOCKED.check(address, family === 4 ? "ipv4" : "ipv6");
}

export function sign(secret: string, timestamp: number, body: string): string {
  return createHmac("sha256", secret)
    .update(`${String(timestamp)}.${body}`)
    .digest("hex");
}

export interface SendInput {
  readonly url: string;
  readonly deliveryId: string;
  readonly event: string;
  readonly body: string;
  /** Current secret first; a lapsing previous one second. */
  readonly secrets: readonly string[];
  /** Default `application/json`; EDI sends EDIFACT as `application/edifact` (D-213). */
  readonly contentType?: string;
}

export interface SendResult {
  readonly ok: boolean;
  readonly statusCode: number | null;
  readonly error: string | null;
  readonly durationMs: number;
}

/** Why this address may not be called, or null when it may. */
export async function refusalOf(url: string): Promise<string | null> {
  if (env.WEBHOOK_ALLOW_PRIVATE_HOSTS) return null;
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") return "Webhooks go only to https addresses";
  const host = parsed.hostname.replace(/^\[|\]$/g, ""); // IPv6 literals come in brackets
  const addresses =
    isIP(host) === 0 ? (await lookup(host, { all: true })).map((found) => found.address) : [host];
  if (addresses.length === 0) return "The address does not resolve";
  return addresses.some(isBlockedAddress)
    ? "The address points into a private network, which webhooks may not reach"
    : null;
}

export async function send(input: SendInput, now: Date = new Date()): Promise<SendResult> {
  const started = Date.now();
  const elapsed = () => Date.now() - started;
  try {
    const refusal = await refusalOf(input.url);
    if (refusal) return { ok: false, statusCode: null, error: refusal, durationMs: elapsed() };
    const timestamp = Math.floor(now.getTime() / MS_PER_SECOND);
    const response = await fetch(input.url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "content-type": input.contentType ?? "application/json",
        "user-agent": USER_AGENT,
        [WEBHOOK_EVENT_HEADER]: input.event,
        [WEBHOOK_DELIVERY_HEADER]: input.deliveryId,
        [WEBHOOK_TIMESTAMP_HEADER]: String(timestamp),
        [WEBHOOK_SIGNATURE_HEADER]: input.secrets
          .map((secret) => `v1=${sign(secret, timestamp, input.body)}`)
          .join(","),
      },
      body: input.body,
    });
    await response.body?.cancel();
    const ok = response.status >= HTTP_SUCCESS_MIN && response.status <= HTTP_SUCCESS_MAX;
    return {
      ok,
      statusCode: response.status,
      error: ok ? null : `The endpoint answered ${String(response.status)}`,
      durationMs: elapsed(),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      statusCode: null,
      error: message.slice(0, MAX_ERROR),
      durationMs: elapsed(),
    };
  }
}
