/**
 * Device authentication of the desktop counter (docs/08 §2, 06 §11, D-252). Every sync request
 * carries the device key issued at registration in `X-Device-Key`; only its SHA-256 is stored
 * (`terminals.device_key_hash`). A deactivated counter, or one whose key was revoked or replaced,
 * is refused at once. The key never leaves the counter's `safeStorage`, so a copied database
 * file cannot push (docs/08 §8 scenario 10).
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { DEVICE_KEY_HEADER, DEVICE_KEY_PREFIX } from "@supershop/shared";
import type { RequestHandler } from "express";
import { db } from "../../db/client";
import { AppError } from "../../lib/errors";
import { withMeta } from "../../lib/route-meta";
import { applyLimiter, deviceLimiter } from "../../middleware/rate-limit";
import * as syncRepository from "./sync.repository";

export interface DeviceContext {
  readonly terminalId: string;
  readonly terminalCode: string;
  readonly terminalName: string;
  readonly branchId: string;
  readonly branchCode: string;
  readonly branchName: string;
  /** SHA-256 of the key: what signatures are checked against is the key itself, kept here. */
  readonly key: string;
}

const KEY_PATTERN = /^ssd_[A-Za-z0-9_-]{43}$/;

export function hashDeviceKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export function looksLikeDeviceKey(value: string): boolean {
  return value.startsWith(DEVICE_KEY_PREFIX) && KEY_PATTERN.test(value);
}

/** HMAC-SHA256 (hex) of `input` with the device key, as the counter signs its documents. */
export function signWithKey(key: string, input: string): string {
  return createHmac("sha256", key).update(input).digest("hex");
}

export function signatureMatches(key: string, input: string, signature: string): boolean {
  const expected = Buffer.from(signWithKey(key, input), "hex");
  const given = Buffer.from(signature, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Resolves the counter from its key, or null (unknown, revoked, deactivated, not desktop). */
export async function authenticateDevice(key: string): Promise<DeviceContext | null> {
  if (!looksLikeDeviceKey(key)) return null;
  const found = await syncRepository.findTerminalByKeyHash(db, hashDeviceKey(key));
  if (!found || found.terminal.type !== "desktop") return null;
  if (!found.terminal.isActive || !found.branchActive) return null;
  return {
    terminalId: found.terminal.id,
    terminalCode: found.terminal.code,
    terminalName: found.terminal.name,
    branchId: found.terminal.branchId,
    branchCode: found.branchCode,
    branchName: found.branchName,
    key,
  };
}

/** `/sync/*` routes: the registered, active desktop counter, rate-limited per key. */
export function requireDevice(): RequestHandler {
  return withMeta<RequestHandler>(
    async (req, res, next) => {
      await applyLimiter(deviceLimiter, req, res);
      const key = req.get(DEVICE_KEY_HEADER) ?? "";
      const device = await authenticateDevice(key);
      if (!device) {
        throw new AppError(
          "UNAUTHENTICATED",
          "This counter is not registered, or it was deactivated. Register it again.",
        );
      }
      req.device = device;
      next();
    },
    { auth: true },
  );
}

export function deviceOf(req: Express.Request): DeviceContext {
  if (!req.device) throw new AppError("INTERNAL", "requireDevice() is missing on this route");
  return req.device;
}
